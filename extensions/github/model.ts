import { type FileArtifact, safeFileName, validFileArtifact, ConfigError, type RecordBase, type ProviderReply, type ProviderState, digest, object, nonempty, positiveInteger, timestamp, onlyKeys, sha256 } from "../core/model.ts";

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
// Canonical repository identity: sorted, deduplicated IDs. Used by every
// receipt/identity comparison so ordering alone never looks like a change.
export function canonicalRepositoryIds(repositories: { id: string }[]): string[] {
  return [...new Set(repositories.map(repository => repository.id))].sort();
}

export type BotConfig = {
  handle: string;
  repositories: Repository[];
  authors: GitHubIdentity[];
  sources: SourceKind[];
  threads?: ThreadFilter[];
  pollIntervalSeconds: number;
  writesEnabled: boolean;
  contextSince?: string;
  receiptLabelSuffix?: string;
};
export type GitHubPolicy = Omit<BotConfig, "contextSince"> & { contextEnabled: boolean };
export type GitHubRegistration = {
  botId: string;
  revision: string;
  displayName: string;
  account: GitHubIdentity;
  accountLogin?: string;
  policy: GitHubPolicy;
};

export const isGitHubUuid = (id: unknown): id is string =>
  typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/.test(id);

export function githubPolicy({ contextSince, ...config }: BotConfig): GitHubPolicy {
  return { ...config, contextEnabled: contextSince !== undefined };
}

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
export type GitHubProvenance = { botId: string; sessionId: string };

export function githubProvenance(state: { sessionId: string; github: GitHubBinding }): GitHubProvenance | undefined {
  return state.github.botId ? { botId: state.github.botId, sessionId: state.sessionId } : undefined;
}

export function githubHistoryEligible(state: { sessionId: string; github: GitHubBinding }, evidence: GitHubProvenance | undefined, recordedAt: string): boolean {
  return evidence ? evidence.botId === state.github.botId && evidence.sessionId === state.sessionId :
    !state.github.botId || (!!state.github.legacyHistorySince && Date.parse(recordedAt) >= Date.parse(state.github.legacyHistorySince));
}

export function githubEligibleReplies(state: { sessionId: string; github: GitHubBinding; replies: ProviderState["replies"] }) {
  return Object.fromEntries(Object.entries(state.replies).filter(([, reply]) =>
    reply.provider === "github" && githubHistoryEligible(state, reply.githubProvenance, reply.startedAt)));
}

function validGitHubProvenance(value: unknown): boolean {
  return value === undefined || (object(value) && onlyKeys(value, "botId", "sessionId") && isGitHubUuid(value.botId) &&
    typeof value.sessionId === "string" && /^[A-Za-z0-9_-]+$/.test(value.sessionId));
}

type ReplyIntentBase = {
  githubProvenance?: GitHubProvenance;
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
  | { status: "publishing" | "failed"; contentId?: never; url?: never; publishedAt?: never }
  | { status: "uncertain"; reviewedAt?: string; contentId?: never; url?: never; publishedAt?: never }
  | { status: "published"; contentId: string; url: string; publishedAt: string }
);
export const githubFeedbackWindow = 600_000;
export const githubFeedbackLimit = 3;
export type FeedbackStop = "rejected" | "exhausted" | "unverified";
export type FeedbackRecovery = { attempts: number; firstAttemptAt: string } &
  ({ retryAt: string; stop?: never } | { stop: FeedbackStop; retryAt?: never });
export type FeedbackAction =
  | { status: "queued"; recovery?: FeedbackRecovery }
  | { status: "attempted"; accountId: string; recovery?: FeedbackRecovery }
  | { status: "applied"; accountId: string; recovery?: never };

export function githubFeedbackDecision(action: FeedbackAction, now: number, cooldown = 0):
  { status: "applied" } | { status: "unresolved"; reason: FeedbackStop } | { status: "pending" | "retrying"; due: number } {
  if (action.status === "applied") return { status: "applied" };
  const recovery = action.recovery;
  if (recovery?.stop) return { status: "unresolved", reason: recovery.stop };
  const due = Math.max(now, cooldown, recovery ? Date.parse(recovery.retryAt) : 0);
  if (recovery && (recovery.attempts >= githubFeedbackLimit || due >= Date.parse(recovery.firstAttemptAt) + githubFeedbackWindow)) {
    return { status: "unresolved", reason: "exhausted" };
  }
  return { status: action.status === "attempted" || recovery ? "retrying" : "pending", due };
}

