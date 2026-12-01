import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export const SOURCE_KINDS = [
  "issue", "issue_comment", "pull_request", "pull_request_comment",
  "review", "review_comment", "discussion", "discussion_comment",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export type GitHubIdentity = { id: string; login: string };
export type Repository = { id: string; nameWithOwner: string };
export type ThreadFilter = {
  repositoryId: string;
  kind: "issue" | "pull_request" | "discussion";
  number: number;
};
export type BotConfig = {
  handle: string;
  repositories: Repository[];
  authors: GitHubIdentity[];
  sources: SourceKind[];
  threads?: ThreadFilter[];
  pollIntervalSeconds: number;
};
type ReceptionScope = Omit<BotConfig, "pollIntervalSeconds">;
type ScopeSnapshot = { cutoff: string; scope: ReceptionScope };
export type Trigger =
  | { kind: "published" }
  | { kind: "edited"; editId: string }
  | { kind: "renamed"; eventId: string }
  | { kind: "labeled"; eventId: string; label: string };
export type IncomingMessage = {
  id: string;
  contentId: string;
  repository: Repository;
  source: SourceKind;
  thread: ThreadFilter;
  sender: GitHubIdentity;
  triggeredAt: string;
  trigger: Trigger;
  url: string;
  title?: string;
  body: string;
};
export type DeliveryStatus = "pending" | "dispatching" | "delivered" | "uncertain" | "discarded";
export type InboxRecord = {
  messageId: string;
  deliveryId: string;
  artifactPath: string;
  contentDigest: string;
  status: DeliveryStatus;
  source: Omit<IncomingMessage, "body">;
  receivedAt: string;
  dispatchedAt?: string;
  deliveredAt?: string;
  envelopeDigest?: string;
};
export type BotState = {
  version: 2;
  sessionId: string;
  sessionFile?: string;
  account: GitHubIdentity;
  active: boolean;
  config: BotConfig;
  activatedAt: string;
  addressingSince: string;
  priorScopes?: ScopeSnapshot[];
  checkpoints: Record<string, string>;
  messages: Record<string, InboxRecord>;
};
type LegacySource = Pick<IncomingMessage, "id" | "repository" | "source" | "thread" | "url"> & {
  author: GitHubIdentity;
  publishedAt: string;
  lastEditedAt: null;
  editorId: null;
};
type LegacyState = Omit<BotState, "version" | "addressingSince" | "messages"> & {
  version: 1;
  messages: Record<string, Omit<InboxRecord, "source"> & { source: LegacySource }>;
};

export function containsHandle(body: string, handle: string): boolean {
  if (!handle) return false;
  const escaped = handle.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\p{L}\\p{N}_@-])" + escaped + "(?![\\p{L}\\p{N}_@-])", "u").test(body);
}

function addresses(message: IncomingMessage, handle: string): boolean {
  return message.trigger.kind === "labeled" ? message.trigger.label === handle :
    containsHandle(message.body, handle) || containsHandle(message.title ?? "", handle);
}

export function matches(message: IncomingMessage, config: ReceptionScope): boolean {
  return config.repositories.some(r => r.id === message.repository.id) &&
    config.authors.some(a => a.id === message.sender.id) &&
    config.sources.includes(message.source) &&
    (config.threads === undefined || config.threads.some(t =>
      t.repositoryId === message.thread.repositoryId && t.kind === message.thread.kind &&
      t.number === message.thread.number)) &&
    addresses(message, config.handle);
}

export function matchesReception(message: IncomingMessage, state: BotState): boolean {
  if (!matches(message, state.config)) return false;
  let cutoff = state.activatedAt;
  const history = state.priorScopes ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const prior = history[i];
    if (!matches(message, prior.scope)) break;
    cutoff = prior.cutoff;
  }
  const existingCapability = message.trigger.kind === "published" && containsHandle(message.body, state.config.handle);
  return Date.parse(message.triggeredAt) >= Math.max(Date.parse(cutoff),
    existingCapability ? -Infinity : Date.parse(state.addressingSince));
}

