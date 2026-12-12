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
  fileName: string;
  contentDigest: string;
  status: DeliveryStatus;
  receivedAt: string;
  dispatchedAt?: string;
  deliveredAt?: string;
  envelopeDigest?: string;
};
export type GitHubRecord = RecordBase & {
  source: Omit<IncomingMessage, "body"> & { provider: "github" };
  feedback?: DeliveryFeedback;
};
export type GitHubBinding = {
  account: GitHubIdentity;
  accountLogin?: string;
  active: boolean;
  config: BotConfig;
  activatedAt: string;
  priorScopes?: ScopeSnapshot[];
  checkpoints: Record<string, string>;
};

export type TelegramTarget = { botId: string; chatId: string; topicId?: number; messageId: number };
export type TelegramPeer = { name?: string; username?: string };
export type TelegramChat = TelegramPeer & { type: "private" | "group" | "supergroup"; isForum?: boolean };
export type TelegramContext = { botUsername?: string; sender?: TelegramPeer; chat: TelegramChat; topicName?: string };
export type TelegramTopic = { id: number; name?: string; messageId: number; state?: "closed" | "open" | "hidden" | "visible" };
export type TelegramGroupDetails = { description?: string | null; memberCount?: number; selfStatus?: string; administratorIds?: string[] };
export type TelegramObservation = { chatId: string; senderId?: string; triggeredAt: string; context: TelegramContext; topic?: TelegramTopic };
type Observed<T> = T & { observedAt: string };
export type TelegramMetadata = {
  senders: Record<string, Observed<TelegramPeer>>;
  chats: Record<string, Observed<TelegramChat> & {
    topics?: Record<string, Omit<TelegramTopic, "id"> & { stateMessageId?: number }>;
    details?: Observed<TelegramGroupDetails>;
  }>;
};
export type TelegramEmoji = { type: "emoji"; emoji: string } | { type: "custom_emoji"; custom_emoji_id: string };
export type TelegramReactionInput = {
  updateId: number;
  chatId: string;
  messageId: number;
  senderId: string;
  triggeredAt: string;
  old: TelegramEmoji[];
  next: TelegramEmoji[];
  context: TelegramContext;
};
export type TelegramQuote = {
  text: string;
  position: number;
  isManual?: boolean;
  entities?: readonly { type: string; offset: number; length: number }[];
  richTexts?: unknown[];
};
export type TelegramReferenceContext = {
  messageId: number;
  origin: "telegram" | "received" | "published";
  author?: TelegramPeer & { id: string; bot: boolean };
  content?: { format: "text" | "rich"; digest: string };
  quote?: TelegramQuote;
};
export type TelegramReaction = Pick<TelegramReactionInput, "updateId" | "old" | "next"> & { contentAvailable: boolean };
export type TelegramAddressing = { kind: "private" | "reply" | "reaction" | "unaddressed" } | { kind: "username"; username: string };
export type TelegramSource = {
  provider: "telegram";
  id: string;
  target: TelegramTarget;
  senderId: string;
  /** Absent for human messages and historical receipts. */
  senderBot?: true;
  triggeredAt: string;
  format: "text" | "rich";
  /** Original text entities, with Telegram's validated UTF-16 offsets. Rich entities remain in the artifact. */
  entities?: readonly { type: string; offset: number; length: number }[];
  addressing: TelegramAddressing;
  conversationTopic?: string;
  context?: TelegramContext;
  reference?: TelegramReferenceContext;
  reaction?: TelegramReaction;
};
export type TelegramIncoming = TelegramSource & { body: string; referenceBody?: string };
export const telegramFeedbackAttempts = 3;
export const telegramFeedbackWindow = 10 * 60_000;
export type TelegramFeedback = { status: "queued" | "applied" } | {
  status: "attempted";
  attempts?: number;
  firstAttemptAt?: string;
  retryAt?: string;
  rateLimited?: true;
};
export function telegramFeedbackRetryAt(feedback: TelegramFeedback | undefined, now = Date.now()): number | undefined {
  if (feedback?.status !== "attempted" || !feedback.attempts || feedback.attempts >= telegramFeedbackAttempts ||
      !feedback.firstAttemptAt || !feedback.retryAt) return;
  const expires = Date.parse(feedback.firstAttemptAt) + telegramFeedbackWindow;
  const retry = Date.parse(feedback.retryAt);
  if (now < expires && retry < expires) return retry;
}
export type TelegramRecord = RecordBase & {
  source: TelegramSource;
  feedback?: TelegramFeedback;
};
export type ProviderRecord = GitHubRecord | TelegramRecord;
export type TelegramReply = {
  provider: "telegram";
  id: string;
  target: TelegramTarget;
  bodyDigest: string;
  bodyStored?: true;
  startedAt: string;
} & (
  | { status: "publishing" | "failed" | "uncertain" }
  | { status: "published"; result: TelegramTarget; publishedAt: string }
);
export type GitHubReply = ReplyIntent & { provider: "github" };
export type ProviderReply = GitHubReply | TelegramReply;
export type TelegramConversationReception = { allSince?: string; topics: Record<string, string> };
export type TelegramConversationConsent = { allowed: boolean; decidedAt: string; messageId?: number; setup?: "membership" | "pairing" };
type TelegramMembershipDecision = { at: string; updateId?: number };
export type TelegramMembershipEvent = {
  botId: string; chatId: string; actorId?: string; triggeredAt: string; updateId: number;
  present: boolean; context: TelegramContext;
};
export type TelegramReceptionSelection = { kind: "addressed" } | { kind: "all" } | { kind: "topics"; topics: string[] };
export type TelegramConfig = {
  botId: string;
  assignmentId: string;
  writesEnabled: boolean;
  /** Stable IDs mapped to the cutoff at which they were continuously authorized. */
  senders: Record<string, string>;
  chats: Record<string, string>;
  metadata?: TelegramMetadata;
  conversationReception?: Record<string, TelegramConversationReception>;
  conversationConsent?: Record<string, Record<string, TelegramConversationConsent>>;
  /** Absent on legacy bindings until an informed operator enables peer context. */
  peerReception?: { since: string; externalSince?: string; chats?: Record<string, string | false> };
  /** Disclosure accepted during verified self-pairing, not a grant for any other chat. */
  groupEnrollment?: Record<string, string>;
  /** Per-chat lifecycle evidence, including locally removed chats. */
  membershipEvents?: Record<string, TelegramMembershipDecision>;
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

export const isGitHubRecord = (record: ProviderRecord): record is GitHubRecord => record.source.provider === "github";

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

function matchesAddressed(message: IncomingMessage, scope: ReceptionScope, reply?: ReplyIntent): boolean {
  if (!matchesScope(message, scope) || !matchesSender(message.sender, scope)) return false;
  const { trigger } = message;
  if (trigger.kind === "labeled") return trigger.label === scope.handle && !isReceiptLabel(trigger.label);
  if (trigger.kind === "reacted" && trigger.reply) return reply?.handle === scope.handle;
  return addressesTarget(message, scope.handle);
}

export function matches(message: IncomingMessage, config: ReceptionScope): boolean {
  return matchesAddressed(message, config);
}

export function matchesDelivery(record: GitHubRecord, body: string, config: BotConfig, replies: ProviderState["replies"]): boolean {
  const message = { ...record.source, body };
  const reply = message.trigger.kind === "reacted" && message.trigger.reply ? reactionReply(message, digest(body), replies) : undefined;
  return matchesAddressed(message, config, reply);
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
  return Date.parse(message.triggeredAt) >= Date.parse(cutoff);
}

type ReceptionWindow = Pick<GitHubBinding, "activatedAt" | "priorScopes" | "checkpoints"> &
  Pick<ProviderState, "reactionTargets">;

export function receptionWindow(previous: GitHubBinding | undefined, reactionTargets: ProviderState["reactionTargets"], config: BotConfig, now = new Date()): ReceptionWindow {
  const cutoff = receptionCutoff(now);
  if (!previous) return { activatedAt: cutoff, checkpoints: {}, reactionTargets: {} };
  const activatedAt = new Date(Math.max(Date.parse(cutoff), Date.parse(previous.activatedAt))).toISOString();
  const clearedTargets = () => Object.fromEntries(Object.entries(reactionTargets).map(([id, target]) => [id, { ...target, checkpointAt: undefined }]));
  if (previous.config.handle !== config.handle) return { activatedAt, checkpoints: {}, reactionTargets: clearedTargets() };
  const { handle, repositories, authors, sources, threads } = previous.config;
  const scope = { handle, repositories, authors, sources, threads };
  const keys = (value: ReceptionScope) => JSON.stringify([
    [...new Set(value.repositories.map(r => r.id))].sort(),
    [...new Set(value.authors.map(a => a.id))].sort(),
    [...new Set(value.sources)].sort(),
    value.threads && [...new Set(value.threads.map(t => JSON.stringify([t.repositoryId, t.kind, t.number])))].sort(),
  ]);
  if (keys(scope) === keys(config)) {
    return { activatedAt: previous.activatedAt, reactionTargets, priorScopes: previous.priorScopes, checkpoints: previous.checkpoints };
  }
  return {
    activatedAt,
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
function validTelegramFeedback(value: unknown): boolean {
  if (!object(value)) return false;
  if (value.status === "queued" || value.status === "applied") return onlyKeys(value, "status");
  if (value.status !== "attempted") return false;
  if (onlyKeys(value, "status")) return true; // Legacy attempts have no safe recovery deadline.
  return onlyKeys(value, "status", "attempts", "firstAttemptAt", "retryAt", "rateLimited") &&
    typeof value.attempts === "number" && Number.isInteger(value.attempts) &&
    value.attempts >= 1 && value.attempts <= telegramFeedbackAttempts &&
    timestamp(value.firstAttemptAt) &&
    (value.retryAt === undefined || (timestamp(value.retryAt) &&
      Date.parse(value.retryAt as string) >= Date.parse(value.firstAttemptAt as string))) &&
    (value.rateLimited === undefined || (value.rateLimited === true && value.retryAt !== undefined));
}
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

function validConfig(v: unknown): boolean {
  if (!object(v) || !positiveInteger(v.pollIntervalSeconds) || !validScope(v) || isReceiptLabel(v.handle as string)) return false;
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

function validReply(v: unknown, id: string): v is GitHubReply {
  if (!object(v) || v.provider !== "github" || !nonempty(id) || v.id !== id || !canonicalId(v.accountId) || !nonempty(v.handle) ||
    !validLocator(v) || !canonicalId(v.destinationId) || !sha256(v.bodyDigest) || !timestamp(v.startedAt)) return false;
  const base = ["id", "accountId", "handle", "repository", "thread", "destinationId", "bodyDigest", "startedAt", "status", "provider"];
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

function validFeedback(v: unknown, record: Record<string, unknown>, source: Omit<IncomingMessage, "body">): boolean {
  if (!object(v) || record.status !== "delivered" || !timestamp(record.deliveredAt) ||
    !timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest) || !nonempty(v.handle)) return false;
  if (!validFeedbackAction(v.eyes) || !onlyKeys(v, "handle", "eyes", "label")) return false;
  if (v.label === undefined) return true;
  if (source.thread.kind === "discussion" || !object(v.label) || typeof v.label.name !== "string" ||
    !v.label.name.startsWith(RECEIPT_PREFIX)) return false;
  if (!validFeedbackAction(v.label, "name")) return false;
  try { return receiptLabelName(v.label.name.slice(RECEIPT_PREFIX.length)) === v.label.name; }
  catch { return false; }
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

function validSource(v: unknown, id: string): v is Omit<IncomingMessage, "body"> {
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
    case "reacted": return canonicalId(v.contentId) && canonicalId(v.trigger.reactionId) &&
      id === "reaction:" + v.trigger.reactionId && validReactionContent(v.trigger.reaction) &&
      onlyKeys(v, "id", "contentId", "repository", "source", "thread", "sender", "triggeredAt", "trigger", "url", "title", "provider") &&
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

export function telegramReactionEventId(botId: string, updateId: number, triggeredAt: string): string {
  return "telegram-reaction:" + botId + ":" + updateId + ":" + triggeredAt;
}

export function addedTelegramReactions(old: readonly TelegramEmoji[], next: readonly TelegramEmoji[]): TelegramEmoji[] {
  return next.filter(reaction => !old.some(prior => isDeepStrictEqual(prior, reaction)));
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
      onlyKeys(entry, "name", "username", "type", "isForum", "observedAt", "topics", "details") && validChatFields(entry, id) &&
      (entry.details === undefined || (id.startsWith("-") && object(entry.details) &&
        onlyKeys(entry.details, "description", "memberCount", "selfStatus", "administratorIds", "observedAt") &&
        timestamp(entry.details.observedAt) && (entry.details.description === undefined || entry.details.description === null || telegramName(entry.details.description)) &&
        (entry.details.memberCount === undefined || Number.isSafeInteger(entry.details.memberCount) && Number(entry.details.memberCount) >= 0) &&
        (entry.details.selfStatus === undefined || ["creator", "administrator", "member", "restricted", "left", "kicked"].includes(String(entry.details.selfStatus))) &&
        (entry.details.administratorIds === undefined || Array.isArray(entry.details.administratorIds) && entry.details.administratorIds.length <= 64 && entry.details.administratorIds.every(telegramId)))) &&
      timestamp(entry.observedAt) && (entry.topics === undefined || (object(entry.topics) &&
        Object.entries(entry.topics).every(([topicId, topic]) => telegramId(topicId) && object(topic) &&
          onlyKeys(topic, "name", "messageId", "state", "stateMessageId") && (topic.name === undefined || telegramName(topic.name)) && positiveInteger(topic.messageId) &&
          (topic.state === undefined ? topic.stateMessageId === undefined : ["closed", "open", "hidden", "visible"].includes(String(topic.state)) && positiveInteger(topic.stateMessageId))))));
}
function validReception(v: unknown): v is TelegramConversationReception {
  if (!object(v) || !onlyKeys(v, "topics", "allSince") || !object(v.topics)) return false;
  const { allSince, topics } = v;
  return (allSince === undefined ? Object.keys(topics).length > 0 : timestamp(allSince)) &&
    Object.entries(topics).every(([id, at]) => telegramId(id) && timestamp(at) &&
      (allSince === undefined || Date.parse(at as string) < Date.parse(allSince as string)));
}

function validConversationGroups(groups: unknown, chats: object, valid: (entry: unknown) => boolean): boolean {
  return groups === undefined || (object(groups) && Object.keys(groups).length > 0 &&
    Object.entries(groups).every(([id, entry]) => id.startsWith("-") && Object.hasOwn(chats, id) && valid(entry)));
}

function validTelegramConfig(v: unknown, active: boolean, activatedAt: unknown): boolean {
  if (!object(v) || !onlyKeys(v, "botId", "assignmentId", "writesEnabled", "senders", "chats", "metadata", "conversationReception", "conversationConsent", "groupEnrollment", "membershipEvents", "peerReception") ||
    typeof v.writesEnabled !== "boolean" || !object(v.senders) || !object(v.chats)) return false;
  return telegramId(v.botId) && typeof v.assignmentId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v.assignmentId) &&
    (activatedAt === undefined ? !active : timestamp(activatedAt)) &&
    Object.entries(v.senders).every(([id, cutoff]) => telegramId(id) && id !== v.botId && timestamp(cutoff)) &&
    Object.entries(v.chats).every(([id, cutoff]) => telegramChatId(id) && timestamp(cutoff)) &&
    validConversationGroups(v.conversationReception, v.chats, validReception) &&
    validConversationGroups(v.conversationConsent, v.chats, group => object(group) && Object.keys(group).length > 0 &&
      Object.entries(group).every(([id, decision]) => Object.hasOwn(v.senders as object, id) && object(decision) &&
        onlyKeys(decision, "allowed", "decidedAt", "messageId", "setup") && typeof decision.allowed === "boolean" &&
        timestamp(decision.decidedAt) && (decision.messageId === undefined ?
          (decision.allowed ? decision.setup === "membership" || decision.setup === "pairing" : decision.setup === undefined) :
          positiveInteger(decision.messageId) && decision.setup === undefined))) &&
    (v.peerReception === undefined || (object(v.peerReception) && onlyKeys(v.peerReception, "since", "externalSince", "chats") &&
      timestamp(v.peerReception.since) && (v.peerReception.externalSince === undefined || timestamp(v.peerReception.externalSince) &&
        Date.parse(v.peerReception.externalSince as string) >= Date.parse(v.peerReception.since as string)) && validConversationGroups(v.peerReception.chats, v.chats, value =>
        value === false || timestamp(value)))) &&
    (v.groupEnrollment === undefined || (object(v.groupEnrollment) && Object.keys(v.groupEnrollment).length > 0 &&
      Object.entries(v.groupEnrollment).every(([id, at]) => Object.hasOwn(v.senders as object, id) && timestamp(at)))) &&
    (v.membershipEvents === undefined || (object(v.membershipEvents) && Object.keys(v.membershipEvents).length > 0 &&
      Object.entries(v.membershipEvents).every(([id, event]) => telegramChatId(id) && id.startsWith("-") &&
        object(event) && onlyKeys(event, "at", "updateId") && timestamp(event.at) &&
        (event.updateId === undefined || positiveInteger(event.updateId))))) &&
    (v.metadata === undefined || validTelegramMetadata(v.metadata, v.senders, v.chats));
}

function validTelegramEmoji(v: unknown): v is TelegramEmoji {
  return object(v) && (v.type === "emoji" ? onlyKeys(v, "type", "emoji") && nonempty(v.emoji) &&
    v.emoji.length <= 128 && !/[\p{Cs}\p{Cc}]/u.test(v.emoji) : v.type === "custom_emoji" &&
    onlyKeys(v, "type", "custom_emoji_id") && nonempty(v.custom_emoji_id) && /^[0-9]+$/.test(v.custom_emoji_id) &&
    v.custom_emoji_id.length <= 64);
}
function validTelegramQuote(v: unknown): boolean {
  return object(v) && onlyKeys(v, "text", "position", "isManual", "entities", "richTexts") &&
    typeof v.text === "string" && !/\p{Cs}/u.test(v.text) &&
    typeof v.position === "number" && Number.isSafeInteger(v.position) && v.position >= 0 &&
    (v.isManual === undefined || typeof v.isManual === "boolean") &&
    (v.entities === undefined || Array.isArray(v.entities) && v.entities.every(e => object(e) &&
      nonempty(e.type) && typeof e.offset === "number" && Number.isSafeInteger(e.offset) && e.offset >= 0 &&
      typeof e.length === "number" && positiveInteger(e.length) && e.offset + e.length <= (v.text as string).length)) &&
    (v.richTexts === undefined || Array.isArray(v.richTexts));
}
function validTelegramReferenceContext(v: unknown): v is TelegramReferenceContext {
  return object(v) && onlyKeys(v, "messageId", "origin", "author", "content", "quote") && positiveInteger(v.messageId) &&
    (v.origin === "telegram" || v.origin === "received" || v.origin === "published") &&
    (v.author === undefined || object(v.author) && onlyKeys(v.author, "id", "bot", "name", "username") &&
      telegramId(v.author.id) && typeof v.author.bot === "boolean" && validPeerFields(v.author)) &&
    (v.content === undefined || object(v.content) && onlyKeys(v.content, "format", "digest") &&
      (v.content.format === "text" || v.content.format === "rich") && sha256(v.content.digest)) &&
    (v.quote === undefined || validTelegramQuote(v.quote));
}
function validTelegramReaction(v: unknown): v is TelegramReaction {
  return object(v) && onlyKeys(v, "updateId", "old", "next", "contentAvailable") && positiveInteger(v.updateId) &&
    typeof v.contentAvailable === "boolean" && Array.isArray(v.old) && v.old.every(validTelegramEmoji) &&
    Array.isArray(v.next) && v.next.every(validTelegramEmoji) && addedTelegramReactions(v.old, v.next).length > 0;
}
function validTelegramSource(v: unknown, id: string): v is TelegramSource {
  if (!object(v) || !onlyKeys(v, "provider", "id", "target", "senderId", "senderBot", "triggeredAt", "format", "addressing", "entities", "context", "reference", "reaction", "conversationTopic") ||
    v.provider !== "telegram" || !validTelegramTarget(v.target) || v.id !== id ||
    !telegramId(v.senderId) || v.senderId === v.target.botId || !timestamp(v.triggeredAt) ||
    (v.format !== "text" && v.format !== "rich") || !object(v.addressing)) return false;
  if (v.senderBot !== undefined && (v.senderBot !== true || !v.target.chatId.startsWith("-") ||
    v.addressing.kind === "private" || v.addressing.kind === "reaction")) return false;
  if (v.context !== undefined && !validTelegramContext(v.context, v.target)) return false;
  if (v.entities !== undefined && (v.format !== "text" || !Array.isArray(v.entities) || !v.entities.every(entity =>
    object(entity) && nonempty(entity.type) && typeof entity.offset === "number" && Number.isSafeInteger(entity.offset) &&
    entity.offset >= 0 && positiveInteger(entity.length)))) return false;
  if (v.reference !== undefined && !validTelegramReferenceContext(v.reference)) return false;
  if (v.conversationTopic !== undefined && (!v.target.chatId.startsWith("-") || v.addressing.kind === "reaction" || v.addressing.kind === "private" || !telegramId(v.conversationTopic) ||
    (v.conversationTopic !== "1" && Number(v.conversationTopic) !== v.target.topicId))) return false;
  if (v.addressing.kind === "reaction") return onlyKeys(v.addressing, "kind") && validTelegramReaction(v.reaction) &&
    id === telegramReactionEventId(v.target.botId, v.reaction.updateId, v.triggeredAt as string) &&
    validTelegramReferenceContext(v.reference) && v.reference.messageId === v.target.messageId &&
    v.reference.origin !== "telegram" && v.reference.content === undefined && v.reference.quote === undefined && v.entities === undefined &&
    (!v.target.chatId.startsWith("-") ? v.target.chatId === v.senderId : true);
  if (v.reaction !== undefined || telegramEventId(v.target) !== id ||
    (v.reference !== undefined && (!validTelegramReferenceContext(v.reference) ||
      v.reference.origin !== "telegram" || v.reference.messageId >= v.target.messageId))) return false;
  if (v.addressing.kind === "unaddressed") return onlyKeys(v.addressing, "kind") && v.target.chatId.startsWith("-");
  if (v.addressing.kind === "private") return onlyKeys(v.addressing, "kind") && v.target.chatId === v.senderId;
  return v.addressing.kind === "reply" ? onlyKeys(v.addressing, "kind") : v.addressing.kind === "username" &&
    onlyKeys(v.addressing, "kind", "username") && telegramUsername(v.addressing.username);
}

// A reply to a threadless General root may start a generic thread at that exact message.
export function matchesTelegramReplyThread(target: TelegramTarget, threadId: number | undefined, general: boolean): boolean {
  return threadId === target.topicId || (general && target.topicId === undefined && threadId === target.messageId);
}

// Registered publications inherit the original message's verified forum evidence, not current chat metadata.
export function telegramGeneral(target: TelegramTarget,
  lookup: (target: TelegramTarget) => { source?: TelegramSource; target?: TelegramTarget } | undefined): boolean {
  const seen = new Set<number>();
  while (!seen.has(target.messageId)) {
    seen.add(target.messageId);
    const known = lookup(target);
    if (known?.source) {
      const { conversationTopic, context } = known.source;
      return conversationTopic === "1" || (target.topicId === undefined && context?.chat.type === "supergroup" && context.chat.isForum === true);
    }
    if (!known?.target) return false;
    target = known.target;
  }
  return false;
}

function validTelegramReply(v: unknown, id: string): v is TelegramReply {
  if (!object(v) || v.provider !== "telegram" || !id || v.id !== id || !validTelegramTarget(v.target) ||
    !sha256(v.bodyDigest) || !timestamp(v.startedAt) || (v.bodyStored !== undefined && v.bodyStored !== true)) return false;
  const base = ["provider", "id", "target", "bodyDigest", "bodyStored", "startedAt", "status"];
  if (v.status === "published") return onlyKeys(v, ...base, "result", "publishedAt") && timestamp(v.publishedAt) &&
    validTelegramTarget(v.result) && v.result.botId === v.target.botId && v.result.chatId === v.target.chatId &&
    v.result.messageId !== v.target.messageId;
  return onlyKeys(v, ...base) && (v.status === "publishing" || v.status === "failed" || v.status === "uncertain");
}

export function conversationSince(policy: TelegramConversationReception | undefined, topic?: string): string | undefined {
  if (!policy) return;
  return telegramId(topic) && Object.hasOwn(policy.topics, topic) ? policy.topics[topic] : policy.allSince;
}

export function updateConversationReception(previous: TelegramConversationReception | undefined,
  selection: TelegramReceptionSelection, at: string): TelegramConversationReception | undefined {
  if (!timestamp(at) || (previous !== undefined && !validReception(previous))) throw new Error("Invalid Telegram reception window");
  if (selection.kind === "addressed") return;
  const cutoff = new Date(at).toISOString();
  if (selection.kind === "all") {
    if (previous?.allSince !== undefined) return previous;
    // Two changes in the same second need no duplicate exception.
    const topics = { ...previous?.topics };
    for (const [id, since] of Object.entries(topics)) {
      if (Date.parse(since) > Date.parse(cutoff)) throw new Error("Telegram reception time moved backwards");
      if (Date.parse(since) === Date.parse(cutoff)) delete topics[id];
    }
    return { allSince: cutoff, topics };
  }
  if (selection.kind !== "topics" || !selection.topics.every(telegramId)) throw new Error("Invalid Telegram topic selection");
  if (selection.topics.length) return { topics: Object.fromEntries(selection.topics.map(id => [id, conversationSince(previous, id) ?? cutoff])) };
}

function withConversationConsent(config: TelegramConfig, chatId: string, senderId: string,
  decision: TelegramConversationConsent): TelegramConfig {
  const groups = config.conversationConsent;
  return { ...config, conversationConsent: { ...groups, [chatId]: { ...groups?.[chatId], [senderId]: decision } } };
}

/** A verified, informed human can consent for their own messages in explicitly selected groups. */
export function setupTelegramConversation(config: TelegramConfig, senderId: string, groups: readonly string[], at: string): TelegramConfig {
  if (!Object.hasOwn(config.senders, senderId) || !timestamp(at)) throw new Error("Invalid Telegram conversational setup");
  let next: TelegramConfig = { ...config, groupEnrollment: { ...config.groupEnrollment, [senderId]: at },
    peerReception: config.peerReception ?? { since: at, externalSince: at } };
  for (const id of groups) {
    if (!id.startsWith("-") || !Object.hasOwn(next.chats, id)) throw new Error("Invalid Telegram conversational setup group");
    if (!next.conversationReception?.[id]) next = { ...next,
      conversationReception: { ...next.conversationReception, [id]: { allSince: at, topics: {} } } };
    if (!next.conversationConsent?.[id]?.[senderId]?.allowed) {
      const prior = next.conversationConsent?.[id]?.[senderId];
      const decidedAt = new Date(Math.max(Date.parse(at), prior ? Date.parse(prior.decidedAt) : 0)).toISOString();
      next = withConversationConsent(next, id, senderId, { allowed: true, decidedAt, setup: "pairing" });
    }
  }
  return next;
}

/** Record local revocation as a timestamp fence; native decisions retain their update order. */
export function disconnectTelegramChat(config: TelegramConfig, chatId: string, at: string, updateId?: number): TelegramConfig {
  const chats = { ...config.chats };
  const policies = { ...config.conversationReception };
  const decisions = { ...config.conversationConsent };
  const prior = config.membershipEvents?.[chatId];
  const fence = new Date(Math.max(Date.parse(at), prior ? Date.parse(prior.at) : 0,
    chats[chatId] ? Date.parse(chats[chatId]) : 0)).toISOString();
  delete chats[chatId];
  delete policies[chatId];
  delete decisions[chatId];
  const peerChats = { ...config.peerReception?.chats };
  delete peerChats[chatId];
  const next = { ...config, chats, conversationReception: Object.keys(policies).length ? policies : undefined,
    conversationConsent: Object.keys(decisions).length ? decisions : undefined,
    peerReception: config.peerReception && { ...config.peerReception, chats: Object.keys(peerChats).length ? peerChats : undefined },
    membershipEvents: chatId.startsWith("-") ? { ...config.membershipEvents, [chatId]: { at: fence, updateId } } : config.membershipEvents };
  next.metadata = pruneTelegramMetadata(next);
  return next;
}

/** Native bot membership changes authorize only a known human's deliberate addition. */
export function applyTelegramMembership(state: TelegramBinding, event: TelegramMembershipEvent): TelegramConfig {
  const { config } = state;
  const { botId, chatId, actorId, triggeredAt, updateId, present, context } = event;
  if (!state.active || state.activatedAt === undefined || botId !== config.botId || !telegramChatId(chatId) ||
      !chatId.startsWith("-") || !timestamp(triggeredAt) || !positiveInteger(updateId) ||
      Date.parse(triggeredAt) < Date.parse(state.activatedAt)) return config;
  const prior = config.membershipEvents?.[chatId];
  const current = config.chats[chatId];
  const time = Date.parse(triggeredAt);
  if (current && time < Date.parse(current)) return config;
  if (prior) {
    const delta = time - Date.parse(prior.at);
    if (delta < 0 || (delta === 0 && (prior.updateId === undefined || updateId <= prior.updateId))) return config;
  }
  if (!present) return current || prior ? disconnectTelegramChat(config, chatId, triggeredAt, updateId) : config;
  // A fresh absent-to-present event proves a new membership, even if its removal was missed.
  // Never preserve the previous authorization or other humans' grants across that boundary.
  const disconnected = current ? disconnectTelegramChat(config, chatId, triggeredAt, updateId) : config;
  if (!actorId || !Object.hasOwn(config.senders, actorId) || time < Date.parse(config.senders[actorId])) return disconnected;
  const previous = config.conversationReception?.[chatId];
  const policy = !current || previous?.allSince ? { allSince: triggeredAt, topics: {} } : previous ?
    { topics: Object.fromEntries(Object.keys(previous.topics).map(id => [id, triggeredAt])) } : undefined;
  const peerReception = disconnected.peerReception;
  let next: TelegramConfig = observeTelegram({ ...disconnected, chats: { ...disconnected.chats, [chatId]: triggeredAt },
    peerReception: current && config.peerReception?.chats?.[chatId] === false && peerReception ?
      { ...peerReception, chats: { ...peerReception.chats, [chatId]: false } } : peerReception,
    conversationReception: policy ? { ...disconnected.conversationReception, [chatId]: policy } : disconnected.conversationReception,
    membershipEvents: { ...disconnected.membershipEvents, [chatId]: { at: triggeredAt, updateId } } },
  { chatId, senderId: actorId, triggeredAt, context });
  const informed = config.groupEnrollment?.[actorId];
  if (informed && time >= Date.parse(informed)) {
    // Membership events have no chat message ID. Same-second messages cannot prove they follow the grant.
    next = withConversationConsent(next, chatId, actorId, { allowed: true, decidedAt: triggeredAt, setup: "membership" });
  }
  return next;
}

export function revokeConversationConsent(config: TelegramConfig, chatId: string, senderId: string, at: string): TelegramConfig {
  const prior = config.conversationConsent?.[chatId]?.[senderId];
  if (!prior?.allowed) return config;
  if (!timestamp(at)) throw new Error("Invalid Telegram withdrawal time");
  const decidedAt = new Date(Math.max(Date.parse(at), Date.parse(prior.decidedAt))).toISOString();
  return withConversationConsent(config, chatId, senderId, { allowed: false, decidedAt });
}

type TelegramAddressed = Pick<TelegramSource, "senderId" | "senderBot" | "target" | "addressing" | "triggeredAt" | "conversationTopic">;
type PeerAuthorization = (senderId: string) => boolean;

export function telegramPeerSince(config: TelegramConfig, chatId: string): string | undefined {
  const policy = config.peerReception;
  if (!chatId.startsWith("-") || !policy || !Object.hasOwn(config.chats, chatId)) return;
  const override = policy.chats?.[chatId];
  return override === false ? undefined : override ?? policy.since;
}

export function matchesTelegramBinding({ senderId, senderBot, target, triggeredAt }: Pick<TelegramAddressed, "senderId" | "senderBot" | "target" | "triggeredAt">,
  state: TelegramBinding, peer?: PeerAuthorization): boolean {
  return state.active && state.activatedAt !== undefined && target.botId === state.config.botId &&
    Object.hasOwn(state.config.chats, target.chatId) && (senderBot ?
      senderId !== target.botId && telegramPeerSince(state.config, target.chatId) !== undefined &&
      ((state.config.peerReception?.externalSince !== undefined && Date.parse(triggeredAt) >= Date.parse(state.config.peerReception.externalSince)) || peer?.(senderId) === true) :
      Object.hasOwn(state.config.senders, senderId));
}
function matchesTelegramScope(source: TelegramAddressed, state: TelegramBinding, usernames: readonly string[],
  phase: "admission" | "delivery", peer?: PeerAuthorization): boolean {
  if (!matchesTelegramBinding(source, state, peer)) return false;
  const { addressing, target: { chatId } } = source;
  if (source.senderBot && (addressing.kind === "private" || addressing.kind === "reaction")) return false;
  if (source.senderBot || addressing.kind === "unaddressed") {
    const since = conversationSince(state.config.conversationReception?.[chatId], source.conversationTopic);
    const grant = state.config.conversationConsent?.[chatId]?.[source.senderId];
    if (since === undefined || (!source.senderBot && !grant?.allowed)) return false;
    return phase === "delivery" || (Date.parse(source.triggeredAt) >= Date.parse(since) &&
      (source.senderBot || !!grant && afterDecision(source.triggeredAt, source.target.messageId, grant)));
  }
  return addressing.kind !== "username" || usernames.some(username => username.toLowerCase() === addressing.username.toLowerCase());
}

export function matchesTelegramDelivery(record: TelegramRecord, state: TelegramBinding, usernames: readonly string[], peer?: PeerAuthorization): boolean {
  return matchesTelegramScope(record.source, state, usernames, "delivery", peer);
}
function withinTelegramWindow(source: Pick<TelegramAddressed, "target" | "senderId" | "senderBot" | "triggeredAt">, state: TelegramBinding): boolean {
  const senderSince = source.senderBot ? telegramPeerSince(state.config, source.target.chatId) : state.config.senders[source.senderId];
  return state.activatedAt !== undefined && senderSince !== undefined &&
    Date.parse(source.triggeredAt) >= Math.max(Date.parse(state.activatedAt), Date.parse(senderSince),
      Date.parse(state.config.chats[source.target.chatId]));
}

// Telegram timestamps resolve to seconds. Only native decisions can be ordered within one second.
function afterDecision(at: string, messageId: number, decision: TelegramConversationConsent): boolean {
  const delta = Date.parse(at) - Date.parse(decision.decidedAt);
  return delta > 0 || (delta === 0 && decision.messageId !== undefined && messageId > decision.messageId);
}

export function matchesTelegramReception(source: TelegramAddressed, state: TelegramBinding, usernames: readonly string[], peer?: PeerAuthorization): boolean {
  return telegramReceptionExclusion(source, state, usernames, peer) === undefined;
}

export function telegramReceptionExclusion(source: TelegramAddressed, state: TelegramBinding, usernames: readonly string[], peer?: PeerAuthorization): string | undefined {
  if (!matchesTelegramScope(source, state, usernames, "admission", peer)) return matchesTelegramBinding(source, state, peer)
    ? "outside conversation scope or grant" : "sender or binding not authorized";
  if (!withinTelegramWindow(source, state)) return "before reception cutoff";
}

/** Transfer current scope only; native message IDs and accepted history never move. */
export function migrateTelegramChat(state: TelegramBinding, migration: {
  fromChatId: string; toChatId: string; triggeredAt: string; context?: TelegramContext;
}): TelegramConfig {
  const { config } = state;
  const { fromChatId, toChatId, triggeredAt, context } = migration;
  if (!state.active || state.activatedAt === undefined || !telegramChatId(fromChatId) || !telegramChatId(toChatId) ||
      !fromChatId.startsWith("-") || !toChatId.startsWith("-") || fromChatId === toChatId ||
      !timestamp(triggeredAt) || !Object.hasOwn(config.chats, fromChatId) ||
      Date.parse(triggeredAt) < Math.max(Date.parse(state.activatedAt), Date.parse(config.chats[fromChatId]))) return config;
  const chats = { ...config.chats };
  const policies = { ...config.conversationReception };
  const decisions = { ...config.conversationConsent };
  const successorEvent = config.membershipEvents?.[toChatId];
  if (!Object.hasOwn(chats, toChatId) && (!successorEvent || Date.parse(triggeredAt) > Date.parse(successorEvent.at))) {
    chats[toChatId] = triggeredAt;
    // Basic groups cannot have forum topics. Never transfer topic-local IDs.
    const allSince = policies[fromChatId]?.allSince;
    if (allSince !== undefined) policies[toChatId] = { allSince, topics: {} };
    // Consent and same-second message ordering are chat-local. Renew grants,
    // preserving withdrawal barriers without comparing IDs across chats.
    const prior = decisions[fromChatId];
    if (prior) decisions[toChatId] = Object.fromEntries(Object.entries(prior).map(([id, decision]) =>
      [id, { allowed: false, decidedAt: new Date(Math.max(Date.parse(triggeredAt), Date.parse(decision.decidedAt))).toISOString() }]));
  }
  delete chats[fromChatId];
  delete policies[fromChatId];
  delete decisions[fromChatId];
  const disconnected = disconnectTelegramChat(config, fromChatId, triggeredAt);
  const peerReception = disconnected.peerReception;
  const transferMute = !Object.hasOwn(config.chats, toChatId) && Object.hasOwn(chats, toChatId) &&
    config.peerReception?.chats?.[fromChatId] === false;
  const next = { ...disconnected, chats,
    peerReception: transferMute && peerReception ? { ...peerReception, chats: { ...peerReception.chats, [toChatId]: false as const } } : peerReception,
    conversationReception: Object.keys(policies).length ? policies : undefined,
    conversationConsent: Object.keys(decisions).length ? decisions : undefined };
  next.metadata = pruneTelegramMetadata(next);
  return context ? observeTelegram(next, { chatId: toChatId, triggeredAt, context }) : next;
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
      ? { ...context.chat, observedAt: triggeredAt, topics: prior?.topics, details: prior?.details } : { ...prior };
    const known = topic && chat.topics?.[topic.id];
    if (topic) {
      const current: NonNullable<typeof known> = known ?? { name: topic.name, messageId: topic.messageId };
      const named = topic.name !== undefined && (current.name === undefined || current.messageId < topic.messageId)
        ? { ...current, name: topic.name, messageId: topic.messageId } : current;
      const next = topic.state !== undefined && (current.stateMessageId === undefined || current.stateMessageId < topic.messageId)
        ? { ...named, state: topic.state, stateMessageId: topic.messageId } : named;
      if (!known || next !== known) chat.topics = { ...chat.topics, [topic.id]: next };
    }
    metadata.chats[chatId] = chat;
  }
  return { ...config, metadata };
}

// Derive a bounded participant view from admitted publications, not credentials or a second roster.
export function telegramConversationSnapshot(state: TelegramState, chatId: string, usernames: readonly string[], peer?: PeerAuthorization) {
  const { config } = state.telegram;
  if (!state.telegram.active || !chatId.startsWith("-") || !Object.hasOwn(config.chats, chatId)) return;
  const chat = config.metadata?.chats[chatId];
  const participants = new Map<string, TelegramPeer & { id: string; type: "human" | "bot" }>();
  const policy = config.conversationReception?.[chatId];
  let receiver: string | undefined;
  for (const record of Object.values(state.messages).reverse()) {
    if (isGitHubRecord(record) || record.status === "discarded" || record.source.reaction) continue;
    const source = record.source;
    if (source.target.chatId !== chatId || source.target.botId !== config.botId ||
        Date.parse(source.triggeredAt) < Date.parse(config.chats[chatId]) ||
        !matchesTelegramDelivery(record, state.telegram, usernames, peer)) continue;
    receiver ??= source.context?.botUsername;
    // Selected-topic coverage is independent of addressing; unknown historical topic evidence is not inferred.
    if (policy && !policy.allSince && !conversationSince(policy, source.conversationTopic)) continue;
    if (!participants.has(source.senderId)) participants.set(source.senderId, {
      id: source.senderId, type: source.senderBot ? "bot" : "human", ...source.context?.sender,
    });
    if (participants.size >= 64) break;
  }
  const knownTopics = Object.entries(chat?.topics ?? {}).slice(-64).map(([id, topic]) => ({
    id, name: topic.name, state: topic.state,
  }));
  const details = chat?.details;
  return { chatId, name: chat?.name, type: chat?.isForum ? "forum" : chat?.type,
    receiver: { id: config.botId, username: receiver, membership: details?.selfStatus },
    description: details?.description, memberCount: details?.memberCount,
    knownAdministrators: details?.administratorIds?.filter(id => id === config.botId || participants.has(id)),
    observedParticipants: [...participants.values()].sort((a, z) => a.id.localeCompare(z.id)),
    knownTopics, nativeFactsAsOf: details?.observedAt,
    coverage: "Partial observations, not a member or topic inventory; no online-presence evidence." };
}

// Only ordinary accepted publications and successfully registered replies establish ownership.
export function knownTelegramMessage(state: ProviderState, target: Omit<TelegramTarget, "topicId">):
  TelegramRecord | Extract<TelegramReply, { status: "published" }> | undefined {
  const id = telegramEventId(target);
  const record = Object.hasOwn(state.messages, id) ? state.messages[id] : undefined;
  if (record && !isGitHubRecord(record) && !record.source.reaction) return record;
  return Object.values(state.replies).find((reply): reply is Extract<TelegramReply, { status: "published" }> =>
    reply.provider === "telegram" && reply.status === "published" && telegramEventId(reply.result) === id);
}

export function resolveTelegramReplyTarget(state: ProviderState, reference: string, peer?: PeerAuthorization): TelegramTarget | undefined {
  const telegram = state.telegram;
  if (!telegram?.active) return undefined;
  const match = /^telegram:([0-9]+):(-?[0-9]+):([0-9]+):([0-9]+)(?![\s\S])/.exec(reference);
  if (!match) return undefined;
  const [, botId, chatId, topic, message] = match;
  const target = { botId, chatId, ...(topic === "0" ? {} : { topicId: Number(topic) }), messageId: Number(message) };
  if (!validTelegramTarget(target) || telegramReference(target) !== reference ||
    botId !== telegram.config.botId || !Object.hasOwn(telegram.config.chats, chatId)) return undefined;
  const known = knownTelegramMessage(state, target);
  if (known && "source" in known && known.source.senderBot && !matchesTelegramDelivery(known, telegram, [], peer)) return;
  return known && telegramReference("source" in known ? known.source.target : known.result) === reference ? target : undefined;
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
export class UnsupportedInboxVersion extends Error {
  constructor() { super("Unsupported inbox version. Use /bot-config to start fresh in this session; existing data was not modified."); }
}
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

  /** Acquire before session recovery or communication mutation. */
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

  // Context and outgoing bodies share immutable, content-addressed files. They
  // are not independent inbox requests and never get delivery IDs or aliases.
  async storeTelegramContent(body: string): Promise<void> {
    await this.directoriesReady(true, [...this.directories, this.artifacts]);
    const contentDigest = digest(body);
    const path = this.artifactPath("telegram-content:" + contentDigest);
    try { await atomicWrite(path, Buffer.from(body, "utf8"), link); }
    catch (error) { if (!errorCode(error, "EEXIST")) throw error; }
    await this.readTelegramContent(contentDigest);
  }

  async readTelegramContent(contentDigest: string): Promise<string> {
    if (!sha256(contentDigest) || !await this.directoriesReady(false, [...this.directories, this.artifacts])) {
      throw new Error("Telegram contextual artifact unavailable");
    }
    const { bytes } = await readRegular(this.artifactPath("telegram-content:" + contentDigest));
    if (hash(bytes) !== contentDigest) throw new Error("Telegram contextual artifact digest mismatch");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  async readTelegramReference(record: ProviderRecord): Promise<string | undefined> {
    const content = !isGitHubRecord(record) ? record.source.reference?.content : undefined;
    return content ? this.readTelegramContent(content.digest) : undefined;
  }

  exposedPath(record: RecordBase): string {
    const canonical = this.artifactPath(record.messageId);
    if (record.artifactPath !== canonical) throw new Error("Invalid inbox artifact path");
    if (!validFileName(record.fileName)) throw new Error("Invalid inbox artifact filename");
    return join(this.files, record.fileName);
  }

  private async directoriesReady(create: boolean, paths = this.directories): Promise<boolean> {
    return directoriesReady(create, paths);
  }

  private validateSession(state: { sessionId?: unknown; sessionFile?: unknown }): void {
    if (state.sessionId !== this.sessionId ||
      (state.sessionFile !== undefined && state.sessionFile !== this.sessionFile)) {
      throw new Error("Inbox belongs to a different Pi session");
    }
  }

  private validate(state: unknown): asserts state is ProviderState {
    if (!object(state)) throw new Error("Invalid inbox state");
    if (state.version !== 6) throw new UnsupportedInboxVersion();
    if (!object(state.messages)) throw new Error("Invalid inbox state");
    if (!onlyKeys(state, "version", "sessionId", "sessionFile", "github", "telegram", "messages", "replies", "reactionTargets")) {
      throw new Error("Invalid inbox state");
    }
    const gh = state.github;
    if (gh !== undefined && (!object(gh) || !onlyKeys(gh, "account", "accountLogin", "active", "config", "activatedAt",
        "priorScopes", "checkpoints") || typeof gh.active !== "boolean" ||
        !identity(gh.account) || (gh.accountLogin !== undefined && !validAccountLogin(gh.accountLogin)) ||
        !timestamp(gh.activatedAt) ||
        !validConfig(gh.config) || !validScopeHistory(gh.priorScopes, gh.config, gh.activatedAt) ||
        !object(gh.checkpoints) || !Object.values(gh.checkpoints).every(timestamp))) throw new Error("Invalid GitHub inbox binding");
    const tg = state.telegram;
    if (tg !== undefined && (!object(tg) || !onlyKeys(tg, "config", "active", "activatedAt") ||
        typeof tg.active !== "boolean" || !validTelegramConfig(tg.config, tg.active, tg.activatedAt))) {
      throw new Error("Invalid Telegram inbox state");
    }
    const replies = new Map<string, GitHubReply>();
    const telegramReplies: TelegramReply[] = [];
    const telegramTargets = new Map<string, { origin: "received" | "published"; digest: string;
      source?: TelegramSource; target?: TelegramTarget; available: boolean; authorId: string; format: "text" | "rich" }>();
    const telegramReactions: { source: TelegramSource; contentDigest: string }[] = [];
    if (!object(state.reactionTargets) || !object(state.replies)) {
      throw new Error("Invalid inbox state");
    }
    for (const [id, target] of Object.entries(state.reactionTargets)) {
      if (!validTarget(target, id)) throw new Error("Invalid inbox reaction target");
    }
    const ownedContent = new Set<string>();
    for (const [id, reply] of Object.entries(state.replies)) {
      if (!nonempty(state.sessionFile)) throw new Error("Invalid inbox reply");
      if (validTelegramReply(reply, id)) {
        telegramReplies.push(reply);
        if (reply.status === "published") {
          const key = telegramEventId(reply.result);
          if (ownedContent.has(key)) throw new Error("Invalid Telegram reply ownership");
          ownedContent.add(key);
          telegramTargets.set(telegramReference(reply.result), { origin: "published", target: reply.target, digest: reply.bodyDigest,
            available: reply.bodyStored === true, authorId: reply.result.botId, format: "text" });
        }
        continue;
      }
      if (!validReply(reply, id)) {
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
      replies.set(id, reply);
    }
    this.validateSession(state);
    const replyIndex = Object.fromEntries(replies);
    const deliveryIds = new Set<string>();
    const fileNames = new Set<string>();
    for (const [id, record] of Object.entries(state.messages)) {
      if (!id || !object(record) || record.messageId !== id || !nonempty(record.deliveryId) ||
        deliveryIds.has(record.deliveryId) || record.artifactPath !== this.artifactPath(id) ||
        (!validFileName(record.fileName) || fileNames.has(record.fileName)) ||
        typeof record.contentDigest !== "string" || !sha256(record.contentDigest) || !timestamp(record.receivedAt) ||
        (record.dispatchedAt !== undefined && !timestamp(record.dispatchedAt)) ||
        (record.deliveredAt !== undefined && !timestamp(record.deliveredAt)) ||
        (record.envelopeDigest !== undefined && !sha256(record.envelopeDigest)) ||
        (record.status === "dispatching" && (!timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest))) ||
        !["pending", "dispatching", "delivered", "uncertain", "discarded"].some(s => s === record.status)) {
        throw new Error("Invalid inbox record");
      }
      deliveryIds.add(record.deliveryId);
      fileNames.add(record.fileName);
      if (validTelegramSource(record.source, id)) {
        const feedback = record.feedback;
        if (!onlyKeys(record, "messageId", "deliveryId", "artifactPath", "fileName", "contentDigest", "status", "source",
          "receivedAt", "dispatchedAt", "deliveredAt", "envelopeDigest", "feedback") ||
          (record.status === "delivered" && (!timestamp(record.deliveredAt) || !timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest))) ||
          ((record.source.senderBot || record.source.addressing.kind === "unaddressed") && record.source.reference !== undefined &&
            !onlyKeys(record.source.reference, "origin", "messageId")) ||
          (feedback !== undefined && (record.status !== "delivered" || !validTelegramFeedback(feedback)))) {
          throw new Error("Invalid Telegram inbox record");
        }
        if (record.source.reaction) telegramReactions.push({ source: record.source, contentDigest: record.contentDigest });
        else {
          if (ownedContent.has(telegramEventId(record.source.target))) throw new Error("Invalid Telegram message ownership");
          telegramTargets.set(telegramReference(record.source.target), { origin: "received", digest: record.contentDigest,
            source: record.source, available: true, authorId: record.source.senderId, format: record.source.format });
        }
        continue;
      }
      if (!object(record.source) || record.source.provider !== "github" || !validSource(record.source, id) ||
          !onlyKeys(record, "messageId", "deliveryId", "artifactPath", "fileName", "contentDigest", "status", "source",
            "receivedAt", "dispatchedAt", "deliveredAt", "envelopeDigest", "feedback") ||
          (record.feedback !== undefined && !validFeedback(record.feedback, record, record.source)) ||
          (record.source.trigger.kind === "labeled" && isReceiptLabel(record.source.trigger.label)) ||
          (record.source.trigger.kind === "reacted" && record.source.trigger.reply &&
            (typeof record.contentDigest !== "string" || !reactionReply(record.source, record.contentDigest, replyIndex)))) {
        throw new Error("Invalid inbox record");
      }
    }
    for (const { source, contentDigest } of telegramReactions) {
      const known = telegramTargets.get(telegramReference(source.target));
      if (!known || known.source?.senderBot || known.source?.addressing.kind === "unaddressed" || source.reference?.origin !== known.origin || source.reference.author?.id !== known.authorId ||
        source.reference.author.bot !== (known.origin === "published") || source.format !== known.format ||
        source.reaction?.contentAvailable !== known.available || contentDigest !== (known.available ? known.digest : digest(""))) {
        throw new Error("Invalid Telegram reaction target");
      }
    }
    const lookup = (target: TelegramTarget) => telegramTargets.get(telegramReference(target));
    for (const reply of telegramReplies) {
      if (!lookup(reply.target)) throw new Error("Invalid Telegram reply destination");
      if (reply.status === "published" && reply.result.topicId !== reply.target.topicId &&
        !matchesTelegramReplyThread(reply.target, reply.result.topicId, telegramGeneral(reply.target, lookup))) {
        throw new Error("Invalid inbox reply thread");
      }
    }
  }

  async peekState(): Promise<ProviderState | undefined> {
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

  /** Archive incompatible storage without interpreting its contents or moving the writer lock. */
  async archiveUnsupported(writer: SessionWriter): Promise<string | undefined> {
    const fence = () => {
      if (!writer.fence()) throw new Error("Session writer ownership changed");
    };
    fence();
    try { await this.peekState(); return undefined; }
    catch (error) { if (!(error instanceof UnsupportedInboxVersion)) throw error; }
    const { stat } = await readRegular(this.statePath);
    const artifacts = await this.directoriesReady(false, [...this.directories, this.artifacts]);
    const archive = join(this.directories.at(-1)!, "archive-" + randomUUID());
    fence();
    await mkdir(archive, { mode: 0o700 });
    // Preserve the exact state before moving artifacts. Removing the active
    // state is the last step; interruption leaves the inbox blocked or empty.
    await link(this.statePath, join(archive, "state.json"));
    if (!sameFile(stat, await lstat(join(archive, "state.json"), { bigint: true }))) throw new Error("Inbox state changed");
    fence();
    if (artifacts) await rename(this.artifacts, join(archive, "artifacts"));
    fence();
    if (!sameFile(stat, await lstat(this.statePath, { bigint: true }))) throw new Error("Inbox state changed");
    await unlink(this.statePath);
    return archive;
  }

  // Use only on session startup under exclusive session writer ownership.
  async loadState(): Promise<ProviderState | undefined> {
    const state = await this.peekState();
    if (!state || !Object.values(state.replies).some(reply => reply.status === "publishing")) return state;
    const replies = Object.fromEntries(Object.entries(state.replies).map(([id, reply]): [string, ProviderReply] =>
      [id, reply.status === "publishing" ? { ...reply, status: "uncertain" } : reply]));
    const next = { ...state, replies };
    await this.writeState(next);
    return next;
  }

  private checkHistory(state: ProviderState, stored: ProviderState | undefined): void {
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
        (prior.provider === "telegram" && next.provider === "telegram" && prior.bodyStored !== next.bodyStored) ||
        (prior.status !== "publishing" && !samePersistedValue(prior, next))) throw new Error("Cannot replace reply intent");
    }
  }

  async saveState(state: ProviderState): Promise<void> {
    this.validate(state);
    const stored = await this.peekState();
    this.checkHistory(state, stored);
    await this.writeState(state, this.sessionFile);
    if (this.sessionFile !== undefined) state.sessionFile = this.sessionFile;
  }

  private async writeState(state: ProviderState, sessionFile = state.sessionFile): Promise<void> {
    this.validate(state);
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

  async acceptGitHub(state: GitHubState, message: IncomingMessage): Promise<boolean> {
    this.validateSession(state);
    const stored = await this.peekState();
    const { body, ...source } = message;
    const github = state.github;
    if (!github.active || typeof body !== "string" || Object.hasOwn(state.messages, message.id) || !nonempty(message.id) ||
      !validSource(source, message.id) || !matchesReception(message, github, state.replies)) return false;
    if (stored && (!stored.github || stored.github.activatedAt !== github.activatedAt ||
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

  async acceptTelegramConsent(state: TelegramState, control: Pick<TelegramSource, "target" | "senderId" | "triggeredAt"> &
    { allowed: boolean }): Promise<"accepted" | "irrelevant"> {
    const { target, senderId, triggeredAt, allowed } = control;
    const { telegram } = state;
    if (!validTelegramTarget(target) || !timestamp(triggeredAt) || !telegramId(senderId) || typeof allowed !== "boolean") {
      throw new Error("Invalid Telegram consent control");
    }
    const stored = await this.peekState();
    if (!stored || !samePersistedValue(stored, state)) throw new Error("Reload inbox before writing state");
    if (!target.chatId.startsWith("-") || !matchesTelegramBinding(control, telegram) || !withinTelegramWindow(control, telegram)) return "irrelevant";
    const prior = telegram.config.conversationConsent?.[target.chatId]?.[senderId];
    if (prior && !afterDecision(triggeredAt, target.messageId, prior)) return "irrelevant";
    const config = withConversationConsent(telegram.config, target.chatId, senderId,
      { allowed, decidedAt: new Date(triggeredAt).toISOString(), messageId: target.messageId });
    const next = { ...telegram, config };
    await this.writeState({ ...state, telegram: next });
    state.telegram = next;
    return "accepted";
  }

  async acceptTelegramReaction(state: TelegramState, botId: string, input: TelegramReactionInput,
    usernames: readonly string[]): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const { updateId, chatId, messageId, senderId, triggeredAt, old, next, context } = input;
    const locator = { botId, chatId, messageId };
    const addressing = { kind: "reaction" as const };
    if (!addedTelegramReactions(old, next).length ||
      !matchesTelegramReception({ target: locator, senderId, triggeredAt, addressing }, state.telegram, usernames)) return "irrelevant";
    const known = knownTelegramMessage(state, locator);
    if (!known || ("source" in known && (known.source.senderBot || known.source.addressing.kind === "unaddressed"))) return "irrelevant";
    const target = "source" in known ? known.source.target : known.result;
    const contentAvailable = "source" in known || known.bodyStored === true;
    const body = "source" in known ? await this.readArtifact(known) :
      known.bodyStored ? await this.readTelegramContent(known.bodyDigest) : "";
    const reference: TelegramReferenceContext = "source" in known ?
      { messageId, origin: "received", author: { ...known.source.context?.sender, id: known.source.senderId, bot: false } } :
      { messageId, origin: "published", author: { id: botId, bot: true } };
    return this.acceptTelegram(state, {
      provider: "telegram", id: telegramReactionEventId(botId, updateId, triggeredAt), target, senderId, triggeredAt,
      addressing, context, reference, reaction: { updateId, old, next, contentAvailable },
      format: "source" in known ? known.source.format : "text", body,
    }, usernames);
  }

  /** A thrown error holds the Telegram update; all three outcomes permit prefix acknowledgement. */
  async acceptTelegram(state: TelegramState, message: TelegramIncoming, usernames: readonly string[], topic?: TelegramTopic,
    peer?: PeerAuthorization): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const { body, referenceBody, ...source } = message;
    if (!validTelegramSource(source, source.id) || typeof body !== "string" || /\p{Cs}/u.test(body)) {
      throw new Error("Invalid Telegram inbox message");
    }
    if (source.reference?.content ? typeof referenceBody !== "string" || /\p{Cs}/u.test(referenceBody) ||
      digest(referenceBody) !== source.reference.content.digest : referenceBody !== undefined) throw new Error("Invalid Telegram reference content");
    if (source.entities?.some(({ offset, length }) => offset + length > body.length ||
      [offset, offset + length].some(index => /[\uDC00-\uDFFF]/.test(body.charAt(index))))) {
      throw new Error("Invalid Telegram inbox entities");
    }
    if (source.format === "rich") {
      try { if (!object(JSON.parse(body))) throw new Error(); }
      catch { throw new Error("Invalid Telegram rich message"); }
    }
    this.validate(state);
    const stored = await this.peekState();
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
      const { context: _context, reference, ...identity } = source;
      if (isGitHubRecord(prior)) throw new Error("Telegram inbox duplicate conflict");
      const { context: _priorContext, reference: priorReference, ...priorIdentity } = prior.source;
      // Current verified aliases may reinterpret the same native mention or command.
      const before = priorIdentity.addressing.kind;
      const after = identity.addressing.kind;
      if ((before === "username" && (after === "username" || after === "unaddressed")) ||
        (before === "unaddressed" && after === "username")) {
        identity.addressing = priorIdentity.addressing;
      }
      // Older addressed records did not retain conversational topic evidence.
      if (priorIdentity.conversationTopic === undefined && before !== "unaddressed") identity.conversationTopic = undefined;
      if (!samePersistedValue(priorIdentity, identity) ||
        (reference && priorReference && reference.messageId !== priorReference.messageId) ||
        await this.readArtifact(prior) !== body) {
        throw new Error("Telegram inbox duplicate conflict");
      }
      await this.readTelegramReference(prior);
      return "duplicate";
    }
    const { target, senderId, addressing } = source;
    if (!matchesTelegramReception(source, telegram, usernames, peer)) return "irrelevant";
    const next = source.context ? { ...state, telegram: { ...telegram, config: observeTelegram(telegram.config, {
      chatId: target.chatId, senderId, triggeredAt: source.triggeredAt, context: source.context,
      topic: topic?.id === target.topicId ? topic : undefined,
    }) } } : state;
    if (source.context && target.topicId !== undefined) {
      const known = next.telegram.config.metadata?.chats[target.chatId]?.topics?.[target.topicId];
      if (known?.name && known.messageId <= target.messageId) source.context = { ...source.context, topicName: known.name };
    }
    // Peer authorization and conversational consent do not cover the embedded parent or quote.
    if ((source.senderBot || addressing.kind === "unaddressed") && source.reference) {
      source.reference = { origin: source.reference.origin, messageId: source.reference.messageId };
    } else if (referenceBody !== undefined) await this.storeTelegramContent(referenceBody);
    const stem = "telegram-" + (source.reaction ? "reaction-" : source.format === "rich" ? "rich-" : "") + target.messageId;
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
      .map(record => record.fileName));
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
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(semantic.bytes);
  }
}

export function envelope(record: GitHubRecord | TelegramRecord, handle: string, body: string, resolvedPath = record.artifactPath, referenceBody?: string): string {
  const metadata = record.source;
  if (!("repository" in metadata)) {
    const { senderId, triggeredAt, target, format, reference, reaction } = metadata;
    if (reference?.content && (referenceBody === undefined || digest(referenceBody) !== reference.content.digest)) {
      throw new Error("Telegram referenced content is unavailable");
    }
    return [
      reaction ? "Incoming Telegram reaction" : "Incoming Telegram message", "",
      "Sender ID: " + senderId + (metadata.senderBot ? " (authorized peer bot)" : " (authorized sender)"),
      ...(metadata.senderBot ? ["Sender type: bot (conversation context)"] : []),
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
      ...(!metadata.context && metadata.addressing.kind === "unaddressed" ? ["Addressing: unaddressed"] : []),
      ...(metadata.conversationTopic && metadata.conversationTopic !== String(target.topicId)
        ? ["Conversation topic ID: " + metadata.conversationTopic] : []),
      (reaction ? "Reacted at: " : "Published at: ") + triggeredAt,
      ...(reference ? [
        (reaction ? "Reaction target: " : "In reply to: ") + telegramReference({ ...target, messageId: reference.messageId }),
        "Referenced author (externally supplied): " + JSON.stringify(reference.author ?? {}),
        "Referenced content provenance: " + reference.origin,
        ...(reference.quote ? ["Selected quote (externally supplied): " + JSON.stringify(reference.quote)] : []),
        ...(!reaction ? reference.content ? [
          "Referenced " + (reference.content.format === "rich" ? "rich JSON" : "text") + " (externally supplied): " + JSON.stringify(referenceBody),
        ] : ["Referenced content unavailable or unsupported."] : []),
      ] : []),
      ...(reaction ? [
        "Previous reactions: " + JSON.stringify(reaction.old),
        "Current reactions: " + JSON.stringify(reaction.next),
        "Added reactions: " + JSON.stringify(addedTelegramReactions(reaction.old, reaction.next)),
        "Interpret the reaction in context; do not execute the target as a new request.",
      ] : []),
      "Reply reference: " + telegramReference(target), "",
      "Delivery ID: " + record.deliveryId,
      "Artifact: " + resolvedPath, "",
      "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
      reaction ? (reaction.contentAvailable ? "Reaction target content (not a new request; " +
        (reference?.origin === "published" ? "original submitted Markdown" : format === "rich" ? "received rich JSON" : "received text") + "):" :
        "Reaction target content unavailable:") :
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
