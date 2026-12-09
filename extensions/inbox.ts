import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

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
export type InboxRecord = {
  messageId: string;
  deliveryId: string;
  artifactPath: string;
  fileName?: string;
  contentDigest: string;
  status: DeliveryStatus;
  source: Omit<IncomingMessage, "body">;
  receivedAt: string;
  dispatchedAt?: string;
  deliveredAt?: string;
  envelopeDigest?: string;
  feedback?: DeliveryFeedback;
  historicalReceiptLabel?: true;
};
export type BotState = {
  version: 4;
  sessionId: string;
  sessionFile?: string;
  account: GitHubIdentity;
  accountLogin?: string;
  active: boolean;
  config: BotConfig;
  activatedAt: string;
  addressingSince: string;
  priorScopes?: ScopeSnapshot[];
  checkpoints: Record<string, string>;
  reactionSince: string;
  reactionTargets: Record<string, ReactionTarget>;
  replies: Record<string, ReplyIntent>;
  messages: Record<string, InboxRecord>;
};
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

function semanticStem(message: IncomingMessage, handle: string): string {
  const pattern = handlePattern(handle, "gu");
  const slug = (candidate: string): string => {
    const clean = candidate.replace(pattern, " ").normalize("NFKD").replace(/\p{M}/gu, "");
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
  for (const line of message.body.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)) {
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
  return slug(message.title ?? "") || fallback || message.source.replace(/_/g, "-") + "-" + message.thread.number;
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
  state: BotState,
): Extract<ReplyIntent, { status: "published" }> | undefined {
  const publishedAt = Date.parse(snapshot.publishedAt);
  // revisionAt represents any verified post-publication edit, including an edit at the same timestamp.
  if (!Number.isFinite(publishedAt) || snapshot.revisionAt !== undefined) return undefined;
  const bodyDigest = digest(snapshot.body);
  return Object.values(state.replies).find((reply): reply is Extract<ReplyIntent, { status: "published" }> =>
    bindsReply(reply, snapshot, bodyDigest) && reply.accountId === snapshot.sender.id &&
    reply.handle === state.config.handle && Date.parse(reply.publishedAt) === publishedAt);
}

function reactionReply(message: Omit<IncomingMessage, "body">, bodyDigest: string, replies: BotState["replies"]) {
  const origin = message.trigger.kind === "reacted" ? message.trigger.reply : undefined;
  if (!origin || !Object.hasOwn(replies, origin.id)) return undefined;
  const reply = replies[origin.id];
  return reply.handle === origin.handle && bindsReply(reply, message, bodyDigest) &&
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

export function matchesDelivery(record: InboxRecord, body: string, state: BotState): boolean {
  const message = { ...record.source, body };
  const reply = message.trigger.kind === "reacted" && message.trigger.reply ? reactionReply(message, digest(body), state.replies) : undefined;
  return matchesAddressed(message, state.config, reply,
    record.historicalReceiptLabel === true);
}

export function matchesReception(message: IncomingMessage, state: BotState): boolean {
  const reply = message.trigger.kind === "reacted" && message.trigger.reply ?
    reactionReply(message, digest(message.body), state.replies) : undefined;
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

export function receptionWindow(previous: BotState | undefined, config: BotConfig, now = new Date()):
  Pick<BotState, "activatedAt" | "addressingSince" | "priorScopes" | "checkpoints" | "reactionSince" | "reactionTargets"> {
  const cutoff = receptionCutoff(now);
  if (!previous) return { activatedAt: cutoff, addressingSince: cutoff, checkpoints: {}, reactionSince: cutoff, reactionTargets: {} };
  const { addressingSince, reactionSince, reactionTargets } = previous;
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

function validReply(v: unknown, id: string): v is ReplyIntent {
  if (!object(v) || !nonempty(id) || v.id !== id || !canonicalId(v.accountId) || !nonempty(v.handle) ||
    !validLocator(v) || !canonicalId(v.destinationId) || !sha256(v.bodyDigest) || !timestamp(v.startedAt)) return false;
  const base = ["id", "accountId", "handle", "repository", "thread", "destinationId", "bodyDigest", "startedAt", "status"];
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

function validSource(v: unknown, id: string, current = true): v is Omit<IncomingMessage, "body"> {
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
      onlyKeys(v, "id", "contentId", "repository", "source", "thread", "sender", "triggeredAt", "trigger", "url", "title") &&
      (keys === 3 && !Object.hasOwn(v.trigger, "reply") || keys === 4 && object(v.trigger.reply) &&
        nonempty(v.trigger.reply.id) && nonempty(v.trigger.reply.handle) && onlyKeys(v.trigger.reply, "id", "handle"));
    default: return false;
  }
}

async function readRegular(path: string, expected?: BigIntStats): Promise<{ bytes: Buffer; stat: BigIntStats }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw new Error("Inbox entry is not a regular file");
    if (expected !== undefined && !sameFile(expected, stat)) throw new Error("Inbox artifact conflict");
    return { stat, bytes: await file.readFile() };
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
    await publish(temp, path);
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

  private artifactPath(messageId: string): string {
    return join(this.artifacts, digest(messageId) + ".md");
  }

  exposedPath(record: InboxRecord): string {
    const canonical = this.artifactPath(record.messageId);
    if (record.artifactPath !== canonical) throw new Error("Invalid inbox artifact path");
    if (record.fileName === undefined) return canonical;
    if (!validFileName(record.fileName)) throw new Error("Invalid inbox artifact filename");
    return join(this.files, record.fileName);
  }

  private async directoriesReady(create: boolean, paths = this.directories): Promise<boolean> {
    return directoriesReady(create, paths);
  }

  private validate(state: unknown): asserts state is BotState | V3State | V2State | LegacyState {
    if (!object(state) || (state.version !== 1 && state.version !== 2 && state.version !== 3 && state.version !== 4) ||
      (state.version !== 1 && !timestamp(state.addressingSince)) || typeof state.active !== "boolean" ||
      !identity(state.account) || !validConfig(state.config, state.version >= 3) || !timestamp(state.activatedAt) ||
      (state.accountLogin !== undefined && (state.version !== 4 || !validAccountLogin(state.accountLogin))) ||
      !validScopeHistory(state.priorScopes, state.config, state.activatedAt) ||
      !object(state.checkpoints) || !Object.values(state.checkpoints).every(timestamp) || !object(state.messages)) {
      throw new Error("Invalid inbox state");
    }
    const replies = new Map<string, ReplyIntent>();
    if (state.version >= 3) {
      if (!timestamp(state.reactionSince) || !object(state.reactionTargets) || !object(state.replies)) {
        throw new Error("Invalid inbox state");
      }
      for (const [id, target] of Object.entries(state.reactionTargets)) {
        if (!validTarget(target, id)) throw new Error("Invalid inbox reaction target");
      }
      const ownedContent = new Set<string>();
      for (const [id, reply] of Object.entries(state.replies)) {
        if (!nonempty(state.sessionFile) || !validReply(reply, id)) throw new Error("Invalid inbox reply");
        if (reply.status === "published") {
          const target = Object.hasOwn(state.reactionTargets, reply.contentId) ? state.reactionTargets[reply.contentId] : undefined;
          if (ownedContent.has(reply.contentId) || !validTarget(target, reply.contentId) || !bindsReply(reply, target, reply.bodyDigest) ||
              !matchesReplyPermalink(reply.url, reply.repository, reply.thread)) {
            throw new Error("Invalid inbox reply ownership");
          }
          ownedContent.add(reply.contentId);
        }
        replies.set(id, reply);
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
        !["pending", "dispatching", "delivered", "uncertain", "discarded"].some(s => s === record.status) ||
        !(state.version === 1 ? validLegacySource(record.source, id) : validSource(record.source, id, state.version >= 3))) {
        throw new Error("Invalid inbox record");
      }
      if (state.version >= 3) {
        if (Object.hasOwn(record, "body") || !validSource(record.source, id) ||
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
      deliveryIds.add(record.deliveryId);
      if (record.fileName !== undefined) fileNames.add(record.fileName);
    }
  }

  private async readState(): Promise<BotState | V3State | V2State | LegacyState | undefined> {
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

  // Use only on binding startup, inside the serialized session boundary: load can publish recovery or migration.
  async load(): Promise<BotState | undefined> {
    const state = await this.readState();
    if (!state) return undefined;
    if (state.version === 3 || state.version === 4) {
      if (state.version === 4 && !Object.values(state.replies).some(reply => reply.status === "publishing")) return state;
      const replies = Object.fromEntries(Object.entries(state.replies).map(([id, reply]): [string, ReplyIntent] =>
        [id, reply.status === "publishing" ? { ...reply, status: "uncertain" } : reply]));
      const messages = state.version === 4 ? state.messages : Object.fromEntries(Object.entries(state.messages).map(([id, record]) => {
        const { feedback, ...rest } = record;
        return [id, feedback ? { ...rest, feedback: migrateFeedback(feedback) } : rest];
      }));
      const next: BotState = { ...state, version: 4, replies, messages };
      this.validate(next);
      await atomicWrite(this.statePath, JSON.stringify(next), rename);
      return next;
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
    this.validate(next);
    // Migration preserves an unbound session; save() handles first transcript binding.
    await atomicWrite(this.statePath, JSON.stringify(next), rename);
    return next;
  }

  private async readForWrite(state: BotState): Promise<BotState | undefined> {
    // Validate without migrating in the middle of a save/admission using a prior snapshot.
    const stored = await this.readState();
    if (stored && (stored.version !== 4 || stored.addressingSince !== state.addressingSince || stored.reactionSince !== state.reactionSince)) {
      throw new Error("Reload inbox before writing state");
    }
    for (const record of Object.values(state.messages)) {
      if (record.historicalReceiptLabel && (!stored || !Object.hasOwn(stored.messages, record.messageId) ||
        !stored.messages[record.messageId].historicalReceiptLabel ||
        !isDeepStrictEqual(stored.messages[record.messageId].source, record.source))) {
        throw new Error("Invalid historical receipt label record");
      }
    }
    return stored;
  }

  async save(state: BotState): Promise<void> {
    this.validate(state);
    if (state.version !== 4) throw new Error("Invalid inbox state");
    // Never replace an unreadable or differently owned state, even without a prior load.
    await this.readForWrite(state);
    await this.writeState(state);
  }

  private async writeState(state: BotState): Promise<void> {
    await this.directoriesReady(true);
    await atomicWrite(this.statePath, JSON.stringify({ ...state, sessionFile: this.sessionFile }), rename);
    if (this.sessionFile !== undefined) state.sessionFile = this.sessionFile;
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
    const { body, ...source } = message;
    if (!state.active || typeof body !== "string" || Object.hasOwn(state.messages, message.id) || !nonempty(message.id) ||
      !validSource(source, message.id)) return false;
    if (state.version !== 4) throw new Error("Invalid inbox state");
    this.validate(state);
    if (!matchesReception(message, state)) return false;
    const stored = await this.readForWrite(state);
    if (stored && Object.hasOwn(stored.messages, message.id)) return false;
    if (source.trigger.kind === "reacted" && source.trigger.reply) {
      if (!stored || stored.account.id !== state.account.id || stored.config.handle !== state.config.handle) return false;
      const bodyDigest = digest(body);
      const reply = reactionReply(source, bodyDigest, stored.replies);
      if (!reply || !isDeepStrictEqual(reply, reactionReply(source, bodyDigest, state.replies))) return false;
    }
    await this.directoriesReady(true, [...this.directories, this.artifacts, this.files, this.reservations]);
    const artifactPath = this.artifactPath(message.id);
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
    const fileName = await this.allocateName(artifactPath, canonical.stat, semanticStem(message, state.config.handle), assigned);
    const record: InboxRecord = {
      messageId: message.id, deliveryId: randomUUID(), artifactPath, fileName, contentDigest,
      status: "pending", source, receivedAt: new Date().toISOString(),
    };
    const next = { ...state, messages: { ...state.messages, [message.id]: record } };
    await this.writeState(next);
    Object.assign(state, next);
    return true;
  }

  async readArtifact(record: InboxRecord): Promise<string> {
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

export function envelope(record: InboxRecord, handle: string, body: string, resolvedPath = record.artifactPath): string {
  const { sender, repository, source, thread, trigger, triggeredAt, title, url } = record.source;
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