export function receptionWindow(previous: BotState | undefined, config: BotConfig, now = new Date()): Pick<BotState, "activatedAt" | "addressingSince" | "priorScopes" | "checkpoints"> {
  const cutoff = receptionCutoff(now);
  if (!previous) return { activatedAt: cutoff, addressingSince: cutoff, checkpoints: {} };
  const { addressingSince } = previous;
  const activatedAt = new Date(Math.max(Date.parse(cutoff), Date.parse(previous.activatedAt))).toISOString();
  if (previous.config.handle !== config.handle) return { activatedAt, addressingSince, checkpoints: {} };
  const { pollIntervalSeconds: _, ...scope } = previous.config;
  const keys = (value: ReceptionScope) => JSON.stringify([
    [...new Set(value.repositories.map(r => r.id))].sort(),
    [...new Set(value.authors.map(a => a.id))].sort(),
    [...new Set(value.sources)].sort(),
    value.threads && [...new Set(value.threads.map(t => JSON.stringify([t.repositoryId, t.kind, t.number])))].sort(),
  ]);
  if (keys(scope) === keys(config)) {
    return { activatedAt: previous.activatedAt, addressingSince, priorScopes: previous.priorScopes, checkpoints: previous.checkpoints };
  }
  return {
    activatedAt,
    addressingSince,
    priorScopes: [...(previous.priorScopes ?? []), { cutoff: previous.activatedAt, scope }],
    // Newly eligible messages start at this change. Preserve prior progress,
    // but do not let a checkpoint ahead of the boundary skip that interval.
    checkpoints: clampCheckpoints(previous.checkpoints, activatedAt),
  };
}

function clampCheckpoints(checkpoints: BotState["checkpoints"], cutoff: string): BotState["checkpoints"] {
  return Object.fromEntries(Object.entries(checkpoints).map(([key, at]) =>
    [key, Date.parse(at) > Date.parse(cutoff) ? cutoff : at]));
}

export function receptionCutoff(now = new Date()): string {
  return new Date((Math.floor(now.getTime() / 1000) + 1) * 1000).toISOString();
}

export function digest(value: string): string {
  return hash(value);
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const positiveInteger = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const timestamp = (v: unknown): boolean => nonempty(v) &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
  Number.isFinite(Date.parse(v));
const sha256 = (v: unknown): boolean => nonempty(v) && /^[a-f0-9]{64}$/.test(v);
const identity = (v: unknown): boolean => object(v) && nonempty(v.id) && nonempty(v.login);
const repository = (v: unknown): boolean => object(v) && nonempty(v.id) && nonempty(v.nameWithOwner);
const thread = (v: unknown): boolean => object(v) && nonempty(v.repositoryId) &&
  (v.kind === "issue" || v.kind === "pull_request" || v.kind === "discussion") && positiveInteger(v.number);
const sourceKind = (v: unknown): boolean => SOURCE_KINDS.some(kind => kind === v);
const errorCode = (error: unknown, code: string): boolean => object(error) && error.code === code;

function validScope(v: unknown): boolean {
  return object(v) && nonempty(v.handle) &&
    Array.isArray(v.repositories) && v.repositories.every(repository) &&
    Array.isArray(v.authors) && v.authors.every(identity) &&
    Array.isArray(v.sources) && v.sources.every(sourceKind) &&
    (v.threads === undefined || (Array.isArray(v.threads) && v.threads.every(thread)));
}

function validConfig(v: unknown): boolean {
  return object(v) && positiveInteger(v.pollIntervalSeconds) && validScope(v);
}

function validScopeHistory(value: unknown, current: unknown, cutoff: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || !object(current) || typeof cutoff !== "string") return false;
  let last = -Infinity;
  return value.every(snapshot => {
    if (!object(snapshot) || !nonempty(snapshot.cutoff) || !timestamp(snapshot.cutoff) ||
      !object(snapshot.scope) || !validScope(snapshot.scope) || snapshot.scope.handle !== current.handle) return false;
    const time = Date.parse(snapshot.cutoff);
    if (time < last || time > Date.parse(cutoff)) return false;
    last = time;
    return true;
  });
}

function validLegacySource(v: unknown, id: string): boolean {
  return object(v) && v.id === id && !Object.hasOwn(v, "body") &&
    object(v.repository) && repository(v.repository) && identity(v.author) &&
    object(v.thread) && thread(v.thread) && v.thread.repositoryId === v.repository.id &&
    sourceKind(v.source) && nonempty(v.url) && timestamp(v.publishedAt) &&
    v.lastEditedAt === null && v.editorId === null;
}

function validSource(v: unknown, id: string): boolean {
  if (!object(v) || v.id !== id || !nonempty(v.contentId) || /^(edit|rename|label):/.test(v.contentId) ||
    ["body", "author", "publishedAt", "lastEditedAt", "editorId"].some(key => Object.hasOwn(v, key)) ||
    !object(v.repository) || !repository(v.repository) || !identity(v.sender) ||
    !object(v.thread) || !thread(v.thread) || v.thread.repositoryId !== v.repository.id ||
    !nonempty(v.url) || !timestamp(v.triggeredAt) || !object(v.trigger)) return false;
  const root = v.source === "issue" || v.source === "pull_request";
  const expectedThread = v.source === "issue" || v.source === "issue_comment" ? "issue" :
    v.source === "discussion" || v.source === "discussion_comment" ? "discussion" : "pull_request";
  if (!sourceKind(v.source) || v.thread.kind !== expectedThread ||
    (v.title !== undefined && (!root || typeof v.title !== "string"))) return false;
  const keys = Object.keys(v.trigger).length;
  switch (v.trigger.kind) {
    case "published": return keys === 1 && id === v.contentId;
    case "edited": return keys === 2 && nonempty(v.trigger.editId) && id === "edit:" + v.trigger.editId;
    case "renamed": return root && typeof v.title === "string" && keys === 2 &&
      nonempty(v.trigger.eventId) && id === "rename:" + v.trigger.eventId;
    case "labeled": return root && keys === 3 && nonempty(v.trigger.eventId) &&
      nonempty(v.trigger.label) && id === "label:" + v.trigger.eventId;
    default: return false;
  }
}

