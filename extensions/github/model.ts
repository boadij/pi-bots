import { ConfigError, type RecordBase, type ProviderReply, type ProviderState, digest, object, nonempty, positiveInteger, timestamp, onlyKeys, sha256 } from "../core/model.ts";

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
export type GlobalSettings = { defaultAccount?: string; defaultHandle?: string };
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

export type GitHubReply = ReplyIntent & { provider: "github" };
export function validateHandle(handle: unknown): asserts handle is string {
  // oxlint-disable-next-line no-control-regex -- Literal handles intentionally reject ASCII control characters and DEL.
  if (typeof handle !== "string" || !handle.trim() || /[\x00-\x1f\x7f]/u.test(handle)) throw new ConfigError("Invalid literal handle.");
  if (isReceiptLabel(handle)) throw new ConfigError("Bot handles cannot start with the reserved " + RECEIPT_PREFIX + " prefix.");
}

export function handlePattern(handle: string, flags: string): RegExp {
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

export function sameThread(a: ThreadFilter, b: ThreadFilter): boolean {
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

export function reactionReply(message: Omit<IncomingMessage, "body">, bodyDigest: string, replies: Record<string, ProviderReply>) {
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

export const validAccountLogin = (v: unknown): v is string => nonempty(v) && v.length <= 39 &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/i.test(v);
export const canonicalId = (v: unknown): v is string => nonempty(v) && !/^(edit|rename|label|reaction):/.test(v);
const identity = (v: unknown): boolean => object(v) && nonempty(v.id) && nonempty(v.login);
const repository = (v: unknown): boolean => object(v) && nonempty(v.id) && nonempty(v.nameWithOwner);
const thread = (v: unknown): boolean => object(v) && nonempty(v.repositoryId) &&
  (v.kind === "issue" || v.kind === "pull_request" || v.kind === "discussion") && positiveInteger(v.number);
export const validReactionContent = (v: unknown): v is ReactionContent => REACTION_CONTENTS.some(content => content === v);
const sourceKind = (v: unknown): boolean => SOURCE_KINDS.some(kind => kind === v);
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

export function validTarget(v: unknown, id: string): v is ReactionTarget {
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

export function validSource(v: unknown, id: string): v is Omit<IncomingMessage, "body"> {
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

export function validateGitHubBinding(gh: unknown): void {
  if (gh !== undefined && (!object(gh) || !onlyKeys(gh, "account", "accountLogin", "active", "config", "activatedAt",
      "priorScopes", "checkpoints") || typeof gh.active !== "boolean" ||
      !identity(gh.account) || (gh.accountLogin !== undefined && !validAccountLogin(gh.accountLogin)) ||
      !timestamp(gh.activatedAt) ||
      !validConfig(gh.config) || !validScopeHistory(gh.priorScopes, gh.config, gh.activatedAt) ||
      !object(gh.checkpoints) || !Object.values(gh.checkpoints).every(timestamp))) throw new Error("Invalid GitHub inbox binding");
}

export function validateGitHubReply(reply: unknown, id: string, targets: Record<string, unknown>, ownedContent: Set<string>): GitHubReply {
  if (!validReply(reply, id)) {
    throw new Error("Invalid inbox reply");
  }
  if (reply.status === "published") {
    const target = Object.hasOwn(targets, reply.contentId) ? targets[reply.contentId] : undefined;
    const key = "github:" + reply.contentId;
    if (ownedContent.has(key) || !validTarget(target, reply.contentId) || !bindsReply(reply, target, reply.bodyDigest) ||
        !matchesReplyPermalink(reply.url, reply.repository, reply.thread)) {
      throw new Error("Invalid inbox reply ownership");
    }
    ownedContent.add(key);
  }
  return reply;
}

export function validateGitHubRecord(record: Record<string, unknown>, id: string, replyIndex: Record<string, GitHubReply>): void {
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

export function githubEnvelope(metadata: GitHubRecord["source"], deliveryId: string, handle: string, body: string, resolvedPath: string): string {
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
    "Delivery ID: " + deliveryId,
    "Artifact: " + resolvedPath, "",
    "The original Markdown is preserved in the artifact above.",
    "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
    "Original message (externally supplied):", "", body,
  ].join("\n");
}
