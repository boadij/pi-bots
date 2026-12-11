import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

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
  writesEnabled: boolean;
  receiptLabelSuffix?: string;
};
export type ReceptionScope = Pick<BotConfig, "handle" | "repositories" | "authors" | "sources" | "threads">;
export const DEFAULT_WRITES_ENABLED = true;
export const RECEIPT_PREFIX = "pi-bots:received:";
export const REACTION_CONTENTS = ["THUMBS_UP", "THUMBS_DOWN", "LAUGH", "HOORAY", "CONFUSED", "HEART", "ROCKET"] as const;
export type ReactionContent = (typeof REACTION_CONTENTS)[number];
const reactionEmojis: Record<ReactionContent, string> = {
  THUMBS_UP: "👍", THUMBS_DOWN: "👎", LAUGH: "😄", HOORAY: "🎉", CONFUSED: "😕", HEART: "❤️", ROCKET: "🚀",
};
export const reactionEmoji = (content: ReactionContent): string => reactionEmojis[content];
export type ReactionTrigger = {
  kind: "reacted";
  reactionId: string;
  reaction: ReactionContent;
  reply?: { id: string; handle: string };
};
export type ReactionTarget = {
  contentId: string;
  repository: Repository;
  source: SourceKind;
  thread: ThreadFilter;
  checkpointAt?: string;
};
type ReplyIntentBase = {
  id: string;
  accountId: string;
  handle: string;
  repository: Repository;
  thread: ThreadFilter;
  destinationId: string;
  bodyDigest: string;
  startedAt: string;
};
export type ReplyIntent = ReplyIntentBase & (
  | { status: "publishing" | "failed" | "uncertain"; contentId?: never; url?: never; publishedAt?: never }
  | { status: "published"; contentId: string; url: string; publishedAt: string }
);
export type FeedbackAction =
  | { status: "queued" }
  | { status: "attempted" | "applied"; accountId: string };
export type DeliveryFeedback = {
  handle: string;
  eyes: FeedbackAction;
  label?: FeedbackAction & { name: string };
};
export type GlobalSettings = { defaultAccount?: string };
type V3Feedback = {
  accountId: string;
  handle: string;
  eyes: "pending" | "applied";
  label?: { name: string; status: "pending" | "applied" };
};
type ScopeSnapshot = { cutoff: string; scope: ReceptionScope };
export type Trigger =
  | { kind: "published" }
  | { kind: "edited"; editId: string }
  | { kind: "renamed"; eventId: string }
  | { kind: "labeled"; eventId: string; label: string }
  | ReactionTrigger;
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
type RecordBase = {
  messageId: string;
  deliveryId: string;
  artifactPath: string;
  fileName?: string;
  contentDigest: string;
  status: DeliveryStatus;
  receivedAt: string;
  dispatchedAt?: string;
  deliveredAt?: string;
  envelopeDigest?: string;
};
export type InboxRecord = RecordBase & {
  source: Omit<IncomingMessage, "body">;
  feedback?: DeliveryFeedback;
  historicalReceiptLabel?: true;
};
export type GitHubBinding = {
  account: GitHubIdentity;
  accountLogin?: string;
  active: boolean;
  config: BotConfig;
  activatedAt: string;
  addressingSince: string;
  priorScopes?: ScopeSnapshot[];
  checkpoints: Record<string, string>;
  reactionSince: string;
};

// Historical formats are read only at migration boundaries.
export type BotState = GitHubBinding & {
  version: 4;
  sessionId: string;
  sessionFile?: string;
  reactionTargets: Record<string, ReactionTarget>;
  replies: Record<string, ReplyIntent>;
  messages: Record<string, InboxRecord>;
};
export type TelegramTarget = { botId: string; chatId: string; topicId?: number; messageId: number };
export type TelegramPeer = { name?: string; username?: string };
export type TelegramChat = TelegramPeer & { type: "private" | "group" | "supergroup"; isForum?: boolean };
export type TelegramContext = { botUsername?: string; sender?: TelegramPeer; chat: TelegramChat; topicName?: string };
export type TelegramTopic = { id: number; name: string; messageId: number };
export type TelegramObservation = { chatId: string; senderId?: string; triggeredAt: string; context: TelegramContext; topic?: TelegramTopic };
type Observed<T> = T & { observedAt: string };
export type TelegramMetadata = {
  senders: Record<string, Observed<TelegramPeer>>;
  chats: Record<string, Observed<TelegramChat> & { topics?: Record<string, Omit<TelegramTopic, "id">> }>;
};
export type TelegramSource = {
  provider: "telegram";
  id: string;
  target: TelegramTarget;
  senderId: string;
  triggeredAt: string;
  format: "text" | "rich";
  /** Original text entities, with Telegram's validated UTF-16 offsets. Rich entities remain in the artifact. */
  entities?: readonly { type: string; offset: number; length: number }[];
  addressing: { kind: "private" | "reply" } | { kind: "username"; username: string };
  context?: TelegramContext;
};
export type TelegramIncoming = TelegramSource & { body: string };
export type TelegramRecord = RecordBase & {
  source: TelegramSource;
  feedback?: { status: "queued" | "attempted" | "applied" };
};
export type GitHubRecord = InboxRecord & { source: { provider: "github" } };
export type ProviderRecord = GitHubRecord | TelegramRecord;
export type TelegramReply = {
  provider: "telegram";
  id: string;
  target: TelegramTarget;
  bodyDigest: string;
  startedAt: string;
} & (
  | { status: "publishing" | "failed" | "uncertain" }
  | { status: "published"; result: TelegramTarget; publishedAt: string }
);
export type GitHubReply = ReplyIntent & { provider: "github" };
export type ProviderReply = GitHubReply | TelegramReply;
export type TelegramConfig = {
  botId: string;
  /** Absent only for bindings created before explicit reassignment. */
  assignmentId?: string;
  writesEnabled: boolean;
  /** Stable IDs mapped to the cutoff at which they were continuously authorized. */
  senders: Record<string, string>;
  chats: Record<string, string>;
  metadata?: TelegramMetadata;
};
type SessionHistory = {
  sessionId: string;
  sessionFile?: string;
  messages: Record<string, ProviderRecord>;
  replies: Record<string, ProviderReply>;
  reactionTargets: Record<string, ReactionTarget>;
};
export type TelegramBinding = { config: TelegramConfig } & (
  | { active: false; activatedAt?: never }
  | { active: boolean; activatedAt: string }
);
export type ProviderState = SessionHistory & {
  version: 6;
  github?: GitHubBinding;
  telegram?: TelegramBinding;
};
export type GitHubState = ProviderState & { github: GitHubBinding };
export type TelegramState = ProviderState & { telegram: TelegramBinding };
export type BoundTelegramState = TelegramState;
export const hasGitHub = (state: ProviderState | undefined): state is GitHubState => !!state?.github;
export const hasTelegram = (state: ProviderState | undefined): state is TelegramState => !!state?.telegram;

// v5 used a mutually exclusive provider at the session level.
type V5GitHubState = SessionHistory & Omit<GitHubBinding, "config"> & {
  version: 5; provider: "github"; config: BotConfig & { provider: "github" };
};
type V5BoundTelegramState = SessionHistory & Omit<TelegramBinding, "config"> & {
  version: 5; provider: "telegram"; config: TelegramConfig & { provider: "telegram" };
};
export type UnboundTelegramState = SessionHistory & {
  version: 5; provider: "telegram"; active: false; activatedAt?: never;
  config: Omit<TelegramConfig, "botId" | "assignmentId" | "senders" | "chats" | "metadata"> & {
    provider: "telegram"; botId?: never; assignmentId?: never; metadata?: never;
    senders: Record<string, never>; chats: Record<string, never>;
  };
};
type V5State = V5GitHubState | V5BoundTelegramState | UnboundTelegramState |
  (SessionHistory & { version: 5; provider: null; active: false });

function upgradeV5(state: V5State): ProviderState {
  const { sessionId, sessionFile, messages, replies, reactionTargets } = state;
  const root: ProviderState = { version: 6, sessionId, sessionFile, messages, replies, reactionTargets };
  if (state.provider === "github") {
    const { provider: _tag, ...config } = state.config;
    const { account, accountLogin, active, activatedAt, addressingSince, priorScopes, checkpoints, reactionSince } = state;
    root.github = { config, account, accountLogin, active, activatedAt, addressingSince, priorScopes, checkpoints, reactionSince };
  } else if (state.provider === "telegram" && state.config.botId) {
    const { provider: _tag, ...config } = state.config;
    root.telegram = state.activatedAt === undefined
      ? { config, active: false } : { config, active: state.active, activatedAt: state.activatedAt };
  }
  return root;
}
export const isGitHubRecord = (record: ProviderRecord): record is GitHubRecord => record.source.provider === "github";

function upgradeGitHub({ messages, replies, sessionId, sessionFile, reactionTargets, version: _version, ...github }: BotState): GitHubState {
  return {
    version: 6, sessionId, sessionFile, github, reactionTargets,
    messages: Object.fromEntries(Object.entries(messages).map(([id, record]) =>
      [id, { ...record, source: { ...record.source, provider: "github" } }])),
    replies: Object.fromEntries(Object.entries(replies).map(([id, reply]) => [id, { ...reply, provider: "github" }])),
  };
}

/** Temporary legacy fixture access; no production policy uses this projection. */
export function gitHubView({ github, sessionId, sessionFile, reactionTargets, messages, replies }: GitHubState): BotState {
  return {
    ...github, version: 4, sessionId, sessionFile, reactionTargets,
    messages: Object.fromEntries(Object.entries(messages).filter((entry): entry is [string, GitHubRecord] =>
      isGitHubRecord(entry[1])).map(([id, { source, ...record }]) => {
      const { provider: _sourceProvider, ...legacySource } = source;
      return [id, { ...record, source: legacySource }];
    })),
    replies: Object.fromEntries(Object.entries(replies).flatMap(([id, reply]) => {
      if (reply.provider !== "github") return [];
      const { provider: _replyProvider, ...legacyReply } = reply;
      return [[id, legacyReply] as const];
    })),
  };
}