export function matchesFeedbackConfig(record: GitHubRecord, kind: "eyes" | "label", config: BotConfig): boolean {
  const intent = record.feedback;
  return record.status === "delivered" && !!intent?.[kind] && intent.handle === config.handle &&
    matchesScope(record.source, config) && matchesSender(record.source.sender, config) &&
    (kind === "eyes" || intent.label?.name === receiptLabelName(config.receiptLabelSuffix));
}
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
export type GitHubSnapshotEvidence = {
  rootId: string;
  title?: string; // Discussion roots do not expose their title in the active envelope.
  author: GitHubIdentity & { kind: "user" | "bot" };
  publishedAt: string;
  edit?: { id: string; at: string; editor: GitHubIdentity };
  rename?: { id: string; at: string; title: string };
  parentId?: string;
  reviewId?: string;
  path?: string;
  diffHunk?: string;
};
type ContextGrant = { accountId: string; contextSince: string };
export type GitHubContextCoverage = ContextGrant & {
  rootId: string;
  status: "bounded" | "partial" | "unavailable";
  commentsFrom?: string;
  commentsThrough?: string;
  historicalPartial?: true;
};
export type IncomingMessage = {
  snapshot?: GitHubSnapshotEvidence;
  contextCoverage?: GitHubContextCoverage;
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
export type GitHubSnapshot = Pick<IncomingMessage, "contentId" | "repository" | "thread" | "source" | "title" | "url"> & {
  snapshot: GitHubSnapshotEvidence;
};
export type GitHubContextSource = GitHubSnapshot & ContextGrant & {
  provider: "github";
  id: string;
  trigger: { kind: "context" };
  observedAt: string;
  requestId: string;
  revisionKey: string;
};
type GitHubRecordBase = RecordBase & { githubProvenance?: GitHubProvenance };
export type GitHubContextRecord = GitHubRecordBase & { source: GitHubContextSource; feedback?: never };
export type GitHubActiveRecord = GitHubRecordBase & {
  source: Omit<IncomingMessage, "body"> & {
    provider: "github";
    attachments?: { accountId: string; items: GitHubAttachment[]; omitted: number };
  };
  feedback?: DeliveryFeedback;
};
export type GitHubRecord = GitHubActiveRecord | GitHubContextRecord;
export const isGitHubContextSource = (source: GitHubRecord["source"]): source is GitHubContextSource => source.trigger.kind === "context";
export const isGitHubContext = (record: GitHubRecord): record is GitHubContextRecord => isGitHubContextSource(record.source);

// A clock rollback or a rapid regrant must not revive pending context or old coverage.
export function newContextGrant(messages: ProviderState["messages"], previous?: string) {
  let time = Math.max(Date.now(), previous ? Date.parse(previous) + 1 : 0);
  for (const record of Object.values(messages)) {
    if (record.source.provider !== "github") continue;
    const source = record.source;
    const grant = "contextSince" in source ? source.contextSince : source.contextCoverage?.contextSince;
    if (grant) time = Math.max(time, Date.parse(grant) + 1);
  }
  return new Date(time).toISOString();
}

export type GitHubProjection = { botId: string; assignmentId: string; policyRevision: string };
export type GitHubAdoption = GitHubProjection & { bindingDigest: string; legacyHistorySince?: string };

export function validateGitHubAdoption(value: unknown): void {
  if (value !== undefined && (!object(value) || !onlyKeys(value, "botId", "assignmentId", "policyRevision", "bindingDigest", "legacyHistorySince") ||
    (value.legacyHistorySince !== undefined && !timestamp(value.legacyHistorySince)) ||
    !isGitHubUuid(value.botId) || !isGitHubUuid(value.assignmentId) || !isGitHubUuid(value.policyRevision) || !sha256(value.bindingDigest))) {
    throw new Error("Invalid GitHub adoption intent");
  }
}

export type GitHubBinding = Partial<GitHubProjection> & {
  legacyHistorySince?: string;
  account: GitHubIdentity;
  accountLogin?: string;
  active: boolean;
  config: BotConfig;
  activatedAt: string;
  priorScopes?: ScopeSnapshot[];
  checkpoints: Record<string, string>;
  // Completion evidence for a session-switch move: present only on a
  // destination binding installed by that protocol. Never authority on
  // its own; startup repair also requires the matching source marker.
  moveId?: string;
  // Source session that produced moveId, so a completed destination can
  // clean up a matching source outgoing marker under its writer.
  moveSourceId?: string;
  moveSourceFile?: string;
  moveOwnership?: GitHubMoveOwnership;
};

// Non-runnable move evidence keeps detach and completion separate from
// registry ownership. Incoming lives on the destination before detach;
// outgoing lives on the source after its binding is removed. Legacy
// markers without registry evidence retain their original digest format.
export type GitHubMoveOwnership = {
  botId: string;
  sourceAssignmentId: string;
  targetAssignmentId: string;
  policyRevision: string;
};

function validGitHubMoveOwnership(value: unknown): value is GitHubMoveOwnership {
  return object(value) && onlyKeys(value, "botId", "sourceAssignmentId", "targetAssignmentId", "policyRevision") &&
    [value.botId, value.sourceAssignmentId, value.targetAssignmentId, value.policyRevision].every(isGitHubUuid) &&
    value.sourceAssignmentId !== value.targetAssignmentId;
}

export type GitHubMoveMarker = {
  ownership?: GitHubMoveOwnership;
  reclaim?: true;
  moveId: string;
  direction: "incoming" | "outgoing";
  sourceSessionId: string;
  sourceSessionFile: string;
  targetSessionId: string;
  targetSessionFile: string;
  sourceCwd: string;
  fingerprint: string;
  // Digest of the full intended binding scope (account, accountLogin,
  // config) computed at preparation; verified wherever marker.binding is
  // trusted. Separate from the identity-only receipt fingerprint.
  scopeDigest?: string;
  binding?: {
    account: GitHubIdentity;
    accountLogin?: string;
    active: boolean;
    config: BotConfig;
  };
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

type Conversation = Pick<IncomingMessage, "thread" | "repository" | "snapshot">;
export function sameConversation(a: Conversation, b: Conversation): boolean {
  return !!a.snapshot && a.snapshot.rootId === b.snapshot?.rootId && sameThread(a.thread, b.thread) &&
    a.repository.id === a.thread.repositoryId && b.repository.id === b.thread.repositoryId;
}

export function matchesContext(source: GitHubContextSource, binding: GitHubBinding): boolean {
  return binding.active && binding.account.id === source.accountId && binding.config.contextSince === source.contextSince &&
    matchesScope(source, binding.config);
}

// Descriptive names and URLs can change without a new contribution or revision.
export function snapshotMaterial({ snapshot: s, title }: GitHubSnapshot, bodyDigest: string): string {
  return digest(JSON.stringify([bodyDigest, title ?? s.title, s.author.id, Date.parse(s.publishedAt), s.edit?.id, s.rename?.id,
    s.parentId, s.reviewId, s.path, s.diffHunk]));
}

export function contextRevision(material: string, previousKey?: string): string {
  return previousKey ? digest(JSON.stringify([previousKey, material])) : material;
}

export function contextId({ repository, thread, snapshot, source, contentId }: GitHubSnapshot, revisionKey: string): string {
  return "github-context:" + digest(JSON.stringify([repository.id, thread.kind, thread.number, snapshot.rootId, source, contentId, revisionKey]));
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

function matchesAddressed(message: IncomingMessage | GitHubContextSource, scope: ReceptionScope, reply?: ReplyIntent): boolean {
  if (message.trigger.kind === "context" || !("sender" in message) || !matchesScope(message, scope) || !matchesSender(message.sender, scope)) return false;
  const { trigger } = message;
  if (trigger.kind === "labeled") return trigger.label === scope.handle && !isReceiptLabel(trigger.label);
  if (trigger.kind === "reacted" && trigger.reply) return reply?.handle === scope.handle;
  return addressesTarget(message, scope.handle);
}

export function matches(message: IncomingMessage, config: ReceptionScope): boolean {
  return matchesAddressed(message, config);
}

export function matchesDelivery(record: GitHubRecord, body: string, config: BotConfig, replies: ProviderState["replies"]): boolean {
  if (isGitHubContext(record)) return false;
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

const setKey = (values: string[]) => JSON.stringify([...new Set(values)].sort());
export function sameContextScope(a: ReceptionScope, b: ReceptionScope): boolean {
  const threads = (scope: ReceptionScope) => scope.threads && setKey(scope.threads.map(t => JSON.stringify([t.repositoryId, t.kind, t.number])));
  return a.handle === b.handle && setKey(a.repositories.map(r => r.id)) === setKey(b.repositories.map(r => r.id)) &&
    setKey(a.sources) === setKey(b.sources) && threads(a) === threads(b);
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
  if (sameContextScope(scope, config) && setKey(scope.authors.map(a => a.id)) === setKey(config.authors.map(a => a.id))) {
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
export const canonicalId = (v: unknown): v is string => nonempty(v) && !/^(edit|rename|label|reaction|github-context):/.test(v);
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
  if (typeof v.writesEnabled !== "boolean" || (v.contextSince !== undefined && !validGrantTime(v.contextSince)) ||
    !onlyKeys(v, "handle", "repositories", "authors", "sources", "threads", "pollIntervalSeconds", "writesEnabled", "receiptLabelSuffix", "contextSince")) return false;
  if (v.receiptLabelSuffix === undefined) return true;
  if (typeof v.receiptLabelSuffix !== "string") return false;
  try { return receiptLabelName(v.receiptLabelSuffix) !== undefined; }
  catch { return false; }
}

export function isGitHubRegistration(value: unknown): value is GitHubRegistration {
  if (!object(value) || !onlyKeys(value, "botId", "revision", "displayName", "account", "accountLogin", "policy") ||
    !isGitHubUuid(value.botId) || !isGitHubUuid(value.revision) || !nonempty(value.displayName) ||
    value.displayName !== value.displayName.trim() || /[\p{Cc}\p{Cf}]/u.test(value.displayName) ||
    !object(value.account) || !onlyKeys(value.account, "id", "login") || !identity(value.account) ||
    (value.accountLogin !== undefined && !validAccountLogin(value.accountLogin)) || !object(value.policy)) return false;
  const { contextEnabled, ...config } = value.policy;
  return typeof contextEnabled === "boolean" && !Object.hasOwn(config, "contextSince") && validConfig(config) &&
    Array.isArray(config.repositories) && config.repositories.every(repo => object(repo) && onlyKeys(repo, "id", "nameWithOwner")) &&
    Array.isArray(config.authors) && config.authors.every(author => object(author) && onlyKeys(author, "id", "login")) &&
    (config.threads === undefined || (Array.isArray(config.threads) &&
      config.threads.every(filter => object(filter) && onlyKeys(filter, "repositoryId", "kind", "number"))));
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
    !validLocator(v) || !canonicalId(v.destinationId) || !sha256(v.bodyDigest) || !timestamp(v.startedAt) ||
    !validGitHubProvenance(v.githubProvenance)) return false;
  const base = ["githubProvenance", "id", "accountId", "handle", "repository", "thread", "destinationId", "bodyDigest", "startedAt", "status", "provider"];
  if (v.status === "published") return canonicalId(v.contentId) && v.contentId !== v.destinationId &&
    nonempty(v.url) && timestamp(v.publishedAt) && onlyKeys(v, ...base, "contentId", "url", "publishedAt");
  if (v.status === "uncertain") return onlyKeys(v, ...base, "reviewedAt") && (v.reviewedAt === undefined || timestamp(v.reviewedAt));
  return (v.status === "publishing" || v.status === "failed") && onlyKeys(v, ...base);
}

function sourceThread(source: unknown): ThreadFilter["kind"] {
  return source === "issue" || source === "issue_comment" ? "issue" :
    source === "discussion" || source === "discussion_comment" ? "discussion" : "pull_request";
}

const canonicalFeedbackTime = (v: unknown): v is string =>
  typeof v === "string" && timestamp(v) && new Date(v).toISOString() === v;

function validFeedbackRecovery(v: unknown): boolean {
  if (!object(v) || typeof v.attempts !== "number" || !Number.isInteger(v.attempts) ||
      v.attempts < 1 || v.attempts > githubFeedbackLimit || !canonicalFeedbackTime(v.firstAttemptAt)) return false;
  return Object.hasOwn(v, "stop") ?
    onlyKeys(v, "attempts", "firstAttemptAt", "stop") && (v.stop === "rejected" || v.stop === "exhausted" || v.stop === "unverified") :
    onlyKeys(v, "attempts", "firstAttemptAt", "retryAt") && canonicalFeedbackTime(v.retryAt) && v.retryAt >= v.firstAttemptAt;
}

function validFeedbackAction(v: unknown, ...extra: string[]): boolean {
  if (!object(v)) return false;
  if (v.status === "applied") return canonicalId(v.accountId) && onlyKeys(v, "status", "accountId", ...extra);
  if (Object.hasOwn(v, "recovery") && !validFeedbackRecovery(v.recovery)) return false;
  return v.status === "queued" ? onlyKeys(v, "status", "recovery", ...extra) :
    v.status === "attempted" && canonicalId(v.accountId) && onlyKeys(v, "status", "accountId", "recovery", ...extra);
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

const validGrantTime = (v: unknown) => typeof v === "string" && timestamp(v) && new Date(v).toISOString() === v;
const validGrant = (v: Record<string, unknown>) => canonicalId(v.accountId) && validGrantTime(v.contextSince);

function validSnapshot(v: Record<string, unknown>): v is Record<string, unknown> & { snapshot: GitHubSnapshotEvidence } {
  const s = v.snapshot;
  if (!object(s) || !onlyKeys(s, "rootId", "title", "author", "publishedAt", "edit", "rename", "parentId", "reviewId", "path", "diffHunk") ||
    !canonicalId(s.rootId) || !canonicalId(v.contentId) || (s.rootId === v.contentId) !== (v.source === sourceThread(v.source)) ||
    !object(s.author) || !onlyKeys(s.author, "id", "login", "kind") || !canonicalId(s.author.id) || !nonempty(s.author.login) ||
    (s.author.kind !== "user" && s.author.kind !== "bot") || !nonempty(s.publishedAt) || !timestamp(s.publishedAt)) return false;
  if (s.title !== undefined && (v.source !== "discussion" || typeof s.title !== "string" ||
    (v.title !== undefined && s.title !== v.title))) return false;
  const { edit, rename, path, diffHunk, parentId } = s;
  const publishedAt = Date.parse(s.publishedAt);
  const revision = (r: Record<string, unknown>) => canonicalId(r.id) && nonempty(r.at) && timestamp(r.at) &&
    Date.parse(r.at) >= publishedAt;
  return (edit === undefined || (object(edit) && onlyKeys(edit, "id", "at", "editor") && revision(edit) &&
      object(edit.editor) && onlyKeys(edit.editor, "id", "login") && canonicalId(edit.editor.id) && nonempty(edit.editor.login))) &&
    (rename === undefined || (isTitleSource(v.source) && object(rename) && onlyKeys(rename, "id", "at", "title") &&
      revision(rename) && nonempty(rename.title) && rename.title === v.title)) &&
    (parentId === undefined || ((v.source === "review_comment" || v.source === "discussion_comment") &&
      canonicalId(parentId) && parentId !== v.contentId && parentId !== s.rootId)) &&
    (s.reviewId === undefined || (v.source === "review_comment" && canonicalId(s.reviewId) &&
      s.reviewId !== parentId && s.reviewId !== v.contentId && s.reviewId !== s.rootId)) &&
    (path === undefined || (v.source === "review_comment" && nonempty(path) && Buffer.byteLength(path) <= 4096)) &&
    (diffHunk === undefined || (path !== undefined && typeof diffHunk === "string" && Buffer.byteLength(diffHunk) <= 8192));
}

function validCoverage(c: unknown, source: Record<string, unknown>): boolean {
  if (!object(c) || !validGrant(c) || !object(source.snapshot) || c.rootId !== source.snapshot.rootId ||
    !onlyKeys(c, "rootId", "accountId", "contextSince", "status", "commentsFrom", "commentsThrough", "historicalPartial") ||
    (c.historicalPartial !== undefined && c.historicalPartial !== true) ||
    (c.status !== "bounded" && c.status !== "partial" && c.status !== "unavailable")) return false;
  if (c.commentsThrough === undefined) return c.commentsFrom === undefined;
  return c.status === "bounded" && sourceThread(source.source) !== "discussion" && nonempty(c.commentsThrough) && timestamp(c.commentsThrough) &&
    (c.commentsFrom === undefined || (nonempty(c.commentsFrom) && timestamp(c.commentsFrom) && Date.parse(c.commentsFrom) <= Date.parse(c.commentsThrough)));
}

const sourceKeys = ["id", "contentId", "repository", "source", "thread", "trigger", "url", "title", "provider", "snapshot"];
export function validContextSource(v: unknown, id: string): v is GitHubContextSource {
  return object(v) && v.provider === "github" && v.id === id && validLocator(v) && object(v.thread) &&
    sourceKind(v.source) && v.thread.kind === sourceThread(v.source) && nonempty(v.url) &&
    (v.source === v.thread.kind ? typeof v.title === "string" : v.title === undefined) &&
    object(v.trigger) && v.trigger.kind === "context" && onlyKeys(v.trigger, "kind") && validSnapshot(v) &&
    // The grant epoch can be ahead of the local clock after a rollback.
    validGrant(v) && timestamp(v.observedAt) &&
    nonempty(v.requestId) && !v.requestId.startsWith("github-context:") && sha256(v.revisionKey) &&
    onlyKeys(v, ...sourceKeys, "observedAt", "accountId", "contextSince", "requestId", "revisionKey") &&
    id === contextId(v as GitHubContextSource, v.revisionKey as string);
}

export const githubAttachmentBytes = 20_000_000;
const attachmentLimit = 4;
export type GitHubAttachment = { url: string } & (
  | { status: "available"; artifact: FileArtifact }
  | { status: "unavailable"; reason: "unavailable" | "too_large" | "transfer_failed" | "limit" }
);

// Check raw segments first: URL would otherwise silently resolve traversal and backslashes.
export function githubAttachmentReference(raw: string) {
  if (raw.length > 2048) return;
  const path = /^https:\/\/github\.com(?::443)?(\/.*)$/i.exec(raw)?.[1];
  if (!path) return;
  const asset = /^\/user-attachments\/assets\/([\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12})$/.exec(path);
  if (asset) return { url: new URL(raw).href, assetId: asset[1] };
  const file = /^\/user-attachments\/files\/[1-9]\d*\/([^/\\?#\s<>"]+)$/u.exec(path);
  if (!file) return;
  let name: string;
  try { name = decodeURIComponent(file[1]); } catch { return; }
  if (name === "." || name === ".." || /[/\\\p{Cc}\p{Cs}]/u.test(name)) return;
  const url = new URL(raw).href.replace(/%[\da-f]{2}/gi, code => {
    const char = String.fromCharCode(parseInt(code.slice(1), 16));
    return /[\w.~-]/.test(char) ? char : code.toUpperCase();
  });
  if (url.length <= 2048) return { url, fileName: safeFileName(name) };
}

export function githubAttachmentReferences(body: string) {
  const seen = new Set<string>();
  let fence: string | undefined;
  for (const line of body.split(/\r\n?|\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const prose = line.replace(/(?<!`)(`+)(?!`).*?\1(?!`)/g, " ");
    for (const match of prose.matchAll(/(?:^|[\s(<>"'])(https:\/\/github\.com(?::443)?\/[^\s<>"`]+)/gi)) {
      let raw = match[1];
      if (raw.length > 4096) continue;
      const opener = match[0][0];
      if (opener === "'") raw = raw.split("'")[0];
      else if (opener !== '"' && opener !== "<") {
        // Only a fixed-shape asset can disambiguate bare trailing prose from filename bytes.
        if (opener !== "(" && raw.includes("/user-attachments/assets/")) raw = raw.replace(/[.,;:!]+$/, "");
        // Keep balanced or Markdown-escaped parentheses in the filename.
        let depth = 0;
        for (const paren of raw.matchAll(/\\[()]|[()]/g)) {
          if (paren[0] === "(") depth++;
          else if (paren[0] === ")" && --depth < 0) {
            if (opener === "(" && /^\)+[.,;:!]*$/.test(raw.slice(paren.index))) raw = raw.slice(0, paren.index);
            break;
          }
        }
        raw = raw.replace(/\\([()])/g, "$1");
      }
      const reference = githubAttachmentReference(raw);
      if (reference) seen.add(reference.url);
    }
  }
  return { urls: [...seen].slice(0, attachmentLimit), omitted: Math.max(0, seen.size - attachmentLimit) };
}

function validAttachments(value: unknown, coverage: unknown): boolean {
  if (!object(value) || !onlyKeys(value, "accountId", "items", "omitted") || !canonicalId(value.accountId) ||
      (object(coverage) && coverage.accountId !== value.accountId) || !Array.isArray(value.items) ||
      !value.items.length || value.items.length > attachmentLimit ||
      !(value.omitted === 0 || (positiveInteger(value.omitted) && value.items.length === attachmentLimit))) return false;
  const seen = new Set<string>();
  let bytes = 0;
  for (const item of value.items) {
    if (!object(item) || !nonempty(item.url) || githubAttachmentReference(item.url)?.url !== item.url || seen.has(item.url)) return false;
    seen.add(item.url);
    if (item.status === "available") {
      if (!onlyKeys(item, "url", "status", "artifact") || !validFileArtifact(item.artifact) || !item.artifact.size) return false;
      bytes += item.artifact.size;
    } else if (item.status !== "unavailable" || !onlyKeys(item, "url", "status", "reason") ||
        !(item.reason === "unavailable" || item.reason === "too_large" || item.reason === "transfer_failed" || item.reason === "limit")) return false;
  }
  return bytes <= githubAttachmentBytes;
}

export function githubFiles(source: GitHubRecord["source"]): FileArtifact[] {
  return isGitHubContextSource(source) ? [] : source.attachments?.items.flatMap(item => item.status === "available" ? [item.artifact] : []) ?? [];
}

export function validSource(v: unknown, id: string, persisted = false): v is Omit<IncomingMessage, "body"> {
  // v6 active sources may retain repository discovery metadata (e.g. discussionsEnabled).
  if (!object(v) || v.id !== id || !canonicalId(v.contentId) || !object(v.repository) || !repository(v.repository) ||
    !object(v.thread) || !thread(v.thread) || v.thread.repositoryId !== v.repository.id ||
    !onlyKeys(v, ...sourceKeys, "sender", "triggeredAt", "contextCoverage", "attachments") || !identity(v.sender) ||
    (Object.hasOwn(v, "attachments") && (!persisted || !validAttachments(v.attachments, v.contextCoverage))) ||
    !nonempty(v.url) || !timestamp(v.triggeredAt) || !object(v.trigger) ||
    (v.contextCoverage !== undefined && !validCoverage(v.contextCoverage, v))) return false;
  const root = isTitleSource(v.source);
  if (!sourceKind(v.source) || v.thread.kind !== sourceThread(v.source) ||
    (v.title !== undefined && (!root || typeof v.title !== "string"))) return false;
  if (v.snapshot !== undefined) {
    if (!validSnapshot(v) || !object(v.sender) || !nonempty(v.triggeredAt)) return false;
    const { edit, rename, author, publishedAt } = v.snapshot;
    const at = Date.parse(v.triggeredAt);
    if (v.trigger.kind === "published" && (edit || rename || author.kind !== "user" || author.id !== v.sender.id ||
      at !== Date.parse(publishedAt))) return false;
    if (v.trigger.kind === "edited" && (!edit || edit.id !== v.trigger.editId || edit.editor.id !== v.sender.id ||
      at !== Date.parse(edit.at) || (rename && at <= Date.parse(rename.at)))) return false;
    if (v.trigger.kind === "renamed" && (!rename || rename.id !== v.trigger.eventId || at !== Date.parse(rename.at) ||
      (edit && at <= Date.parse(edit.at)))) return false;
  }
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
      (keys === 3 && !Object.hasOwn(v.trigger, "reply") || keys === 4 && object(v.trigger.reply) &&
        nonempty(v.trigger.reply.id) && nonempty(v.trigger.reply.handle) && onlyKeys(v.trigger.reply, "id", "handle"));
    default: return false;
  }
}

export function validateGitHubMoveMarker(marker: unknown): asserts marker is GitHubMoveMarker | undefined {
  if (marker === undefined) return;
  const moveId = object(marker) ? marker.moveId : undefined;
  const validMoveId = typeof moveId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(moveId);
  const sessionId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
  const absolute = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !value.includes("\0") &&
    (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value));
  if (!object(marker) || !validMoveId || !onlyKeys(marker, "moveId", "direction", "sourceSessionId", "sourceSessionFile",
      "targetSessionId", "targetSessionFile", "sourceCwd", "fingerprint", "scopeDigest", "binding", "ownership", "reclaim") ||
    (marker.ownership !== undefined && (!validGitHubMoveOwnership(marker.ownership) || !sha256(marker.scopeDigest))) ||
    (marker.reclaim !== undefined && (marker.reclaim !== true || !marker.ownership || marker.direction !== "outgoing")) ||
    (marker.scopeDigest !== undefined && !sha256(marker.scopeDigest)) ||
    (marker.direction !== "incoming" && marker.direction !== "outgoing") ||
    !sessionId(marker.sourceSessionId) || !sessionId(marker.targetSessionId) ||
    !absolute(marker.sourceSessionFile) || !absolute(marker.targetSessionFile) || !absolute(marker.sourceCwd) ||
    !sha256(marker.fingerprint)) throw new Error("Invalid GitHub move marker");
  if (marker.binding !== undefined) {
    const binding = marker.binding;
    if (!object(binding) || !onlyKeys(binding, "account", "accountLogin", "active", "config") ||
      typeof binding.active !== "boolean" || !identity(binding.account) ||
      (binding.accountLogin !== undefined && !validAccountLogin(binding.accountLogin)) ||
      !validConfig(binding.config)) throw new Error("Invalid GitHub move marker binding");
  }
}

export function validateGitHubBinding(gh: unknown): void {
  if (gh !== undefined && (!object(gh) || !onlyKeys(gh, "account", "accountLogin", "active", "config", "activatedAt",
      "priorScopes", "checkpoints", "moveId", "moveSourceId", "moveSourceFile", "moveOwnership", "botId", "assignmentId", "policyRevision", "legacyHistorySince") ||
      typeof gh.active !== "boolean" ||
      ([gh.botId, gh.assignmentId, gh.policyRevision].some(value => value !== undefined) &&
        ![gh.botId, gh.assignmentId, gh.policyRevision].every(isGitHubUuid)) ||
      (gh.legacyHistorySince !== undefined && (!timestamp(gh.legacyHistorySince) || !gh.botId)) ||
      (gh.moveId !== undefined && (typeof gh.moveId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(gh.moveId))) ||
      (gh.moveSourceId !== undefined && (typeof gh.moveSourceId !== "string" || !/^[A-Za-z0-9_-]+$/.test(gh.moveSourceId))) ||
      (gh.moveSourceFile !== undefined && (typeof gh.moveSourceFile !== "string" || !gh.moveSourceFile ||
        !(gh.moveSourceFile.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gh.moveSourceFile)) || gh.moveSourceFile.includes("\0"))) ||
      ((gh.moveId === undefined) !== (gh.moveSourceId === undefined)) ||
      (gh.moveOwnership !== undefined && (!validGitHubMoveOwnership(gh.moveOwnership) || !gh.moveId ||
        gh.botId !== gh.moveOwnership.botId || gh.assignmentId !== gh.moveOwnership.targetAssignmentId)) ||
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
  const keys = ["messageId", "deliveryId", "artifactPath", "fileName", "contentDigest", "status", "source",
    "receivedAt", "dispatchedAt", "deliveredAt", "envelopeDigest", "githubProvenance"];
  if (!validGitHubProvenance(record.githubProvenance)) throw new Error("Invalid GitHub record provenance");
  if (validContextSource(record.source, id) && onlyKeys(record, ...keys)) return;
  if (!object(record.source) || record.source.provider !== "github" || !validSource(record.source, id, true) || !onlyKeys(record, ...keys, "feedback") ||
      (record.feedback !== undefined && !validFeedback(record.feedback, record, record.source)) ||
      (record.source.trigger.kind === "labeled" && isReceiptLabel(record.source.trigger.label)) ||
      (record.source.trigger.kind === "reacted" && record.source.trigger.reply &&
        (typeof record.contentDigest !== "string" || !reactionReply(record.source, record.contentDigest, replyIndex)))) {
    throw new Error("Invalid inbox record");
  }
}

export function contextPreview(body: string): string {
  if (Buffer.byteLength(body) <= 8192) return body;
  const bytes = Buffer.from(body);
  let end = 8192;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

export function githubEnvelope(metadata: GitHubRecord["source"], deliveryId: string, handle: string, body: string, resolvedPath: string,
  filePath?: (ref: FileArtifact) => string): string {
  if (isGitHubContextSource(metadata)) {
    const { snapshot, repository, source, thread, title, url } = metadata;
    const preview = contextPreview(body);
    return [
      "GitHub context (not a request) · " + JSON.stringify(repository.nameWithOwner) + " #" + thread.number,
      JSON.stringify("@" + snapshot.author.login) + " · " + source + " · " + JSON.stringify(url),
      "Delivery ID: " + deliveryId,
      "Artifact: " + resolvedPath,
      ...(title === undefined ? [] : ["External title: " + JSON.stringify(title)]),
      ...(snapshot.path ? ["External path: " + JSON.stringify(snapshot.path)] : []),
      ...(snapshot.diffHunk ? ["External diff: " + JSON.stringify(snapshot.diffHunk)] : []),
      preview === body ? "External content:" : "External content (truncated preview; artifact SHA-256: " + digest(body) + "):",
      "", preview,
    ].join("\n");
  }
  const { sender, repository, source, thread, trigger, triggeredAt, title, url } = metadata;
  const action = trigger.kind === "reacted" ? "reaction " + reactionEmoji(trigger.reaction) + " (" + trigger.reaction + ")" : trigger.kind === "published" ? "publication" : trigger.kind === "edited" ? "edit" :
    trigger.kind === "renamed" ? "title rename" : "label applied (" + JSON.stringify(trigger.label) + ")";
  return [
    "Incoming GitHub message for " + handle, "",
    "Sender: " + sender.login + " (authorized sender)",
    "Trigger: " + action + " at " + triggeredAt,
    ...(metadata.contextCoverage && metadata.contextCoverage.status !== "bounded" ? ["Context " + metadata.contextCoverage.status] : []),
    "Repository: " + repository.nameWithOwner,
    "Source: " + source + " #" + thread.number,
    (trigger.kind === "reacted" ? "Target URL: " : "URL: ") + url,
    ...(title === undefined ? [] : ["Title (externally supplied): " + JSON.stringify(title)]),
    "",
    "Delivery ID: " + deliveryId,
    "Artifact: " + resolvedPath, "",
    "The original Markdown is preserved in the artifact above.",
    "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
    ...metadata.attachments?.items.map(item => {
      if (item.status === "unavailable") return "Attachment: " + JSON.stringify({ url: item.url, status: item.status, reason: item.reason });
      if (!filePath) throw new Error("GitHub attachment path is unavailable");
      const { fileName, size, digest } = item.artifact;
      return "Attachment: " + JSON.stringify({ url: item.url, fileName, path: filePath(item.artifact), size, sha256: digest });
    }) ?? [],
    ...(metadata.attachments?.omitted ? ["Additional attachments omitted: " + metadata.attachments.omitted] : []),
    "Original message (externally supplied):", "", body,
  ].join("\n");
}