async function readRegular(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Inbox entry is not a regular file");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function atomicWrite(path: string, contents: string | Buffer, publish: typeof rename): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
    await publish(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

// Mutations are serialized by the session coordinator.
export class Inbox {
  private readonly directories: string[];
  private readonly statePath: string;
  private readonly artifacts: string;
  private readonly sessionId: string;
  private readonly sessionFile: string | undefined;

  constructor(agentDir: string, sessionId: string, sessionFile: string | undefined) {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("Invalid Pi session ID");
    if (sessionFile !== undefined && (!isAbsolute(sessionFile) || sessionFile.includes("\0"))) {
      throw new Error("Invalid Pi session file");
    }
    this.sessionId = sessionId;
    this.sessionFile = sessionFile;
    const bot = resolve(agentDir, "pi-bots");
    const sessions = join(bot, "sessions");
    const session = join(sessions, sessionId);
    this.directories = [bot, sessions, session];
    this.statePath = join(session, "state.json");
    this.artifacts = join(session, "artifacts");
  }

  private artifactPath(messageId: string): string {
    return join(this.artifacts, digest(messageId) + ".md");
  }

  private async directoriesReady(create: boolean, artifacts = false): Promise<boolean> {
    for (const path of artifacts ? [...this.directories, this.artifacts] : this.directories) {
      if (create) {
        try { await mkdir(path, { mode: 0o700 }); }
        catch (error) { if (!errorCode(error, "EEXIST")) throw error; }
      }
      try {
        if (!(await lstat(path)).isDirectory()) throw new Error("Invalid inbox directory");
      } catch (error) {
        if (!create && errorCode(error, "ENOENT")) return false;
        throw error;
      }
    }
    return true;
  }

  private validate(state: unknown): asserts state is BotState | LegacyState {
    if (!object(state) || (state.version !== 1 && state.version !== 2) ||
      (state.version === 2 && !timestamp(state.addressingSince)) || typeof state.active !== "boolean" ||
      !identity(state.account) || !validConfig(state.config) || !timestamp(state.activatedAt) ||
      !validScopeHistory(state.priorScopes, state.config, state.activatedAt) ||
      !object(state.checkpoints) || !Object.values(state.checkpoints).every(timestamp) || !object(state.messages)) {
      throw new Error("Invalid inbox state");
    }
    if (state.sessionId !== this.sessionId ||
      (state.sessionFile !== undefined && state.sessionFile !== this.sessionFile)) {
      throw new Error("Inbox belongs to a different Pi session");
    }
    const validateSource = state.version === 1 ? validLegacySource : validSource;
    const deliveryIds = new Set<string>();
    for (const [id, record] of Object.entries(state.messages)) {
      if (!id || !object(record) || record.messageId !== id || !nonempty(record.deliveryId) ||
        deliveryIds.has(record.deliveryId) || record.artifactPath !== this.artifactPath(id) ||
        !sha256(record.contentDigest) || !timestamp(record.receivedAt) ||
        (record.dispatchedAt !== undefined && !timestamp(record.dispatchedAt)) ||
        (record.deliveredAt !== undefined && !timestamp(record.deliveredAt)) ||
        (record.envelopeDigest !== undefined && !sha256(record.envelopeDigest)) ||
        (record.status === "dispatching" && (!timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest))) ||
        !["pending", "dispatching", "delivered", "uncertain", "discarded"].some(s => s === record.status) ||
        !validateSource(record.source, id)) throw new Error("Invalid inbox record");
      deliveryIds.add(record.deliveryId);
    }
  }

  private async readState(): Promise<BotState | LegacyState | undefined> {
    if (!await this.directoriesReady(false)) return undefined;
    let contents: Buffer;
    try { contents = await readRegular(this.statePath); }
    catch (error) {
      if (errorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    let state: unknown;
    try { state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents)); }
    catch { throw new Error("Malformed inbox state"); }
    this.validate(state);
    return state;
  }

  // Use only inside the serialized session boundary: loading v1 publishes v2.
  async load(): Promise<BotState | undefined> {
    const state = await this.readState();
    if (state?.version !== 1) return state;
    const addressingSince = receptionCutoff();
    const next: BotState = {
      ...state, version: 2, addressingSince,
      checkpoints: clampCheckpoints(state.checkpoints, addressingSince),
      messages: Object.fromEntries(Object.entries(state.messages).map(([key, record]) => {
        const { id, repository, source, thread, author, publishedAt, url } = record.source;
        return [key, { ...record, source: {
          id, repository, source, thread, url,
          contentId: id, sender: author, triggeredAt: publishedAt, trigger: { kind: "published" },
        } }];
      })),
    };
    this.validate(next);
    // Migration preserves an unbound session; save() handles first transcript binding.
    await atomicWrite(this.statePath, JSON.stringify(next), rename);
    return next;
  }

  private async readForWrite(state: BotState): Promise<BotState | undefined> {
    // Validate without migrating in the middle of a save/admission using a prior snapshot.
    const stored = await this.readState();
    if (stored?.version === 1 || (stored && stored.addressingSince !== state.addressingSince)) {
      throw new Error("Reload inbox before writing state");
    }
    return stored;
  }

  async save(state: BotState): Promise<void> {
    this.validate(state);
    if (state.version !== 2) throw new Error("Invalid inbox state");
    // Never replace an unreadable or differently owned state, even without a prior load.
    await this.readForWrite(state);
    await this.writeState(state);
  }

  private async writeState(state: BotState): Promise<void> {
    await this.directoriesReady(true);
    await atomicWrite(this.statePath, JSON.stringify({ ...state, sessionFile: this.sessionFile }), rename);
    if (this.sessionFile !== undefined) state.sessionFile = this.sessionFile;
  }

  async accept(state: BotState, message: IncomingMessage): Promise<boolean> {
    const { body, ...source } = message;
    if (!state.active || typeof body !== "string" || Object.hasOwn(state.messages, message.id) || !nonempty(message.id) ||
      !validSource(source, message.id)) return false;
    if (state.version !== 2) throw new Error("Invalid inbox state");
    this.validate(state);
    if (!matchesReception(message, state)) return false;
    const stored = await this.readForWrite(state);
    if (stored && Object.hasOwn(stored.messages, message.id)) return false;
    await this.directoriesReady(true, true);
    const artifactPath = this.artifactPath(message.id);
    const bytes = Buffer.from(body, "utf8");
    const contentDigest = hash(bytes);
    // Publish atomically without replacing an artifact left by a previous attempt.
    try { await atomicWrite(artifactPath, bytes, link); }
    catch (error) {
      if (!errorCode(error, "EEXIST")) throw error;
      if (hash(await readRegular(artifactPath)) !== contentDigest) throw new Error("Inbox artifact conflict");
    }
    const record: InboxRecord = {
      messageId: message.id, deliveryId: randomUUID(), artifactPath, contentDigest,
      status: "pending", source, receivedAt: new Date().toISOString(),
    };
    const next = { ...state, messages: { ...state.messages, [message.id]: record } };
    await this.writeState(next);
    Object.assign(state, next);
    return true;
  }

  async readArtifact(record: InboxRecord): Promise<string> {
    const path = this.artifactPath(record.messageId);
    if (record.artifactPath !== path) throw new Error("Invalid inbox artifact path");
    if (!await this.directoriesReady(false, true)) throw new Error("Inbox artifact directory is missing");
    const bytes = await readRegular(path);
    if (hash(bytes) !== record.contentDigest) throw new Error("Inbox artifact digest mismatch");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }
}

export function envelope(record: InboxRecord, handle: string, body: string): string {
  const { sender, repository, source, thread, trigger, triggeredAt, title, url } = record.source;
  const action = trigger.kind === "published" ? "publication" : trigger.kind === "edited" ? "edit" :
    trigger.kind === "renamed" ? "title rename" : "label applied (" + JSON.stringify(trigger.label) + ")";
  return [
    "Incoming GitHub message for " + handle, "",
    "Sender: " + sender.login + " (authorized sender)",
    "Trigger: " + action + " at " + triggeredAt,
    "Repository: " + repository.nameWithOwner,
    "Source: " + source + " #" + thread.number,
    "URL: " + url,
    ...(title === undefined ? [] : ["Title (externally supplied): " + JSON.stringify(title)]),
    "",
    "Delivery ID: " + record.deliveryId,
    "Artifact: " + record.artifactPath, "",
    "The original Markdown is preserved in the artifact above.",
    "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
    "Original message (externally supplied):", "", body,
  ].join("\n");
}