type LegacySource = Pick<IncomingMessage, "id" | "repository" | "source" | "thread" | "url"> & {
  author: GitHubIdentity;
  publishedAt: string;
  lastEditedAt: null;
  editorId: null;
};
type V3State = Omit<BotState, "version" | "accountLogin" | "messages"> & {
  version: 3;
  messages: Record<string, Omit<InboxRecord, "feedback"> & { feedback?: V3Feedback }>;
};
type V2State = Omit<V3State, "version" | "config" | "reactionSince" | "reactionTargets" | "replies" | "messages"> & {
  version: 2;
  config: Omit<BotConfig, "writesEnabled" | "receiptLabelSuffix">;
  messages: Record<string, Omit<InboxRecord, "feedback" | "historicalReceiptLabel">>;
};
type LegacyState = Omit<V2State, "version" | "addressingSince" | "messages"> & {
  version: 1;
  messages: Record<string, Omit<V2State["messages"][string], "source"> & { source: LegacySource }>;
};

function handlePattern(handle: string, flags: string): RegExp {
  const escaped = handle.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&");
  const token = "[\\p{L}\\p{N}_@-]";
  const segment = "[\\p{L}\\p{N}_-]";
  // A colon followed by an address segment joins tokens, not punctuation.
  const suffixBoundary = /^[\p{L}\p{N}_-]/u.test(handle) ? "(?<!" + token + ":)" : "";
  return new RegExp("(?<!" + token + ")" + suffixBoundary + escaped + "(?!" + token + "|:" + segment + ")", flags);
}

export function containsHandle(body: string, handle: string): boolean {
  return !!handle && handlePattern(handle, "u").test(body);
}

const deviceName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
function validFileName(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 68) return false;
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.md(?![\s\S])/.exec(value);
  if (!match || deviceName.test(match[1])) return false;
  if (match[1].length <= 48) return true;
  const suffix = /-([1-9][0-9]*)$/.exec(match[1]);
  return !!suffix && suffix.index <= 48 && Number.isSafeInteger(Number(suffix[1])) && Number(suffix[1]) >= 2 &&
    !deviceName.test(match[1].slice(0, suffix.index));
}

function semanticStem(body: string, lastResort: string, handle?: string, title?: string): string {
  const pattern = handle ? handlePattern(handle, "gu") : undefined;
  const slug = (candidate: string): string => {
    const clean = (pattern ? candidate.replace(pattern, " ") : candidate).normalize("NFKD").replace(/\p{M}/gu, "");
    if (/[\p{Cc}\\/]/u.test(clean) || /^\s*[a-z]:/i.test(clean)) return "";
    const stem = clean.trim().toLowerCase().replace(/\.md$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const prefix = stem.slice(0, 48);
    const boundary = prefix.lastIndexOf("-");
    // Prefer a complete word in the final 12 characters over a mid-word cut.
    const bounded = (stem.length > 48 && stem[48] !== "-" && boundary >= 36 ?
      prefix.slice(0, boundary) : prefix).replace(/-+$/, "");
    return deviceName.test(bounded) ? "" : bounded;
  };
  let fence: string | undefined;
  let fallback = "";
  for (const line of body.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/.exec(line);
    if (heading) {
      const stem = slug(heading[1].replace(/(?:^|[ \t]+)#+[ \t]*$/, ""));
      if (stem) return stem;
    } else if (!fallback) fallback = slug(line);
  }
  return slug(title ?? "") || fallback || lastResort;
}

export function isReceiptLabel(name: string): boolean {
  return name.toLowerCase().startsWith(RECEIPT_PREFIX);
}

export function receiptLabelName(suffix: string | undefined): string | undefined {
  if (!suffix?.trim()) return undefined;
  const name = RECEIPT_PREFIX + suffix;
  if (suffix !== suffix.trim() || Array.from(name).length > 50 || /[\p{Cc}\p{Cs}]/u.test(suffix)) {
    throw new Error("Invalid receipt label suffix");
  }
  return name;
}

function isTitleSource(source: unknown): boolean {
  return source === "issue" || source === "pull_request";
}

export function addressesTarget(target: Pick<IncomingMessage, "source" | "body" | "title">, handle: string): boolean {
  return containsHandle(target.body, handle) ||
    (isTitleSource(target.source) && containsHandle(target.title ?? "", handle));
}

function sameThread(a: ThreadFilter, b: ThreadFilter): boolean {
  return a.repositoryId === b.repositoryId && a.kind === b.kind && a.number === b.number;
}

export function matchesThreadScope(thread: ThreadFilter, scope: Pick<ReceptionScope, "repositories" | "threads">): boolean {
  return scope.repositories.some(r => r.id === thread.repositoryId) &&
    (scope.threads === undefined || scope.threads.some(t => sameThread(t, thread)));
}

export function matchesScope(target: Pick<ReactionTarget, "repository" | "source" | "thread">,
  scope: Pick<ReceptionScope, "repositories" | "sources" | "threads">): boolean {
  return target.repository.id === target.thread.repositoryId && target.thread.kind === sourceThread(target.source) &&
    matchesThreadScope(target.thread, scope) && scope.sources.includes(target.source);
}

export function matchesSender(sender: GitHubIdentity, scope: Pick<ReceptionScope, "authors">): boolean {
  return scope.authors.some(a => a.id === sender.id);
}

function replySource(kind: ThreadFilter["kind"]): SourceKind {
  return kind === "issue" ? "issue_comment" : kind === "pull_request" ? "pull_request_comment" : "discussion_comment";
}

function bindsReply(reply: ReplyIntent, target: Omit<IncomingMessage, "body"> | ReactionTarget, bodyDigest: string): reply is Extract<ReplyIntent, { status: "published" }> {
  return reply.status === "published" && reply.contentId === target.contentId && reply.repository.id === target.repository.id &&
    sameThread(reply.thread, target.thread) && target.source === replySource(reply.thread.kind) && reply.bodyDigest === bodyDigest;
}

export function matchingOwnedReply(
  snapshot: ReactionTarget & Pick<IncomingMessage, "sender" | "body"> & { publishedAt: string; revisionAt?: string },
  config: BotConfig, replies: ProviderState["replies"],
): Extract<GitHubReply, { status: "published" }> | undefined {
  const publishedAt = Date.parse(snapshot.publishedAt);
  // revisionAt represents any verified post-publication edit, including an edit at the same timestamp.
  if (!Number.isFinite(publishedAt) || snapshot.revisionAt !== undefined) return undefined;
  const bodyDigest = digest(snapshot.body);
  return Object.values(replies).find((reply): reply is Extract<GitHubReply, { status: "published" }> =>
    reply.provider === "github" && bindsReply(reply, snapshot, bodyDigest) && reply.accountId === snapshot.sender.id &&
    reply.handle === config.handle && Date.parse(reply.publishedAt) === publishedAt);
}

function reactionReply(message: Omit<IncomingMessage, "body">, bodyDigest: string, replies: Record<string, ProviderReply>) {
  const origin = message.trigger.kind === "reacted" ? message.trigger.reply : undefined;
  if (!origin || !Object.hasOwn(replies, origin.id)) return undefined;
  const reply = replies[origin.id];
  return reply.provider === "github" && reply.handle === origin.handle && bindsReply(reply, message, bodyDigest) &&
    Date.parse(reply.publishedAt) <= Date.parse(message.triggeredAt) ? reply : undefined;
}

function matchesAddressed(message: IncomingMessage, scope: ReceptionScope, reply?: ReplyIntent, historicalLabel = false): boolean {
  if (!matchesScope(message, scope) || !matchesSender(message.sender, scope)) return false;
  const { trigger } = message;
  if (trigger.kind === "labeled") return trigger.label === scope.handle && (historicalLabel || !isReceiptLabel(trigger.label));
  if (trigger.kind === "reacted" && trigger.reply) return reply?.handle === scope.handle;
  return addressesTarget(message, scope.handle);
}

export function matches(message: IncomingMessage, config: ReceptionScope): boolean {
  return matchesAddressed(message, config);
}

export function matchesDelivery(record: InboxRecord, body: string, config: BotConfig, replies: ProviderState["replies"]): boolean {
  const message = { ...record.source, body };
  const reply = message.trigger.kind === "reacted" && message.trigger.reply ? reactionReply(message, digest(body), replies) : undefined;
  return matchesAddressed(message, config, reply,
    record.historicalReceiptLabel === true);
}

export function matchesReception(message: IncomingMessage, state: GitHubBinding, replies: ProviderState["replies"]): boolean {
  const reply = message.trigger.kind === "reacted" && message.trigger.reply ?
    reactionReply(message, digest(message.body), replies) : undefined;
  if (!matchesAddressed(message, state.config, reply)) return false;
  let cutoff = state.activatedAt;
  const history = state.priorScopes ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const prior = history[i];
    if (!matchesAddressed(message, prior.scope, reply)) break;
    cutoff = prior.cutoff;
  }
  const existingCapability = message.trigger.kind === "published" && containsHandle(message.body, state.config.handle);
  const floor = message.trigger.kind === "reacted" ? state.reactionSince : existingCapability ? undefined : state.addressingSince;
  return Date.parse(message.triggeredAt) >= Math.max(Date.parse(cutoff), floor === undefined ? -Infinity : Date.parse(floor));
}

type ReceptionWindow = Pick<GitHubBinding, "activatedAt" | "addressingSince" | "priorScopes" | "checkpoints" | "reactionSince"> &
  Pick<ProviderState, "reactionTargets">;

export function receptionWindow(previous: GitHubBinding | undefined, reactionTargets: ProviderState["reactionTargets"], config: BotConfig, now = new Date()): ReceptionWindow {
  const cutoff = receptionCutoff(now);
  if (!previous) return { activatedAt: cutoff, addressingSince: cutoff, checkpoints: {}, reactionSince: cutoff, reactionTargets: {} };
  const { addressingSince, reactionSince } = previous;
  const activatedAt = new Date(Math.max(Date.parse(cutoff), Date.parse(previous.activatedAt))).toISOString();
  const clearedTargets = () => Object.fromEntries(Object.entries(reactionTargets).map(([id, target]) => [id, { ...target, checkpointAt: undefined }]));
  if (previous.config.handle !== config.handle) return { activatedAt, addressingSince, checkpoints: {}, reactionSince, reactionTargets: clearedTargets() };
  const { handle, repositories, authors, sources, threads } = previous.config;
  const scope = { handle, repositories, authors, sources, threads };
  const keys = (value: ReceptionScope) => JSON.stringify([
    [...new Set(value.repositories.map(r => r.id))].sort(),
    [...new Set(value.authors.map(a => a.id))].sort(),
    [...new Set(value.sources)].sort(),
    value.threads && [...new Set(value.threads.map(t => JSON.stringify([t.repositoryId, t.kind, t.number])))].sort(),
  ]);
  if (keys(scope) === keys(config)) {
    return { activatedAt: previous.activatedAt, addressingSince, reactionSince, reactionTargets, priorScopes: previous.priorScopes, checkpoints: previous.checkpoints };
  }
  return {
    activatedAt,
    addressingSince,
    reactionSince,
    reactionTargets: Object.fromEntries(Object.entries(reactionTargets).map(([id, target]) =>
      [id, target.checkpointAt && Date.parse(target.checkpointAt) > Date.parse(activatedAt) ?
        { ...target, checkpointAt: activatedAt } : target])),
    priorScopes: [...(previous.priorScopes ?? []), { cutoff: previous.activatedAt, scope }],
    // Newly eligible messages start at this change. Preserve prior progress,
    // but do not let a checkpoint ahead of the boundary skip that interval.
    checkpoints: clampCheckpoints(previous.checkpoints, activatedAt),
  };
}

function clampCheckpoints(checkpoints: ReceptionWindow["checkpoints"], cutoff: string): ReceptionWindow["checkpoints"] {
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
export const validAccountLogin = (v: unknown): v is string => nonempty(v) && v.length <= 39 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/i.test(v);
const positiveInteger = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const timestamp = (v: unknown): boolean => nonempty(v) &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
  Number.isFinite(Date.parse(v));
export const canonicalId = (v: unknown): v is string => nonempty(v) && !/^(edit|rename|label|reaction):/.test(v);
const onlyKeys = (v: Record<string, unknown>, ...keys: string[]): boolean => Object.keys(v).every(key => keys.includes(key));
const sha256 = (v: unknown): boolean => nonempty(v) && /^[a-f0-9]{64}$/.test(v);
const identity = (v: unknown): boolean => object(v) && nonempty(v.id) && nonempty(v.login);
const repository = (v: unknown): boolean => object(v) && nonempty(v.id) && nonempty(v.nameWithOwner);
const thread = (v: unknown): boolean => object(v) && nonempty(v.repositoryId) &&
  (v.kind === "issue" || v.kind === "pull_request" || v.kind === "discussion") && positiveInteger(v.number);
export const validReactionContent = (v: unknown): v is ReactionContent => REACTION_CONTENTS.some(content => content === v);
const sourceKind = (v: unknown): boolean => SOURCE_KINDS.some(kind => kind === v);
const errorCode = (error: unknown, code: string): boolean => object(error) && error.code === code;

function validScope(v: unknown): boolean {
  return object(v) && nonempty(v.handle) &&
    Array.isArray(v.repositories) && v.repositories.every(repository) &&
    Array.isArray(v.authors) && v.authors.every(identity) &&
    Array.isArray(v.sources) && v.sources.every(sourceKind) &&
    (v.threads === undefined || (Array.isArray(v.threads) && v.threads.every(thread)));
}

function validConfig(v: unknown, current: boolean): boolean {
  if (!object(v) || !positiveInteger(v.pollIntervalSeconds) || !validScope(v)) return false;
  if (!current) return true;
  if (typeof v.writesEnabled !== "boolean") return false;
  if (v.receiptLabelSuffix === undefined) return true;
  if (typeof v.receiptLabelSuffix !== "string") return false;
  try { return receiptLabelName(v.receiptLabelSuffix) !== undefined; }
  catch { return false; }
}

function validLocator(v: Record<string, unknown>): boolean {
  return object(v.repository) && repository(v.repository) && onlyKeys(v.repository, "id", "nameWithOwner") &&
    object(v.thread) && thread(v.thread) && onlyKeys(v.thread, "repositoryId", "kind", "number") &&
    v.repository.id === v.thread.repositoryId;
}

function validTarget(v: unknown, id: string): v is ReactionTarget {
  return object(v) && canonicalId(id) && v.contentId === id && validLocator(v) && sourceKind(v.source) &&
    object(v.thread) && v.thread.kind === sourceThread(v.source) &&
    (v.checkpointAt === undefined || timestamp(v.checkpointAt)) &&
    onlyKeys(v, "contentId", "repository", "source", "thread", "checkpointAt");
}

/** Check the canonical comment URL shape; the opaque content ID is verified by the mutation response. */
export function matchesReplyPermalink(value: unknown, repository: Repository, thread: ThreadFilter): boolean {
  if (!nonempty(value)) return false;
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/(issues|pull|discussions)\/([1-9][0-9]*)#(issuecomment|discussioncomment)-[1-9][0-9]*$/.exec(value);
  if (!match || match[0] !== value || /\/\.{1,2}$/.test(match[1])) return false;
  const path = thread.kind === "issue" ? "issues" : thread.kind === "pull_request" ? "pull" : "discussions";
  const anchor = thread.kind === "discussion" ? "discussioncomment" : "issuecomment";
  return match[1].toLowerCase() === repository.nameWithOwner.toLowerCase() && match[2] === path &&
    match[3] === String(thread.number) && match[4] === anchor;
}

function validReply(v: unknown, id: string, tagged: boolean): v is ReplyIntent {
  if (!object(v) || !nonempty(id) || v.id !== id || !canonicalId(v.accountId) || !nonempty(v.handle) ||
    !validLocator(v) || !canonicalId(v.destinationId) || !sha256(v.bodyDigest) || !timestamp(v.startedAt)) return false;
  const base = ["id", "accountId", "handle", "repository", "thread", "destinationId", "bodyDigest", "startedAt", "status", ...(tagged ? ["provider"] : [])];
  if (v.status === "published") return canonicalId(v.contentId) && v.contentId !== v.destinationId &&
    nonempty(v.url) && timestamp(v.publishedAt) && onlyKeys(v, ...base, "contentId", "url", "publishedAt");
  return (v.status === "publishing" || v.status === "failed" || v.status === "uncertain") && onlyKeys(v, ...base);
}

function sourceThread(source: unknown): ThreadFilter["kind"] {
  return source === "issue" || source === "issue_comment" ? "issue" :
    source === "discussion" || source === "discussion_comment" ? "discussion" : "pull_request";
}

function validFeedbackAction(v: unknown, ...extra: string[]): boolean {
  return object(v) && (v.status === "queued" ? onlyKeys(v, "status", ...extra) :
    (v.status === "attempted" || v.status === "applied") && canonicalId(v.accountId) &&
    onlyKeys(v, "status", "accountId", ...extra));
}

function validFeedback(v: unknown, record: Record<string, unknown>, source: Omit<IncomingMessage, "body">, legacy: boolean): boolean {
  if (!object(v) || record.status !== "delivered" || !timestamp(record.deliveredAt) ||
    !timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest) || !nonempty(v.handle)) return false;
  if (legacy ? !canonicalId(v.accountId) || (v.eyes !== "pending" && v.eyes !== "applied") ||
    !onlyKeys(v, "accountId", "handle", "eyes", "label") :
    !validFeedbackAction(v.eyes) || !onlyKeys(v, "handle", "eyes", "label")) return false;
  if (v.label === undefined) return true;
  if (source.thread.kind === "discussion" || !object(v.label) || typeof v.label.name !== "string" ||
    !v.label.name.startsWith(RECEIPT_PREFIX)) return false;
  if (legacy ? (v.label.status !== "pending" && v.label.status !== "applied") || !onlyKeys(v.label, "name", "status") :
    !validFeedbackAction(v.label, "name")) return false;
  try { return receiptLabelName(v.label.name.slice(RECEIPT_PREFIX.length)) === v.label.name; }
  catch { return false; }
}

function migrateFeedback({ accountId, handle, eyes, label }: V3Feedback): DeliveryFeedback {
  // Legacy pending can represent an already submitted mutation, not fresh work.
  const action = (status: V3Feedback["eyes"]): FeedbackAction => ({ status: status === "pending" ? "attempted" : "applied", accountId });
  return { handle, eyes: action(eyes), ...(label && { label: { name: label.name, ...action(label.status) } }) };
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

function validSource(v: unknown, id: string, current = true, tagged = false): v is Omit<IncomingMessage, "body"> {
  if (!object(v) || v.id !== id || !nonempty(v.contentId) || /^(edit|rename|label):/.test(v.contentId) ||
    ["body", "author", "publishedAt", "lastEditedAt", "editorId"].some(key => Object.hasOwn(v, key)) ||
    !object(v.repository) || !repository(v.repository) || !identity(v.sender) ||
    !object(v.thread) || !thread(v.thread) || v.thread.repositoryId !== v.repository.id ||
    !nonempty(v.url) || !timestamp(v.triggeredAt) || !object(v.trigger)) return false;
  const root = isTitleSource(v.source);
  if (!sourceKind(v.source) || v.thread.kind !== sourceThread(v.source) ||
    (v.title !== undefined && (!root || typeof v.title !== "string"))) return false;
  const keys = Object.keys(v.trigger).length;
  switch (v.trigger.kind) {
    case "published": return keys === 1 && id === v.contentId;
    case "edited": return keys === 2 && nonempty(v.trigger.editId) && id === "edit:" + v.trigger.editId;
    case "renamed": return root && typeof v.title === "string" && keys === 2 &&
      nonempty(v.trigger.eventId) && id === "rename:" + v.trigger.eventId;
    case "labeled": return root && keys === 3 && nonempty(v.trigger.eventId) &&
      nonempty(v.trigger.label) && id === "label:" + v.trigger.eventId;
    case "reacted": return current && canonicalId(v.contentId) && canonicalId(v.trigger.reactionId) &&
      id === "reaction:" + v.trigger.reactionId && validReactionContent(v.trigger.reaction) &&
      onlyKeys(v, "id", "contentId", "repository", "source", "thread", "sender", "triggeredAt", "trigger", "url", "title", ...(tagged ? ["provider"] : [])) &&
      (keys === 3 && !Object.hasOwn(v.trigger, "reply") || keys === 4 && object(v.trigger.reply) &&
        nonempty(v.trigger.reply.id) && nonempty(v.trigger.reply.handle) && onlyKeys(v.trigger.reply, "id", "handle"));
    default: return false;
  }
}

const telegramId = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]*(?![\s\S])/.test(v) && Number.isSafeInteger(Number(v));
const telegramChatId = (v: unknown): v is string => typeof v === "string" && telegramId(v.startsWith("-") ? v.slice(1) : v);
const telegramUsername = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_]{1,32}(?![\s\S])/.test(v);

function validTelegramTarget(v: unknown): v is TelegramTarget {
  return object(v) && onlyKeys(v, "botId", "chatId", "topicId", "messageId") && telegramId(v.botId) &&
    telegramChatId(v.chatId) && positiveInteger(v.messageId) && (v.topicId === undefined || positiveInteger(v.topicId));
}

// One original publication per bot/chat/message. Topic is routing evidence, not event identity.
export function telegramEventId(target: TelegramTarget): string {
  return "telegram:" + target.botId + ":" + target.chatId + ":" + target.messageId;
}

export function telegramReference(target: TelegramTarget): string {
  return "telegram:" + target.botId + ":" + target.chatId + ":" + (target.topicId ?? 0) + ":" + target.messageId;
}

function telegramName(value: unknown): boolean {
  return typeof value === "string" && value.length <= 512 && !/\p{Cs}/u.test(value);
}
function validPeerFields(v: Record<string, unknown>): boolean {
  return (v.name === undefined || telegramName(v.name)) && (v.username === undefined || telegramUsername(v.username));
}
function validChatFields(v: Record<string, unknown>, id: string): boolean {
  return validPeerFields(v) && (id.startsWith("-") ? v.type === "group" || v.type === "supergroup" : v.type === "private") &&
    (v.isForum === undefined || (typeof v.isForum === "boolean" && (v.type === "supergroup" || v.type === "private")));
}
function validTelegramContext(v: unknown, target: TelegramTarget): boolean {
  return object(v) && onlyKeys(v, "botUsername", "sender", "chat", "topicName") &&
    (v.botUsername === undefined || telegramUsername(v.botUsername)) &&
    (v.sender === undefined || (object(v.sender) && onlyKeys(v.sender, "name", "username") && validPeerFields(v.sender))) &&
    object(v.chat) && onlyKeys(v.chat, "name", "username", "type", "isForum") && validChatFields(v.chat, target.chatId) &&
    (v.topicName === undefined || (target.topicId !== undefined && telegramName(v.topicName)));
}
function validTelegramMetadata(v: unknown, senders: object, chats: object): boolean {
  return object(v) && onlyKeys(v, "senders", "chats") && object(v.senders) && object(v.chats) &&
    Object.entries(v.senders).every(([id, entry]) => Object.hasOwn(senders, id) && object(entry) &&
      onlyKeys(entry, "name", "username", "observedAt") && validPeerFields(entry) && timestamp(entry.observedAt)) &&
    Object.entries(v.chats).every(([id, entry]) => Object.hasOwn(chats, id) && object(entry) &&
      onlyKeys(entry, "name", "username", "type", "isForum", "observedAt", "topics") && validChatFields(entry, id) &&
      timestamp(entry.observedAt) && (entry.topics === undefined || (object(entry.topics) &&
        Object.entries(entry.topics).every(([topicId, topic]) => telegramId(topicId) && object(topic) &&
          onlyKeys(topic, "name", "messageId") && telegramName(topic.name) && positiveInteger(topic.messageId)))));
}
function validTelegramConfig(v: unknown, active: boolean, activatedAt: unknown, legacy = true): boolean {
  if (!object(v) || !onlyKeys(v, ...(legacy ? ["provider"] : []), "botId", "assignmentId", "writesEnabled", "senders", "chats", "metadata") || (legacy && v.provider !== "telegram") ||
    typeof v.writesEnabled !== "boolean" || !object(v.senders) || !object(v.chats)) return false;
  if (v.botId === undefined) {
    return legacy && v.assignmentId === undefined && v.metadata === undefined && !active && activatedAt === undefined && !Object.keys(v.senders).length && !Object.keys(v.chats).length;
  }
  return telegramId(v.botId) && (v.assignmentId === undefined || (typeof v.assignmentId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.assignmentId))) &&
    (activatedAt === undefined ? !active : timestamp(activatedAt)) &&
    Object.entries(v.senders).every(([id, cutoff]) => telegramId(id) && id !== v.botId && timestamp(cutoff)) &&
    Object.entries(v.chats).every(([id, cutoff]) => telegramChatId(id) && timestamp(cutoff)) &&
    (v.metadata === undefined || validTelegramMetadata(v.metadata, v.senders, v.chats));
}

function validTelegramSource(v: unknown, id: string): v is TelegramSource {
  if (!object(v) || !onlyKeys(v, "provider", "id", "target", "senderId", "triggeredAt", "format", "addressing", "entities", "context") ||
    v.provider !== "telegram" || !validTelegramTarget(v.target) || v.id !== id || telegramEventId(v.target) !== id ||
    !telegramId(v.senderId) || v.senderId === v.target.botId || !timestamp(v.triggeredAt) ||
    (v.format !== "text" && v.format !== "rich") || !object(v.addressing)) return false;
  if (v.context !== undefined && !validTelegramContext(v.context, v.target)) return false;
  if (v.entities !== undefined && (v.format !== "text" || !Array.isArray(v.entities) || !v.entities.every(entity =>
    object(entity) && nonempty(entity.type) && typeof entity.offset === "number" && Number.isSafeInteger(entity.offset) &&
    entity.offset >= 0 && positiveInteger(entity.length)))) return false;
  if (v.addressing.kind === "private") return onlyKeys(v.addressing, "kind") && v.target.chatId === v.senderId;
  return v.addressing.kind === "reply" ? onlyKeys(v.addressing, "kind") : v.addressing.kind === "username" &&
    onlyKeys(v.addressing, "kind", "username") && telegramUsername(v.addressing.username);
}

function validTelegramReply(v: unknown, id: string): v is TelegramReply {
  if (!object(v) || v.provider !== "telegram" || !id || v.id !== id || !validTelegramTarget(v.target) ||
    !sha256(v.bodyDigest) || !timestamp(v.startedAt)) return false;
  const base = ["provider", "id", "target", "bodyDigest", "startedAt", "status"];
  if (v.status === "published") return onlyKeys(v, ...base, "result", "publishedAt") && timestamp(v.publishedAt) &&
    validTelegramTarget(v.result) && v.result.botId === v.target.botId && v.result.chatId === v.target.chatId &&
    v.result.topicId === v.target.topicId && v.result.messageId !== v.target.messageId;
  return onlyKeys(v, ...base) && (v.status === "publishing" || v.status === "failed" || v.status === "uncertain");
}

type TelegramAddressed = Pick<TelegramSource, "senderId" | "target" | "addressing" | "triggeredAt">;
function matchesTelegramScope({ senderId, target, addressing }: TelegramAddressed, state: TelegramBinding, usernames: readonly string[]): boolean {
  return state.active && state.activatedAt !== undefined && target.botId === state.config.botId && Object.hasOwn(state.config.senders, senderId) &&
    Object.hasOwn(state.config.chats, target.chatId) && (addressing.kind !== "username" ||
      usernames.some(username => username.toLowerCase() === addressing.username.toLowerCase()));
}

export function matchesTelegramDelivery(record: TelegramRecord, state: TelegramBinding, usernames: readonly string[]): boolean {
  return matchesTelegramScope(record.source, state, usernames);
}
export function matchesTelegramReception(source: TelegramAddressed, state: TelegramBinding, usernames: readonly string[]): boolean {
  return state.activatedAt !== undefined && matchesTelegramScope(source, state, usernames) &&
    Date.parse(source.triggeredAt) >= Math.max(Date.parse(state.activatedAt), Date.parse(state.config.senders[source.senderId]),
      Date.parse(state.config.chats[source.target.chatId]));
}

/** Descriptions never authorize an identity. Keep only the currently authorized scope. */
export function pruneTelegramMetadata(config: TelegramConfig): TelegramMetadata | undefined {
  const metadata = config.metadata;
  if (!metadata) return;
  return { senders: Object.fromEntries(Object.entries(metadata.senders).filter(([id]) => Object.hasOwn(config.senders, id))),
    chats: Object.fromEntries(Object.entries(metadata.chats).filter(([id]) => Object.hasOwn(config.chats, id))) };
}
export function observeTelegram<T extends TelegramConfig>(config: T, { chatId, senderId, triggeredAt, context, topic }: TelegramObservation): T {
  const metadata = pruneTelegramMetadata(config) ?? { senders: {}, chats: {} };
  if (senderId && context.sender && Object.hasOwn(config.senders, senderId)) {
    const prior = metadata.senders[senderId];
    if (!prior || triggeredAt >= prior.observedAt) metadata.senders[senderId] = { ...context.sender, observedAt: triggeredAt };
  }
  if (Object.hasOwn(config.chats, chatId)) {
    const prior = metadata.chats[chatId];
    const chat = !prior || triggeredAt >= prior.observedAt
      ? { ...context.chat, observedAt: triggeredAt, topics: prior?.topics } : { ...prior };
    if (topic && (!chat.topics?.[topic.id] || chat.topics[topic.id].messageId < topic.messageId)) {
      chat.topics = { ...chat.topics, [topic.id]: { name: topic.name, messageId: topic.messageId } };
    }
    metadata.chats[chatId] = chat;
  }
  return { ...config, metadata };
}

export function resolveTelegramReplyTarget(state: ProviderState, reference: string): TelegramTarget | undefined {
  const telegram = state.telegram;
  if (!telegram?.active) return undefined;
  const match = /^telegram:([0-9]+):(-?[0-9]+):([0-9]+):([0-9]+)(?![\s\S])/.exec(reference);
  if (!match) return undefined;
  const [, botId, chatId, topic, message] = match;
  const target = { botId, chatId, ...(topic === "0" ? {} : { topicId: Number(topic) }), messageId: Number(message) };
  if (!validTelegramTarget(target) || telegramReference(target) !== reference ||
    botId !== telegram.config.botId || !Object.hasOwn(telegram.config.chats, chatId)) return undefined;
  const id = telegramEventId(target);
  const record = Object.hasOwn(state.messages, id) ? state.messages[id] : undefined;
  if (record && !isGitHubRecord(record) && telegramReference(record.source.target) === reference) return target;
  return Object.values(state.replies).some(reply => reply.provider === "telegram" && reply.status === "published" &&
    telegramReference(reply.result) === reference) ? target : undefined;
}

// Optional fields set to undefined are absent after the JSON round trip.
export function samePersistedValue(a: object, b: object): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

export function sameReplyRequest(a: ProviderReply, b: ProviderReply): boolean {
  if (a.id !== b.id || a.bodyDigest !== b.bodyDigest) return false;
  if (a.provider === "telegram") return b.provider === "telegram" && telegramReference(a.target) === telegramReference(b.target);
  return b.provider === "github" && a.accountId === b.accountId && a.handle === b.handle &&
    a.repository.id === b.repository.id && sameThread(a.thread, b.thread) && a.destinationId === b.destinationId;
}

async function readRegular(path: string, expected?: BigIntStats): Promise<{ bytes: Buffer; stat: BigIntStats }> {
  // Windows lacks atomic O_NOFOLLOW. Only use a trusted, private profile;
  // entry/handle checks detect substitutions but cannot replace that boundary.
  const entry = process.platform === "win32" ? await lstat(path, { bigint: true }) : undefined;
  if (entry && !entry.isFile()) throw new Error("Inbox entry is not a regular file");
  const flags = entry ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags);
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw new Error("Inbox entry is not a regular file");
    if ((expected !== undefined && !sameFile(expected, stat)) || (entry && !sameFile(entry, stat))) throw new Error("Inbox artifact conflict");
    const bytes = await file.readFile();
    if (entry && !sameFile(stat, await lstat(path, { bigint: true }).catch(() => { throw new Error("Inbox artifact conflict"); }))) {
      throw new Error("Inbox artifact conflict");
    }
    return { stat, bytes };
  } finally {
    await file.close();
  }
}

function sameFile(expected: BigIntStats, entry: BigIntStats): boolean {
  return entry.isFile() && entry.dev === expected.dev && entry.ino === expected.ino;
}

async function atomicWrite(path: string, contents: string | Buffer, publish: typeof rename): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
    // Windows may briefly reject replacement while a reader or scanner holds
    // the destination open. Retry the same atomic operation, never unlink it.
    for (let attempt = 0; ; attempt++) {
      try { await publish(temp, path); break; }
      catch (error) {
        if (process.platform !== "win32" || attempt >= 5 ||
          !["EPERM", "EACCES", "EBUSY"].some(code => errorCode(error, code))) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function directoriesReady(create: boolean, paths: string[]): Promise<boolean> {
  for (const path of paths) {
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

function validateGlobalSettings(settings: unknown): asserts settings is GlobalSettings {
  if (!object(settings) || !onlyKeys(settings, "defaultAccount") ||
    (settings.defaultAccount !== undefined && !validAccountLogin(settings.defaultAccount))) {
    throw new Error("Invalid Pi Bots global settings");
  }
}

export async function readGlobalSettings(agentDir: string): Promise<GlobalSettings> {
  const directory = resolve(agentDir, "pi-bots");
  if (!await directoriesReady(false, [directory])) return {};
  let bytes: Buffer;
  try { ({ bytes } = await readRegular(join(directory, "settings.json"))); }
  catch (error) {
    if (errorCode(error, "ENOENT")) return {};
    throw error;
  }
  let settings: unknown;
  try { settings = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Malformed Pi Bots global settings"); }
  validateGlobalSettings(settings);
  return settings;
}

export async function saveGlobalSettings(agentDir: string, settings: GlobalSettings, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  validateGlobalSettings(settings);
  const directory = resolve(agentDir, "pi-bots");
  await directoriesReady(true, [directory]);
  // Never replace malformed or unreadable preferences, including symlinks.
  await readGlobalSettings(agentDir);
  await atomicWrite(join(directory, "settings.json"), JSON.stringify(settings), (temp, path) => {
    // The command can be cancelled during validation or staging. Do not start the rename if stale.
    signal?.throwIfAborted();
    return rename(temp, path);
  });
}

// Mutations are serialized by the session coordinator.
export type SessionWriterInfo = { nonce: string; pid: number };
export class SessionWriterBusy extends Error {
  readonly observed: SessionWriterInfo;
  constructor(observed: SessionWriterInfo) {
    super("Another Pi Bots runtime owns this session. Stop it before recovering ownership.");
    this.observed = observed;
  }
}
export type SessionWriter = { fence(): boolean; close(): Promise<void> };

export class Inbox {
  private readonly directories: string[];
  private readonly statePath: string;
  private readonly artifacts: string;
  private readonly files: string;
  private readonly reservations: string;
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
    this.files = join(bot, "files");
    this.reservations = join(bot, "file-reservations");
  }

  private get writerPath(): string { return join(this.directories.at(-1)!, "writer.lock"); }

  private async writerInfo(): Promise<SessionWriterInfo | undefined> {
    if (!await this.directoriesReady(false)) return undefined;
    try {
      if (!(await lstat(this.writerPath)).isDirectory()) throw new Error("Invalid session writer lock");
    } catch (error) {
      if (errorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    const names = await readdir(this.writerPath);
    // An empty directory after interrupted release is not authority. If the
    // platform cannot atomically replace it, repair only with all runtimes stopped.
    if (!names.length) return undefined;
    const nonce = names[0];
    if (names.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nonce)) {
      throw new Error("Invalid session writer lock");
    }
    const { bytes } = await readRegular(join(this.writerPath, nonce));
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!object(value) || !onlyKeys(value, "nonce", "pid") || value.nonce !== nonce ||
        typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) throw new Error("Invalid session writer lock");
    return { nonce, pid: value.pid };
  }

  private async releaseWriter(nonce: string): Promise<void> {
    // Only the successful removal of this exact marker permits cleanup.
    // A replacement owner has a different marker, so its nonempty directory
    // cannot be removed even if acquisition races with the final rmdir.
    try { await unlink(join(this.writerPath, nonce)); }
    catch (error) { if (errorCode(error, "ENOENT")) return; throw error; }
    try { await rmdir(this.writerPath); }
    catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].some(code => errorCode(error, code))) throw error;
    }
  }

  /** Acquire before session-wide migration, recovery or any communication mutation. */
  async claimWriter(): Promise<SessionWriter> {
    await this.directoriesReady(true);
    const nonce = randomUUID();
    const temporary = this.writerPath + "." + nonce;
    await mkdir(temporary, { mode: 0o700 });
    try {
      await writeFile(join(temporary, nonce), JSON.stringify({ nonce, pid: process.pid }), { flag: "wx", mode: 0o600 });
      try { await rename(temporary, this.writerPath); }
      catch (error) {
        const observed = await this.writerInfo();
        if (observed) throw new SessionWriterBusy(observed);
        throw error;
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
    const marker = join(this.writerPath, nonce);
    const stat = await lstat(marker, { bigint: true });
    let closed = false;
    const fence = () => {
      try { return !closed && lstatSync(this.writerPath).isDirectory() && sameFile(stat, lstatSync(marker, { bigint: true })); }
      catch { return false; }
    };
    return { fence, close: async () => {
      const owned = fence();
      closed = true;
      if (owned) await this.releaseWriter(nonce);
    } };
  }

  /** Only after explicit confirmation that the observed owner has stopped. */
  async recoverWriter(observed: SessionWriterInfo): Promise<void> {
    const actual = await this.writerInfo();
    if (!actual || !samePersistedValue(actual, observed)) throw new Error("Session writer changed; inspect it again");
    await this.releaseWriter(observed.nonce);
  }

  private artifactPath(messageId: string): string {
    return join(this.artifacts, digest(messageId) + ".md");
  }

  exposedPath(record: RecordBase): string {
    const canonical = this.artifactPath(record.messageId);
    if (record.artifactPath !== canonical) throw new Error("Invalid inbox artifact path");
    if (record.fileName === undefined) return canonical;
    if (!validFileName(record.fileName)) throw new Error("Invalid inbox artifact filename");
    return join(this.files, record.fileName);
  }

  private async directoriesReady(create: boolean, paths = this.directories): Promise<boolean> {
    return directoriesReady(create, paths);
  }

  private validate(state: unknown): asserts state is ProviderState | V5State | BotState | V3State | V2State | LegacyState {
    if (!object(state) || (state.version !== 1 && state.version !== 2 && state.version !== 3 && state.version !== 4 && state.version !== 5 && state.version !== 6) ||
      (state.version !== 6 && typeof state.active !== "boolean") || !object(state.messages)) {
      throw new Error("Invalid inbox state");
    }
    const tagged = state.version >= 5;
    if (state.version === 6) {
      if (!onlyKeys(state, "version", "sessionId", "sessionFile", "github", "telegram", "messages", "replies", "reactionTargets")) {
        throw new Error("Invalid inbox state");
      }
      const gh = state.github;
      if (gh !== undefined && (!object(gh) || !onlyKeys(gh, "account", "accountLogin", "active", "config", "activatedAt",
          "addressingSince", "priorScopes", "checkpoints", "reactionSince") || typeof gh.active !== "boolean" ||
          !identity(gh.account) || (gh.accountLogin !== undefined && !validAccountLogin(gh.accountLogin)) ||
          !timestamp(gh.activatedAt) || !timestamp(gh.addressingSince) || !timestamp(gh.reactionSince) ||
          !validConfig(gh.config, true) || !validScopeHistory(gh.priorScopes, gh.config, gh.activatedAt) ||
          !object(gh.checkpoints) || !Object.values(gh.checkpoints).every(timestamp))) throw new Error("Invalid GitHub inbox binding");
      const tg = state.telegram;
      if (tg !== undefined && (!object(tg) || !onlyKeys(tg, "config", "active", "activatedAt") ||
          typeof tg.active !== "boolean" || !validTelegramConfig(tg.config, tg.active, tg.activatedAt, false))) {
        throw new Error("Invalid Telegram inbox state");
      }
    } else if (tagged && state.provider === null) {
      if (state.active || !onlyKeys(state, "version", "provider", "sessionId", "sessionFile", "active", "messages", "replies", "reactionTargets")) {
        throw new Error("Invalid unbound inbox state");
      }
    } else if (tagged && state.provider === "telegram") {
      if (!validTelegramConfig(state.config, state.active === true, state.activatedAt) || !onlyKeys(state, "version", "provider", "sessionId", "sessionFile",
        "active", "activatedAt", "config", "replies", "messages", "reactionTargets")) throw new Error("Invalid Telegram inbox state");
    } else if ((tagged && (state.provider !== "github" || !object(state.config) || state.config.provider !== "github")) ||
      !timestamp(state.activatedAt) || (state.version !== 1 && !timestamp(state.addressingSince)) || !identity(state.account) ||
      !validConfig(state.config, state.version >= 3) ||
      (state.accountLogin !== undefined && (state.version < 4 || !validAccountLogin(state.accountLogin))) ||
      !validScopeHistory(state.priorScopes, state.config, state.activatedAt) ||
      !object(state.checkpoints) || !Object.values(state.checkpoints).every(timestamp) ||
      (state.version >= 3 && !timestamp(state.reactionSince))) {
      throw new Error("Invalid inbox state");
    }
    const replies = new Map<string, GitHubReply>();
    const telegramReplies: TelegramReply[] = [];
    const telegramTargets = new Set<string>();
    if (state.version >= 3) {
      if (!object(state.reactionTargets) || !object(state.replies)) {
        throw new Error("Invalid inbox state");
      }
      for (const [id, target] of Object.entries(state.reactionTargets)) {
        if (!validTarget(target, id)) throw new Error("Invalid inbox reaction target");
      }
      const ownedContent = new Set<string>();
      for (const [id, reply] of Object.entries(state.replies)) {
        if (!nonempty(state.sessionFile)) throw new Error("Invalid inbox reply");
        if (tagged && validTelegramReply(reply, id)) {
          telegramReplies.push(reply);
          if (reply.status === "published") {
            const key = telegramEventId(reply.result);
            if (ownedContent.has(key)) throw new Error("Invalid Telegram reply ownership");
            ownedContent.add(key);
            telegramTargets.add(telegramReference(reply.result));
          }
          continue;
        }
        if ((tagged && (!object(reply) || reply.provider !== "github")) || !validReply(reply, id, tagged)) {
          throw new Error("Invalid inbox reply");
        }
        if (reply.status === "published") {
          const target = Object.hasOwn(state.reactionTargets, reply.contentId) ? state.reactionTargets[reply.contentId] : undefined;
          const key = "github:" + reply.contentId;
          if (ownedContent.has(key) || !validTarget(target, reply.contentId) || !bindsReply(reply, target, reply.bodyDigest) ||
              !matchesReplyPermalink(reply.url, reply.repository, reply.thread)) {
            throw new Error("Invalid inbox reply ownership");
          }
          ownedContent.add(key);
        }
        replies.set(id, { ...reply, provider: "github" });
      }
    }
    if (state.sessionId !== this.sessionId ||
      (state.sessionFile !== undefined && state.sessionFile !== this.sessionFile)) {
      throw new Error("Inbox belongs to a different Pi session");
    }
    const replyIndex = Object.fromEntries(replies);
    const deliveryIds = new Set<string>();
    const fileNames = new Set<string>();
    for (const [id, record] of Object.entries(state.messages)) {
      if (!id || !object(record) || record.messageId !== id || !nonempty(record.deliveryId) ||
        deliveryIds.has(record.deliveryId) || record.artifactPath !== this.artifactPath(id) ||
        (record.fileName !== undefined && (!validFileName(record.fileName) || fileNames.has(record.fileName))) ||
        !sha256(record.contentDigest) || !timestamp(record.receivedAt) ||
        (record.dispatchedAt !== undefined && !timestamp(record.dispatchedAt)) ||
        (record.deliveredAt !== undefined && !timestamp(record.deliveredAt)) ||
        (record.envelopeDigest !== undefined && !sha256(record.envelopeDigest)) ||
        (record.status === "dispatching" && (!timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest))) ||
        !["pending", "dispatching", "delivered", "uncertain", "discarded"].some(s => s === record.status)) {
        throw new Error("Invalid inbox record");
      }
      deliveryIds.add(record.deliveryId);
      if (record.fileName !== undefined) fileNames.add(record.fileName);
      if (tagged && validTelegramSource(record.source, id)) {
        const feedback = record.feedback;
        if (!onlyKeys(record, "messageId", "deliveryId", "artifactPath", "fileName", "contentDigest", "status", "source",
          "receivedAt", "dispatchedAt", "deliveredAt", "envelopeDigest", "feedback") ||
          (record.status === "delivered" && (!timestamp(record.deliveredAt) || !timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest))) ||
          (feedback !== undefined && (record.status !== "delivered" || !object(feedback) ||
            !onlyKeys(feedback, "status") || !["queued", "attempted", "applied"].some(status => status === feedback.status)))) {
          throw new Error("Invalid Telegram inbox record");
        }
        telegramTargets.add(telegramReference(record.source.target));
        continue;
      }
      if ((tagged && (!object(record.source) || record.source.provider !== "github")) ||
        !(state.version === 1 ? validLegacySource(record.source, id) : validSource(record.source, id, state.version >= 3, tagged))) {
        throw new Error("Invalid inbox record");
      }
      if (state.version >= 3) {
        if (Object.hasOwn(record, "body") || !validSource(record.source, id, true, tagged) ||
          (record.feedback !== undefined && !validFeedback(record.feedback, record, record.source, state.version === 3)) ||
          ((record.source.trigger.kind === "labeled" && isReceiptLabel(record.source.trigger.label)) ?
            record.historicalReceiptLabel !== true : Object.hasOwn(record, "historicalReceiptLabel")) ||
          (record.source.trigger.kind === "reacted" && record.source.trigger.reply &&
            (typeof record.contentDigest !== "string" || !reactionReply(record.source, record.contentDigest, replyIndex)))) {
          throw new Error("Invalid inbox record");
        }
      } else if (Object.hasOwn(record, "feedback") || Object.hasOwn(record, "historicalReceiptLabel")) {
        throw new Error("Invalid legacy inbox record");
      }
    }
    if (telegramReplies.some(reply => !telegramTargets.has(telegramReference(reply.target)))) {
      throw new Error("Invalid Telegram reply destination");
    }
  }

  private async readState(): Promise<ProviderState | V5State | BotState | V3State | V2State | LegacyState | undefined> {
    if (!await this.directoriesReady(false)) return undefined;
    let contents: Buffer;
    try { ({ bytes: contents } = await readRegular(this.statePath)); }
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

  /** GitHub-only compatibility entry point. Mixed history requires loadState(). */
  async load(): Promise<BotState | undefined> {
    const state = await this.loadState();
    return state === undefined ? undefined : this.legacyView(state);
  }

  private legacyView(state: ProviderState): BotState {
    if (!hasGitHub(state) || state.telegram || Object.values(state.messages).some(record => !isGitHubRecord(record)) ||
      Object.values(state.replies).some(reply => reply.provider !== "github")) throw new Error("Inbox requires provider-aware access");
    return gitHubView(state);
  }

  /** Validated snapshot for inspection before ownership. Legacy data is projected, not migrated on disk. */
  async peekState(): Promise<ProviderState | undefined> {
    const stored = await this.readState();
    if (!stored) return undefined;
    if (stored.version === 6) return stored;
    const projected = stored.version === 5 ? upgradeV5(stored) : await this.projectLegacy(stored);
    this.validate(projected);
    return projected;
  }

  // Use only on session startup under exclusive session writer ownership.
  async loadState(): Promise<ProviderState | undefined> {
    const stored = await this.readState();
    if (!stored) return undefined;
    const state = stored.version === 6 ? stored : stored.version === 5 ? upgradeV5(stored) : await this.projectLegacy(stored);
    const interrupted = Object.values(state.replies).some(reply => reply.status === "publishing");
    if (stored === state && !interrupted) return state;
    const replies = Object.fromEntries(Object.entries(state.replies).map(([id, reply]): [string, ProviderReply] =>
      [id, reply.status === "publishing" ? { ...reply, status: "uncertain" } : reply]));
    const next = { ...state, replies };
    // Migration preserves an unbound session; saveState() handles first transcript binding.
    await this.writeState(next);
    return next;
  }

  private async projectLegacy(state: BotState | V3State | V2State | LegacyState): Promise<GitHubState> {
    if (state.version === 3 || state.version === 4) {
      const messages = state.version === 4 ? state.messages : Object.fromEntries(Object.entries(state.messages).map(([id, record]) => {
        const { feedback, ...rest } = record;
        return [id, feedback ? { ...rest, feedback: migrateFeedback(feedback) } : rest];
      }));
      return upgradeGitHub({ ...state, version: 4, messages });
    }
    const reactionSince = receptionCutoff();
    const addressingSince = state.version === 1 ? reactionSince : state.addressingSince;
    const messages: BotState["messages"] = state.version === 1 ? Object.fromEntries(Object.entries(state.messages).map(([key, record]) => {
      const { id, repository, source, thread, author, publishedAt, url } = record.source;
      return [key, { ...record, source: {
        id, repository, source, thread, url,
        contentId: id, sender: author, triggeredAt: publishedAt, trigger: { kind: "published" },
      } }];
    })) : Object.fromEntries(Object.entries(state.messages).map(([id, record]) =>
      [id, record.source.trigger.kind === "labeled" && isReceiptLabel(record.source.trigger.label) ?
        { ...record, historicalReceiptLabel: true } : record]));
    const next: BotState = {
      ...state, version: 4, addressingSince, reactionSince, messages, replies: {}, reactionTargets: {},
      config: { ...state.config, writesEnabled: DEFAULT_WRITES_ENABLED },
      checkpoints: clampCheckpoints(state.checkpoints, reactionSince),
    };
    delete next.config.receiptLabelSuffix;
    if (Object.keys(messages).length && await this.directoriesReady(false, [...this.directories, this.artifacts]).catch(() => false)) {
      const targets = new Map<string, ReactionTarget>();
      for (const record of Object.values(messages)) {
        const { contentId, repository, source, thread, title } = record.source;
        const target = { contentId, repository: { id: repository.id, nameWithOwner: repository.nameWithOwner }, source,
          thread: { repositoryId: thread.repositoryId, kind: thread.kind, number: thread.number } };
        if (!validTarget(target, contentId) || targets.has(contentId) || !matchesScope(target, next.config)) continue;
        // Missing or damaged legacy artifacts cannot establish addressing. Don't repair or replace them during migration.
        try {
          const { bytes } = await readRegular(record.artifactPath);
          if (hash(bytes) !== record.contentDigest) continue;
          const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          if (addressesTarget({ source, title, body }, next.config.handle)) targets.set(contentId, target);
        } catch { /* Leave unverifiable targets to normal discovery. */ }
      }
      next.reactionTargets = Object.fromEntries(targets);
    }
    return upgradeGitHub(next);
  }

  private async currentState(): Promise<ProviderState | undefined> {
    const stored = await this.readState();
    if (stored && stored.version !== 6) throw new Error("Reload inbox before writing state");
    return stored;
  }

  private checkHistory(state: ProviderState, stored: ProviderState | undefined): void {
    for (const record of Object.values(state.messages)) {
      if (isGitHubRecord(record) && record.historicalReceiptLabel) {
        const prior = stored && Object.hasOwn(stored.messages, record.messageId) ? stored.messages[record.messageId] : undefined;
        if (!prior || !isGitHubRecord(prior) || !prior.historicalReceiptLabel || !isDeepStrictEqual(prior.source, record.source)) {
          throw new Error("Invalid historical receipt label record");
        }
      }
    }
    for (const [id, prior] of Object.entries(stored?.messages ?? {})) {
      const next = Object.hasOwn(state.messages, id) ? state.messages[id] : undefined;
      if (!next || next.artifactPath !== prior.artifactPath ||
        next.fileName !== prior.fileName || next.contentDigest !== prior.contentDigest || next.receivedAt !== prior.receivedAt ||
        !samePersistedValue(next.source, prior.source)) throw new Error("Cannot replace accepted inbox history");
    }
    for (const [id, reply] of Object.entries(state.replies)) {
      if (reply.provider !== "telegram" || (stored && Object.hasOwn(stored.replies, id))) continue;
      if (reply.status !== "publishing" || !stored?.telegram || !state.telegram ||
        !stored.telegram.config.writesEnabled || !state.telegram.config.writesEnabled ||
        !resolveTelegramReplyTarget(stored, telegramReference(reply.target)) ||
        !resolveTelegramReplyTarget(state, telegramReference(reply.target))) throw new Error("Invalid new Telegram reply intent");
    }
    for (const [id, prior] of Object.entries(stored?.replies ?? {})) {
      const next = Object.hasOwn(state.replies, id) ? state.replies[id] : undefined;
      if (!next || !sameReplyRequest(prior, next) || prior.startedAt !== next.startedAt ||
        (prior.status !== "publishing" && !samePersistedValue(prior, next))) throw new Error("Cannot replace reply intent");
    }
  }

  async save(state: BotState): Promise<void> {
    this.validate(state);
    if (state.version !== 4) throw new Error("Invalid inbox state");
    const stored = await this.currentState();
    if (stored) {
      const prior = this.legacyView(stored);
      if (prior.addressingSince !== state.addressingSince || prior.reactionSince !== state.reactionSince) {
        throw new Error("Reload inbox before writing state");
      }
    }
    const next = upgradeGitHub(state);
    this.checkHistory(next, stored);
    await this.writeState(next, this.sessionFile);
    if (this.sessionFile !== undefined) state.sessionFile = this.sessionFile;
  }

  async saveState(state: ProviderState): Promise<void> {
    this.validate(state);
    if (state.version !== 6) throw new Error("Invalid inbox state");
    const stored = await this.currentState();
    this.checkHistory(state, stored);
    await this.writeState(state, this.sessionFile);
    if (this.sessionFile !== undefined) state.sessionFile = this.sessionFile;
  }

  private async writeState(state: ProviderState, sessionFile = state.sessionFile): Promise<void> {
    this.validate(state);
    if (state.version !== 6) throw new Error("Invalid inbox state");
    await this.directoriesReady(true);
    await atomicWrite(this.statePath, JSON.stringify({ ...state, sessionFile }), rename);
  }

  private async allocateName(canonical: string, expected: BigIntStats, stem: string, assigned: Set<string>): Promise<string> {
    for (let suffix = 1; Number.isSafeInteger(suffix); suffix++) {
      const name = stem + (suffix === 1 ? "" : "-" + suffix) + ".md";
      if (!validFileName(name)) throw new Error("Invalid inbox artifact filename");
      if (assigned.has(name)) continue;
      const path = join(this.files, name);
      // Do not reserve an already occupied public name for a different inode.
      try { if (!sameFile(expected, await lstat(path, { bigint: true }))) continue; }
      catch (error) { if (!errorCode(error, "ENOENT")) throw error; }
      const claim = join(this.reservations, name);
      if (!sameFile(expected, await lstat(canonical, { bigint: true }))) throw new Error("Inbox artifact conflict");
      try { await link(canonical, claim); }
      catch (error) {
        if (!errorCode(error, "EEXIST")) throw error;
        if (!sameFile(expected, await lstat(claim, { bigint: true }))) continue;
      }
      if (!sameFile(expected, await lstat(claim, { bigint: true }))) throw new Error("Inbox artifact conflict");
      // Keep the claim even if publication is interrupted or the public link disappears.
      try { await link(claim, path); }
      catch (error) { if (!errorCode(error, "EEXIST")) throw error; }
      // A foreign entry may have appeared since the precheck; never replace it.
      if (!sameFile(expected, await lstat(path, { bigint: true }))) continue;
      if (!sameFile(expected, await lstat(claim, { bigint: true })) ||
        !sameFile(expected, await lstat(canonical, { bigint: true }))) throw new Error("Inbox artifact conflict");
      return name;
    }
    throw new Error("Inbox artifact filenames exhausted");
  }

  async accept(state: BotState, message: IncomingMessage): Promise<boolean> {
    this.validate(state);
    if (state.version !== 4) throw new Error("Invalid inbox state");
    const next = upgradeGitHub(state);
    const stored = await this.currentState();
    if (stored) this.legacyView(stored);
    if (!await this.admitGitHub(next, message, stored)) return false;
    Object.assign(state, gitHubView(next));
    return true;
  }

  async acceptGitHub(state: GitHubState, message: IncomingMessage): Promise<boolean> {
    return this.admitGitHub(state, message, await this.currentState());
  }

  private async admitGitHub(state: GitHubState, message: IncomingMessage, stored: ProviderState | undefined): Promise<boolean> {
    const { body, ...source } = message;
    const github = state.github;
    if (!github.active || typeof body !== "string" || Object.hasOwn(state.messages, message.id) || !nonempty(message.id) ||
      !validSource(source, message.id) || !matchesReception(message, github, state.replies)) return false;
    if (stored && (!stored.github || stored.github.addressingSince !== github.addressingSince || stored.github.reactionSince !== github.reactionSince ||
        !samePersistedValue(stored.telegram ?? {}, state.telegram ?? {}))) {
      throw new Error("Reload inbox before writing state");
    }
    if (stored && Object.hasOwn(stored.messages, message.id)) return false;
    if (source.trigger.kind === "reacted" && source.trigger.reply) {
      if (!stored?.github || stored.github.account.id !== github.account.id || stored.github.config.handle !== github.config.handle) return false;
      const bodyDigest = digest(body);
      const reply = reactionReply(source, bodyDigest, stored.replies);
      if (!reply || !isDeepStrictEqual(reply, reactionReply(source, bodyDigest, state.replies))) return false;
    }
    await this.admit(state, { ...source, provider: "github" }, body,
      semanticStem(body, message.source.replace(/_/g, "-") + "-" + message.thread.number, github.config.handle, message.title), stored);
    return true;
  }

  /** A thrown error holds the Telegram update; all three outcomes permit prefix acknowledgement. */
  async acceptTelegram(state: TelegramState, message: TelegramIncoming, usernames: readonly string[], topic?: TelegramTopic): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const { body, ...source } = message;
    if (!validTelegramSource(source, source.id) || typeof body !== "string" || /\p{Cs}/u.test(body)) {
      throw new Error("Invalid Telegram inbox message");
    }
    if (source.entities?.some(({ offset, length }) => offset + length > body.length ||
      [offset, offset + length].some(index => /[\uDC00-\uDFFF]/.test(body.charAt(index))))) {
      throw new Error("Invalid Telegram inbox entities");
    }
    if (source.format === "rich") {
      try { if (!object(JSON.parse(body))) throw new Error(); }
      catch { throw new Error("Invalid Telegram rich message"); }
    }
    this.validate(state);
    const stored = await this.currentState();
    const telegram = state.telegram;
    if (!stored?.telegram || !samePersistedValue(stored.telegram, telegram) ||
      !samePersistedValue(stored.github ?? {}, state.github ?? {}) || !samePersistedValue(stored.messages, state.messages)) {
      throw new Error("Reload inbox before writing state");
    }
    if (!telegram.active || telegram.activatedAt === undefined || source.target.botId !== telegram.config.botId) {
      throw new Error("Telegram inbox binding is not active");
    }
    if (Object.hasOwn(stored.messages, source.id)) {
      const prior = stored.messages[source.id];
      const { context: _context, ...identity } = source;
      if (isGitHubRecord(prior)) throw new Error("Telegram inbox duplicate conflict");
      const { context: _priorContext, ...priorIdentity } = prior.source;
      if (!samePersistedValue(priorIdentity, identity) || await this.readArtifact(prior) !== body) {
        throw new Error("Telegram inbox duplicate conflict");
      }
      return "duplicate";
    }
    const { target, senderId, addressing } = source;
    if (!matchesTelegramReception(source, telegram, usernames)) return "irrelevant";
    const next = source.context ? { ...state, telegram: { ...telegram, config: observeTelegram(telegram.config, {
      chatId: target.chatId, senderId, triggeredAt: source.triggeredAt, context: source.context,
      topic: topic?.id === target.topicId ? topic : undefined,
    }) } } : state;
    if (source.context && target.topicId !== undefined) {
      const known = next.telegram.config.metadata?.chats[target.chatId]?.topics?.[target.topicId];
      if (known && known.messageId <= target.messageId) source.context = { ...source.context, topicName: known.name };
    }
    const stem = "telegram-" + (source.format === "rich" ? "rich-" : "") + target.messageId;
    await this.admit(next, source, body, source.format === "rich" ? stem :
      semanticStem(body, stem, addressing.kind === "username" ? "@" + addressing.username : undefined), stored);
    Object.assign(state, next);
    return "accepted";
  }

  private async admit(state: ProviderState, source: ProviderRecord["source"], body: string, stem: string, stored: ProviderState | undefined): Promise<void> {
    this.validate(state);
    await this.directoriesReady(true, [...this.directories, this.artifacts, this.files, this.reservations]);
    const artifactPath = this.artifactPath(source.id);
    const bytes = Buffer.from(body, "utf8");
    const contentDigest = hash(bytes);
    // Publish atomically without replacing an artifact left by a previous attempt.
    try { await atomicWrite(artifactPath, bytes, link); }
    catch (error) {
      if (!errorCode(error, "EEXIST")) throw error;
    }
    const canonical = await readRegular(artifactPath);
    if (hash(canonical.bytes) !== contentDigest) throw new Error("Inbox artifact conflict");
    const assigned = new Set([...Object.values(state.messages), ...Object.values(stored?.messages ?? {})]
      .flatMap(record => record.fileName === undefined ? [] : [record.fileName]));
    const fileName = await this.allocateName(artifactPath, canonical.stat, stem, assigned);
    const base: RecordBase = {
      messageId: source.id, deliveryId: randomUUID(), artifactPath, fileName, contentDigest,
      status: "pending", receivedAt: new Date().toISOString(),
    };
    const record: ProviderRecord = source.provider === "github" ? { ...base, source } : { ...base, source };
    const next = { ...state, messages: { ...state.messages, [source.id]: record } };
    this.checkHistory(next, stored);
    await this.writeState(next, this.sessionFile);
    if (this.sessionFile !== undefined) next.sessionFile = this.sessionFile;
    Object.assign(state, next);
  }

  async readArtifact(record: RecordBase): Promise<string> {
    const path = this.exposedPath(record);
    const canonicalPath = record.artifactPath;
    if (!await this.directoriesReady(false, [...this.directories, this.artifacts])) {
      throw new Error("Inbox artifact directory is missing");
    }
    const canonical = await readRegular(canonicalPath);
    if (hash(canonical.bytes) !== record.contentDigest) throw new Error("Inbox artifact digest mismatch");
    let bytes = canonical.bytes;
    if (record.fileName !== undefined) {
      // Canonical-only legacy records need no claim. Semantic records must already own one.
      const claim = join(this.reservations, record.fileName);
      if (!await this.directoriesReady(false, [this.reservations]) ||
        !sameFile(canonical.stat, await lstat(claim, { bigint: true }))) throw new Error("Inbox artifact conflict");
      if (!await this.directoriesReady(false, [this.files])) await this.directoriesReady(true, [this.files]);
      let semantic;
      try { semantic = await readRegular(path, canonical.stat); }
      catch (error) {
        if (!errorCode(error, "ENOENT")) throw error;
        if (!sameFile(canonical.stat, await lstat(canonicalPath, { bigint: true })) ||
          !sameFile(canonical.stat, await lstat(claim, { bigint: true }))) throw new Error("Inbox artifact conflict");
        try { await link(claim, path); }
        catch (linkError) { if (!errorCode(linkError, "EEXIST")) throw linkError; }
        semantic = await readRegular(path, canonical.stat);
      }
      if (hash(semantic.bytes) !== record.contentDigest ||
        !sameFile(canonical.stat, await lstat(claim, { bigint: true })) ||
        !sameFile(canonical.stat, await lstat(canonicalPath, { bigint: true })) ||
        !sameFile(semantic.stat, await lstat(path, { bigint: true }))) throw new Error("Inbox artifact conflict");
      bytes = semantic.bytes;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }
}

export function envelope(record: InboxRecord | TelegramRecord, handle: string, body: string, resolvedPath = record.artifactPath): string {
  const metadata = record.source;
  if (!("repository" in metadata)) {
    const { senderId, triggeredAt, target, format } = metadata;
    return [
      "Incoming Telegram message", "",
      "Sender ID: " + senderId + " (authorized sender)",
      ...(metadata.context ? [
        "Receiving bot: " + (metadata.context.botUsername ? "@" + metadata.context.botUsername : target.botId),
        "Sender (externally supplied): " + JSON.stringify(metadata.context.sender ?? {}),
        "Chat ID: " + target.chatId,
        "Chat type: " + (metadata.context.chat.isForum ? "forum" : metadata.context.chat.type),
        "Chat (externally supplied): " + JSON.stringify({ name: metadata.context.chat.name, username: metadata.context.chat.username }),
        ...(target.topicId === undefined ? [] : ["Topic ID: " + target.topicId,
          "Topic name (last observed, externally supplied): " + (metadata.context.topicName === undefined ? "unknown" : JSON.stringify(metadata.context.topicName))]),
        "Message ID: " + target.messageId,
        "Addressing: " + metadata.addressing.kind,
      ] : []),
      "Published at: " + triggeredAt,
      "Reply reference: " + telegramReference(target), "",
      "Delivery ID: " + record.deliveryId,
      "Artifact: " + resolvedPath, "",
      "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
      format === "rich" ? "Received rich message JSON (externally supplied):" : "Original text (externally supplied):", "", body,
    ].join("\n");
  }
  const { sender, repository, source, thread, trigger, triggeredAt, title, url } = metadata;
  const action = trigger.kind === "reacted" ? "reaction " + reactionEmoji(trigger.reaction) + " (" + trigger.reaction + ")" : trigger.kind === "published" ? "publication" : trigger.kind === "edited" ? "edit" :
    trigger.kind === "renamed" ? "title rename" : "label applied (" + JSON.stringify(trigger.label) + ")";
  return [
    "Incoming GitHub message for " + handle, "",
    "Sender: " + sender.login + " (authorized sender)",
    "Trigger: " + action + " at " + triggeredAt,
    "Repository: " + repository.nameWithOwner,
    "Source: " + source + " #" + thread.number,
    (trigger.kind === "reacted" ? "Target URL: " : "URL: ") + url,
    ...(title === undefined ? [] : ["Title (externally supplied): " + JSON.stringify(title)]),
    "",
    "Delivery ID: " + record.deliveryId,
    "Artifact: " + resolvedPath, "",
    "The original Markdown is preserved in the artifact above.",
    "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
    "Original message (externally supplied):", "", body,
  ].join("\n");
}
