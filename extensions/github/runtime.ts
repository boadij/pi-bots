import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  downloadGitHubAttachment, type GitHubAttachmentBudget,
  Github, GithubDestinationRejected, GithubFeedbackRejected, GithubError, GithubWriteRejected, knownReplyTargets, parseConversationRoot,
  validateReplyBody, type PublishedReply, type ReplyDestination, type ReactionFailure, type ReactionPageRequest,
  type ReactionPageResult, type ScanGroup, type ScanResult, type ContextBudget,
} from "./github.ts";
import {
  SOURCE_KINDS, newContextGrant, githubPolicy, githubEligibleReplies, githubHistoryEligible, githubProvenance, validateHandle, matchingOwnedReply, matchesDelivery, matchesScope,
  matchesThreadScope, sameThread, addressesTarget, receiptLabelName, receptionWindow,
  sameContextScope, validAccountLogin, canonicalRepositoryIds, type FeedbackAction, type BotConfig, type GitHubActiveRecord, type IncomingMessage,
  githubFeedbackDecision, githubFeedbackLimit, githubFeedbackWindow, matchesFeedbackConfig, type FeedbackRecovery,
  isGitHubContext, matchesReception, sameConversation, contextId, snapshotMaterial,
  githubAttachmentBytes, githubAttachmentReferences, type GitHubAttachment,
  type GitHubBinding, type ReplyIntent, type SourceKind,
} from "./model.ts";
import { GitHubContextIndex, type GitHubContextGroup } from "./context.ts";
import { envelope } from "../core/inbox.ts";
import { digest, samePersistedValue, isGitHubRecord, type GitHubState, hasGitHub, type ProviderRecord, ConfigError } from "../core/model.ts";
import type { GitHubSnapshot } from "./accounts.ts";
import type { SettingsDraft } from "../settings.ts";
import type { SessionRuntime, SessionCoordinator } from "../core/session.ts";
import { published, type ReplyFailureReason, WritePreparationError, type ReplyTransaction } from "../core/publication.ts";

const isQuotaError = (error: unknown) => error instanceof GithubError &&
  (error.status === 429 || error.retryAt !== undefined);
const isAuthRejection = (error: unknown) => error instanceof GithubError && error.status === 401 && !isQuotaError(error);

const overlap = 300_000;
const nestedInterval = 300_000;
const reactionBatch = 16;
const feedbackBatch = 4;
const feedbackBackoff = (attempts: number) => attempts === 1 ? 60_000 : 120_000;
const feedbackTime = (at: number) => new Date(Math.min(at, 253402300799999)).toISOString();
const reactionCursorLimit = 10_000;

const groups: [ScanGroup, SourceKind[], boolean][] = [
  ["issues", ["issue", "pull_request"], false],
  ["issue_comments", ["issue_comment", "pull_request_comment"], false],
  ["review_comments", ["review_comment"], false],
  ["reviews", ["review", "review_comment"], true],
  ["discussions", ["discussion", "discussion_comment"], true],
];

function csv(input: string): string[] {
  return [...new Set(input.split(",").map(item => item.trim()).filter(Boolean))];
}

async function resolveConfig(gh: Github, draft: SettingsDraft, signal: AbortSignal) {
  const { handle, sources, writesEnabled } = draft;
  if (handle === undefined) throw new ConfigError("Bot handle is required.");
  validateHandle(handle);
  if (!sources.length || sources.some(kind => !SOURCE_KINDS.includes(kind))) throw new ConfigError("Enable at least one valid source.");
  const pollIntervalSeconds = Number(draft.pollIntervalSeconds);
  if (!/^[0-9]+$/.test(draft.pollIntervalSeconds) || !Number.isSafeInteger(pollIntervalSeconds) || pollIntervalSeconds < 1 || pollIntervalSeconds > 86_400) {
    throw new ConfigError("Poll interval must be a whole number between 1 and 86400.");
  }
  let receiptLabelSuffix = draft.receiptLabelSuffix;
  try { if (receiptLabelName(receiptLabelSuffix) === undefined) receiptLabelSuffix = undefined; }
  catch { throw new ConfigError("Invalid receipt label suffix: the full label must be at most 50 characters and contain no control characters."); }
  const repositories: BotConfig["repositories"] = [];
  const coverage = new Map<string, string>();
  const requested = draft.repositoryNames === undefined ? draft.repositories : csv(draft.repositoryNames).map(nameWithOwner => ({ nameWithOwner, id: undefined }));
  for (const saved of requested) {
    signal.throwIfAborted();
    const checked = await gh.repository(saved.nameWithOwner, signal);
    if (saved.id !== undefined && checked.id !== saved.id) throw new ConfigError("Repository identity changed. Explicitly reselect the repository in /bot.");
    const { id, nameWithOwner } = saved.id === undefined ? checked : saved;
    if (!repositories.some(repo => repo.id === id)) repositories.push({ id, nameWithOwner });
    if (!checked.discussionsEnabled && sources.some(kind => kind === "discussion" || kind === "discussion_comment")) {
      coverage.set(id + ":discussions", nameWithOwner + ": Discussions disabled");
    }
  }
  const authors = draft.authorLogins === undefined ? [...draft.authors] : [];
  for (const login of csv(draft.authorLogins ?? "")) {
    signal.throwIfAborted();
    const author = await gh.author(login, signal);
    if (!authors.some(a => a.id === author.id)) authors.push(author);
  }
  if (!repositories.length || !authors.length) throw new ConfigError("Specify at least one repository and authorized sender.");
  let threads = draft.threads;
  if (draft.threadEdit?.kind === "clear") threads = undefined;
  if (draft.threadEdit?.kind === "replace") {
    threads = [];
    for (const url of draft.threadEdit.urls) {
      const { name, kind, number } = parseConversationRoot(url);
      const repository = repositories.find(repo => repo.nameWithOwner.toLowerCase() === name.toLowerCase());
      if (!repository) throw new ConfigError("Conversation URLs must use an allowed repository.");
      const thread = { repositoryId: repository.id, kind, number };
      if (threads.some(t => sameThread(t, thread))) continue;
      if (!draft.threads?.some(t => sameThread(t, thread))) await gh.verifyThread(repository, thread, signal);
      threads.push(thread);
    }
    if (!threads.length) throw new ConfigError("Specify a thread or explicitly clear the filters.");
  }
  if (threads?.some(t => !repositories.some(repo => repo.id === t.repositoryId))) {
    throw new ConfigError("Replace or clear thread filters for removed repositories.");
  }
  return { config: { handle, sources: [...sources], writesEnabled, pollIntervalSeconds,
    repositories, authors, threads, receiptLabelSuffix }, coverage };
}

type FeedbackReservation = {
  record: GitHubActiveRecord;
  kind: "eyes" | "label";
  action: FeedbackAction;
  priorRecovery?: FeedbackRecovery;
};

function exactFeedbackRecord(messages: GitHubState["messages"], { record, kind, action }: FeedbackReservation) {
  const latest = messages[record.messageId];
  if (latest && isGitHubRecord(latest) && !isGitHubContext(latest) && latest.status === "delivered" && latest.deliveryId === record.deliveryId &&
      latest.feedback?.handle === record.feedback?.handle && latest.feedback?.[kind] === action) return latest;
}

function queuedFeedback(previous: GitHubActiveRecord, { kind, priorRecovery }: FeedbackReservation): GitHubActiveRecord {
  const feedback = previous.feedback!;
  const queued = { status: "queued" as const, ...(priorRecovery ? { recovery: priorRecovery } : {}) };
  return { ...previous, feedback: { ...feedback, [kind]: kind === "eyes" ? queued : { ...queued, name: feedback.label!.name } } };
}

function foldGitHubReservations(b: SessionRuntime, messages: Record<string, ProviderRecord>) {
  const next = { ...messages };
  for (const reservation of b.github.feedbackReservations.values()) {
    const record = exactFeedbackRecord(next, reservation);
    if (record) next[record.messageId] = queuedFeedback(record, reservation);
  }
  return next;
}

// Called after the generation is fenced and the session queue is drained,
// but still under the retiring writer. Only in-memory known-unsent evidence
// may refund a reservation. A process crash cannot refund that budget.
export async function settleGitHubReservations(b: SessionRuntime) {
  if (!b.github.feedbackReservations.size || !b.state || !b.writer || b.blocked) return;
  const writer = b.writer;
  if (!writer.fence()) return;
  const next = { ...b.state, messages: foldGitHubReservations(b, b.state.messages) };
  await b.inbox.saveState(next, () => {
    if (!writer.fence()) throw new ConfigError("GitHub writer changed during retirement.");
  });
  b.state = next;
  b.github.feedbackReservations.clear();
}

type Verification = "unverified" | "verified" | "revalidating";

export type GitHubRuntime = {
  gh: Github;
  poll?: AbortController;
  operation?: { fence(): boolean; close(): Promise<void> };
  closing?: Promise<void>;
  pollTimer?: ReturnType<typeof setTimeout>;
  wakeFeedback?: () => void;
  activation?: AbortController;
  verification: Verification;
  initialVerificationPending: boolean;
  authEpoch: number;
  problem?: { kind: "retrying" | "blocked"; detail: string; label?: string };
  coverage: Map<string, string>;
  reactionCoverage?: { degraded: boolean; detail: string };
  feedbackReservations: Map<string, FeedbackReservation>;
  rejected: Map<string, number>;
  unverifiedPublications: Map<string, number>;
};

export function githubRuntime(gh: Github): GitHubRuntime {
  return {
    gh, verification: "unverified", initialVerificationPending: false, authEpoch: 0,
    coverage: new Map(), rejected: new Map(), unverifiedPublications: new Map(), feedbackReservations: new Map(),
  };
}

export function githubState(b: SessionRuntime): GitHubState | undefined {
  return hasGitHub(b.state) ? b.state : undefined;
}

function invalidateAuth(b: SessionRuntime, poll: GitHubRuntime["poll"], epoch: number): boolean {
  if (!b.coordinator.bound(b) || b.blocked || b.github.poll !== poll || b.github.authEpoch !== epoch) return false;
  b.github.verification = "unverified";
  b.github.authEpoch++;
  return true;
}

// Capture before the first await. Use the same authority and pinned client for
// destination resolution, durable intent (if any), and the remote mutation.
export function captureWrite(coordinator: SessionCoordinator, ctx: ExtensionContext, cancellation?: AbortSignal) {
  const candidate = coordinator.current;
  if (!candidate?.file || candidate.file !== ctx.sessionManager.getSessionFile() || candidate.id !== ctx.sessionManager.getSessionId() ||
      !candidate.state?.github || !candidate.github.poll) return;
  const { file } = candidate;
  const { poll, authEpoch } = candidate.github;
  const { config, account, accountLogin } = candidate.state.github;
  const b: SessionRuntime = candidate;
  const signal = cancellation ? AbortSignal.any([b.life.signal, poll.signal, cancellation]) : poll.signal;
  const sameSession = () => b.coordinator.bound(b) && b.file === file && !b.blocked;
  const sameGeneration = () => sameSession() && githubLive(b) && b.github.poll === poll && b.state?.github?.active &&
    b.state.github.config === config && b.state.github.account === account;
  const authorized = () => Boolean(sameGeneration() && config.writesEnabled && b.github.verification !== "unverified" && b.github.authEpoch === authEpoch);
  const live = () => authorized() && !signal.aborted;
  if (!authorized()) return;
  const assertLive = (destination?: ReplyDestination) => {
    if (cancellation?.aborted) throw new WritePreparationError("cancelled");
    if (!live()) throw new WritePreparationError("authority_changed");
    if (destination && (destination.repository.id !== destination.thread.repositoryId ||
        !matchesThreadScope(destination.thread, config))) throw new WritePreparationError("destination_rejected");
  };
  const fence = () => !signal.aborted && sameGeneration() && invalidateAuth(b, poll, authEpoch);
  // Polling can recover at the fenced epoch while credential lookup is pending.
  const ownsFence = () => sameGeneration() && !signal.aborted &&
    b.github.authEpoch === authEpoch + 1 && b.github.verification === "unverified";
  async function checkCredential(gh: Github, destination?: ReplyDestination) {
    assertLive(destination);
    let fencedHere = false;
    const fenceHere = () => { if (fence()) fencedHere = true; };
    let result;
    try { result = await gh.recheck(account, signal, fenceHere); }
    catch (error) {
      const changed = fencedHere || isAuthRejection(error);
      fenceHere();
      if (isAuthRejection(error) && fencedHere && ownsFence()) await pauseAuth(b);
      if (changed && !isQuotaError(error)) throw new WritePreparationError("authority_changed");
      throw error;
    }
    if (result !== "same") {
      fenceHere();
      if (result === "changed" && fencedHere && ownsFence()) await pauseAuth(b);
      throw new WritePreparationError("authority_changed");
    }
    assertLive(destination);
  }
  async function verifyCredential<T>(check: () => Promise<T>): Promise<T> {
    try { return await check(); }
    catch (error) {
      const rejected = isAuthRejection(error);
      if (fence() && rejected) await pauseAuth(b);
      if (rejected) throw new WritePreparationError("authority_changed");
      throw error;
    }
  }
  async function pin(verifiedClient?: Github) {
    assertLive();
    if (verifiedClient) return verifiedClient; // Only the poll's already account-checked pin.
    const gh = await verifyCredential(() => b.github.gh.pin(signal, accountLogin));
    assertLive();
    const identity = await verifyCredential(() => gh.account(signal));
    assertLive();
    if (identity.id !== account.id) {
      if (fence()) await pauseAuth(b);
      throw new WritePreparationError("authority_changed");
    }
    await checkCredential(gh);
    return gh;
  }
  async function rejectAuthentication(error: unknown) {
    if (isAuthRejection(error) && fence()) await pauseAuth(b);
  }
  return { binding: b, config, account, signal, sameSession, live, assertLive, checkCredential, pin, rejectAuthentication };
}

export function githubLive(b: SessionRuntime): boolean {
  if (!b.github.operation?.fence() || b.state?.githubAdoption || !b.state?.github?.active) return false;
  try { return !b.coordinator.githubAccounts().registryLock(); }
  catch { return false; }
}

export function stopPoll(b: SessionRuntime) {
  const operation = b.github.operation;
  b.github.operation = undefined;
  if (operation) b.github.closing = operation.close().catch(() => {
    b.github.problem = { kind: "blocked", label: "registry hold",
      detail: "GitHub operation lock cleanup failed. Inspect /bot-status and reopen only after verifying ownership." };
  });
  b.github.verification = "unverified";
  b.github.reactionCoverage = undefined;
  b.github.poll?.abort();
  b.github.poll = undefined;
  if (b.github.problem?.kind === "retrying") b.github.problem = undefined;
  clearTimeout(b.github.pollTimer);
  b.github.pollTimer = undefined;
  b.github.wakeFeedback = undefined;
  b.github.initialVerificationPending = false;
}

export async function publishGitHub(authority: NonNullable<ReturnType<typeof captureWrite>>, toolCallId: string,
  params: { destination: string; body: string }, cancellation: AbortSignal | undefined,
  { reject, reserve, submit }: ReplyTransaction) {
  const { binding: b, config, account, signal } = authority;
  const preparationFailure = (error: unknown): ReplyFailureReason => {
    if (error instanceof WritePreparationError) return error.reason;
    if (error instanceof GithubDestinationRejected) return "destination_rejected";
    if (isQuotaError(error)) return "rate_limited";
    if (isAuthRejection(error)) return "authority_changed";
    if (cancellation?.aborted) return "cancelled";
    return signal.aborted ? "authority_changed" : "verification_failed";
  };
  const { destination: url, body } = params;
  try { validateReplyBody(body, config.handle); }
  catch (error) { return reject("invalid_request", error instanceof GithubWriteRejected ? error.message : undefined); }
  const bodyDigest = digest(body);
  let gh: Github;
  let destination: ReplyDestination;
  try {
    gh = await authority.pin();
    const state = githubState(b)!;
    destination = await gh.resolveReply(url, config.repositories, knownReplyTargets(state, url), signal);
    authority.assertLive(destination);
  } catch (error) {
    // Pin/account errors already went through the credential checks; fence a pinned lookup 401 here.
    await authority.rejectAuthentication(error);
    const reason = preparationFailure(error);
    return reject(reason, reason === "destination_rejected"
      ? "Use a GitHub URL for an allowed issue, pull request or discussion in a configured repository." : undefined);
  }
  const { id, nameWithOwner } = destination.repository;
  const intent: ReplyIntent & { provider: "github" } = { provider: "github", githubProvenance: githubProvenance(githubState(b)!), id: toolCallId, accountId: account.id, handle: config.handle, repository: { id, nameWithOwner },
    thread: destination.thread, destinationId: destination.destinationId, bodyDigest, startedAt: new Date().toISOString(), status: "publishing" };
  const existing = await reserve(b, intent, () => authority.assertLive(destination), preparationFailure);
  if (existing) return existing;
  return submit(b, intent, authority.sameSession, () => authority.checkCredential(gh, destination), () => {
    authority.assertLive(destination);
    return gh.publishReply(destination, body, config.handle, account, signal);
  }, async (error, submitting) => {
    if (error instanceof WritePreparationError || !submitting) return preparationFailure(error);
    await authority.rejectAuthentication(error);
    return error instanceof GithubWriteRejected ? "write_rejected" : undefined;
  }, ({ contentId, url, publishedAt }: PublishedReply) => ({ ...intent, status: "published", contentId, url, publishedAt }),
  (result, registered) => published(result.url, registered, "Local registration failed; reactions may not be routed."),
  release => ({ contentId: release.contentId, source: release.source, repository: intent.repository, thread: intent.thread }));
}

export async function queueGitHubFeedback(b: SessionRuntime, s: GitHubState, record: ProviderRecord): Promise<ProviderRecord> {
  if (!isGitHubRecord(record) || isGitHubContext(record) || !s.github.config.writesEnabled || !record.dispatchedAt || !githubHistoryEligible(s, record.githubProvenance, record.receivedAt)) return record;
  try {
    const body = await b.inbox.readArtifact(record);
    // A receipt proves delivery, not necessarily current feedback authority.
    if (matchesDelivery(record, body, s.github.config, githubEligibleReplies(s)) &&
        record.envelopeDigest === digest(envelope(record, s.github.config.handle, body, b.inbox.exposedPath(record),
          undefined, ref => b.inbox.exposedFilePath(ref)))) {
      const name = record.source.thread.kind === "discussion" ? undefined : receiptLabelName(s.github.config.receiptLabelSuffix);
      return { ...record, feedback: { handle: s.github.config.handle, eyes: { status: "queued" },
        ...(name ? { label: { name, status: "queued" } } : {}) } };
    }
  } catch { /* An unverifiable artifact does not invalidate receipt proof. */ }
  return record;
}

function pauseAuth(b: SessionRuntime, keepCommand?: AbortController) {
  // Fence a pump already waiting for its durable attempt before queuing the pause.
  stopPoll(b);
  if (b.command?.provider === "github" && b.command !== keepCommand) b.command.abort();
  return b.coordinator.serialized(async () => {
    if (hasGitHub(b.state) && await b.coordinator.commit(b, { ...b.state, github: { ...b.state.github, active: false } }) && b.coordinator.bound(b)) {
      const detail = "GitHub authentication changed or expired. Use /bot to revalidate, or /bot to select an account.";
      b.github.problem = { kind: "blocked", label: "authentication required", detail };
      b.ctx.ui.notify(detail, "warning");
      b.coordinator.status(b);
    }
  });
}

export async function startPoll(b: SessionRuntime) {
  stopPoll(b);
  const binding = b.state?.github;
  const poll = new AbortController();
  const { signal } = poll;
  b.github.poll = poll;
  const fence = () => {
    if (!b.coordinator.bound(b) || !b.writer?.fence() || b.blocked || signal.aborted ||
      b.github.poll !== poll || !b.state?.github?.active || !binding ||
      b.state.github.botId !== binding.botId || b.state.github.assignmentId !== binding.assignmentId ||
      b.state.github.policyRevision !== binding.policyRevision || b.state.github.config !== binding.config) {
      throw new ConfigError("GitHub assignment changed.");
    }
  };
  b.github.initialVerificationPending = true;
  b.coordinator.status(b);
  try {
    await b.github.closing;
    fence();
    const operation = await b.coordinator.githubAccounts().open(b.coordinator.githubSnapshot(b), fence, signal);
    try { fence(); }
    catch (error) { await operation.close(); throw error; }
    b.github.operation = operation;
  } catch {
    if (b.github.poll === poll) {
      stopPoll(b);
      b.github.problem = { kind: "blocked", label: "registry hold",
        detail: "GitHub registry, assignment or operation lock could not be verified. Use /bot → GitHub to inspect recovery options, then reopen." };
      b.coordinator.status(b);
    }
    return;
  }
  const boundGeneration = () => b.coordinator.bound(b) && b.github.poll === poll && !signal.aborted && !b.blocked;
  let interrupted = false;
  let authorityFailures = 0;
  const live = () => {
    if (!boundGeneration() || interrupted) return false;
    if (githubLive(b)) return true;
    interrupted = true;
    return false;
  };
  const due = new Map<string, number>();
  let failures = 0;
  let maintenanceDue = 0;
  let feedbackRequested = false;
  let cooldownUntil = 0; // Discovery/reaction backoff, including poll cadence.
  let feedbackCooldownUntil = 0;
  const { config } = githubState(b)!.github;
  const primary = config.pollIntervalSeconds * 1000;
  const discovery = config.repositories.map(repo => ({ repo, entries: groups.flatMap(([group, kinds, nested]) => {
    const sources = kinds.filter(kind => config.sources.includes(kind));
    return sources.length ? [{ group, sources, nested, key: repo.id + ":" + group }] : [];
  }) }));
  const groupDue = (key: string) => due.get(key) ?? 0;
  function otherDeadline() {
    let next = feedbackRequested ? 0 : maintenanceDue;
    for (const { entries } of discovery) for (const { key } of entries) next = Math.min(next, groupDue(key));
    return next;
  }
  let pinned: Github | undefined;
  let pinnedEpoch: number | undefined;
  let reactionsFirst = false;
  let feedbackFirst = true;
  // Insertion order is the round-robin queue. Cursors stay in this generation;
  // only completed sweep starts survive in the inbox.
  type Sweep = { started: number; floor: string; next: { after: string; before: string }; cursors: Set<string>; ids: Set<string> };
  type Work = { due: number; sweep?: Sweep; issue?: ReactionFailure };
  const queue = new Map<string, Work>();

  function queuedTarget(id: string) {
    const target = githubState(b)!.reactionTargets[id];
    return target && matchesScope(target, config) ? target : undefined;
  }

  let syncedTargets: GitHubState["reactionTargets"] | undefined;
  function syncReactionQueue() {
    const targets = githubState(b)!.reactionTargets;
    if (targets === syncedTargets) return;
    syncedTargets = targets;
    const now = Date.now();
    for (const [id, target] of Object.entries(targets)) {
      if (!queue.has(id) && matchesScope(target, config)) {
        queue.set(id, { due: target.checkpointAt ? Date.parse(target.checkpointAt) + primary : now });
      }
    }
  }

  function updateReactionCoverage() {
    let unresolved = 0, unavailable = 0, incomplete = 0, overdue = 0;
    const now = Date.now();
    const diagnostics: string[] = [];
    for (const [id, work] of queue) {
      const target = queuedTarget(id);
      if (!target) continue;
      const { issue } = work;
      const late = (!issue || issue.status === "unresolved") && now - (work.sweep?.started ?? work.due) >= primary;
      if (issue?.status === "unresolved") unresolved++;
      else if (issue?.status === "unavailable") unavailable++;
      else if (issue?.status === "incomplete") incomplete++;
      if (late) overdue++;
      if (!issue && !late) continue;
      const { repository, thread, source, contentId } = target;
      const dueAt = new Date(issue ? Math.max(work.due, cooldownUntil) : work.due);
      const scheduled = Number.isFinite(dueAt.getTime()) ? dueAt.toISOString() : "unknown";
      const cadence = "behind polling cadence";
      const observation = issue
        ? (issue.reason ?? "incomplete response") + (late ? "; " + cadence : "") + "; retry scheduled: " + scheduled
        : cadence + "; scheduled due: " + scheduled;
      diagnostics.push(
        "  " + repository.nameWithOwner + "#" + thread.number + " (" + thread.kind + ", " + source + ") " + contentId,
        "  " + observation,
      );
    }
    const degraded = unavailable > 0 || incomplete > 0 || overdue > 0;
    const summary: string[] = [];
    if (degraded) summary.push("Reaction coverage degraded: " + unavailable + " unavailable, " + incomplete + " incomplete, " + overdue + " behind polling cadence.");
    if (unresolved) summary.push("Reaction targets unresolved: " + unresolved);
    b.github.reactionCoverage = summary.length ? { degraded, detail: [...summary, ...diagnostics].join("\n") } : undefined;
  }

  function wantsContext(message: IncomingMessage) {
    const state = githubState(b);
    return !!state?.github.config.contextSince && live() && b.inbox.canAcceptGitHub(state, message);
  }

  // The pending records themselves are reusable at startup. Remember only the
  // request linking them and the native relations checked in this pinned turn.
  type TurnContext = ContextBudget & {
    seen: Map<string, { requestId: string; relations: Set<string> }>;
    attachments: GitHubAttachmentBudget;
  };

  function attachmentRevision(source: Omit<IncomingMessage, "body">, bodyDigest: string) {
    if (!source.snapshot) return;
    const snapshot = { ...source, snapshot: source.snapshot };
    return contextId(snapshot, snapshotMaterial(snapshot, bodyDigest));
  }

  // ponytail: only new active events drive downloads. Reuse verified native
  // revisions within this batch, never build a URL cache or walk passive links.
  async function acquireAttachments(messages: IncomingMessage[], budget: GitHubAttachmentBudget, authorized: () => boolean) {
    type Item = GitHubAttachment | ({ url: string } & Awaited<ReturnType<typeof downloadGitHubAttachment>>);
    const acquisitions = new Map<string, { items: Item[]; omitted: number }>();
    const state = githubState(b)!;
    const pending = new Map<string, { urls: string[]; omitted: number; revision?: string }>();
    const revisions = new Map<string, { body: string; available: Map<string, Item> }>();
    for (const message of messages) {
      if (pending.has(message.id) || !b.inbox.canAcceptGitHub(state, message)) continue;
      const { urls, omitted } = githubAttachmentReferences(message.body);
      const revision = urls.length && message.snapshot ? attachmentRevision(message, digest(message.body)) : undefined;
      pending.set(message.id, { urls, omitted, revision });
      if (revision) revisions.set(revision, { body: message.body, available: new Map() });
    }
    if (revisions.size) for (const record of Object.values(state.messages)) {
      if (!isGitHubRecord(record) || isGitHubContext(record)) continue;
      const { source } = record;
      if (source.attachments?.accountId !== state.github.account.id) continue;
      const revision = attachmentRevision(source, record.contentDigest);
      const match = revision && revisions.get(revision);
      if (!match || !matchesReception({ ...source, body: match.body }, state.github, githubEligibleReplies(state))) continue;
      // Inbox verifies each persisted artifact before admitting the new request.
      for (const item of source.attachments.items) if (item.status === "available") match.available.set(item.url, item);
    }
    let deadline: AbortSignal | undefined;
    for (const [id, { urls, omitted, revision }] of pending) {
      if (!urls.length) continue;
      deadline ??= AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const available = revision ? revisions.get(revision)?.available : undefined;
      const items: Item[] = [];
      let remaining = githubAttachmentBytes;
      for (const url of urls) {
        if (!authorized()) return acquisitions;
        const prior = available?.get(url);
        if (prior?.status === "available") {
          const size = "artifact" in prior ? prior.artifact.size : prior.bytes.byteLength;
          if (size > remaining || deadline.aborted) items.push({ url, status: "unavailable", reason: "limit" });
          else { remaining -= size; items.push(prior); }
          continue;
        }
        const before = budget.bytes;
        const item = { url, ...await downloadGitHubAttachment(url, budget, remaining, deadline) };
        remaining -= before - budget.bytes;
        items.push(item);
        if (item.status === "available") available?.set(url, item);
      }
      acquisitions.set(id, { items, omitted });
    }
    return acquisitions;
  }

  // Optional I/O never holds the session writer. Both discovery paths recheck the
  // pinned account inside the queue; the inbox revalidates authority and reservations.
  async function admit(operation: Github, recheck: () => Promise<void>, authorized: () => boolean,
    budget: TurnContext, messages: IncomingMessage[], checkpoint: () => Promise<boolean>, hints?: ScanResult["contextHints"]) {
    const groups: GitHubContextGroup[] = [];
    const { contextSince } = config;
    if (!authorized()) return false;
    if (contextSince) {
      const conversations = new Map<string, IncomingMessage[]>();
      for (const action of messages) {
        if (!action.snapshot || !wantsContext(action)) continue;
        const { rootId } = action.snapshot;
        const actions = conversations.get(rootId);
        if (!actions) conversations.set(rootId, [action]);
        else if (sameConversation(actions[0], action)) actions.push(action);
      }
      if (conversations.size) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const state = githubState(b)!;
        const accountId = state.github.account.id;
        let index: GitHubContextIndex | undefined;
        for (const [rootId, actions] of conversations) {
          if (!authorized()) return false;
          const first = actions[0];
          const prior = budget.seen.get(rootId);
          const record = prior && state.messages[prior.requestId];
          const previous = record && isGitHubRecord(record) && !isGitHubContext(record) && sameConversation(record.source, first) &&
            record.source.contextCoverage?.accountId === accountId && record.source.contextCoverage.contextSince === contextSince
            ? record.source.contextCoverage : undefined;
          const relations = new Set(previous ? prior?.relations : undefined);
          const missing = new Set<SourceKind>();
          // Match the transport's 30-node hydration bound. A Discussion comment
          // observed on its own does not prove its reply window was checked.
          const need = (id: string | undefined, source: SourceKind) => {
            if (!id || relations.has(id) || !config.sources.includes(source)) return;
            missing.add(source);
            if (relations.size < 30) relations.add(id);
          };
          for (const { source, snapshot } of actions) {
            need(snapshot?.parentId, source);
            need(snapshot?.reviewId, "review");
          }
          if (previous && !missing.size) {
            // Never replay old candidates or copy a cursor to a later observation.
            groups.push({ candidates: [], coverage: { rootId, accountId, contextSince, status: previous.status } });
            continue;
          }
          if (deadline.aborted || budget.retryAt !== undefined || budget.calls >= 8) {
            groups.push({ candidates: [], coverage: { rootId, status: "unavailable", contextSince, accountId } });
            continue;
          }
          index ??= new GitHubContextIndex(state, messages);
          const before = budget.calls;
          const { candidates, coverage } = await operation.acquireContext(actions, {
            sources: previous ? [...missing] : config.sources, signal: deadline, budget, hints,
            through: index.commentsThrough(rootId), knownRoot: index.knownRoot(rootId),
          });
          // Bound hint-only entries too. At most eight other acquisitions can spend quota.
          if (prior || budget.calls > before || budget.seen.size < 16) {
            for (const candidate of candidates) if (candidate.source === "review" && relations.size < 30) relations.add(candidate.contentId);
            budget.seen.set(rootId, { requestId: first.id, relations });
          }
          const status = previous && previous.status !== "bounded" && coverage.status === "bounded" ? "partial" : coverage.status;
          groups.push({ candidates, coverage: { ...coverage, status, contextSince, accountId } });
        }
      }
    }
    if (!authorized()) return false;
    const acquisitions = await acquireAttachments(messages, budget.attachments, authorized);
    return b.coordinator.serialized(async () => {
      if (!authorized()) return false;
      await recheck();
      if (!authorized()) return false;
      try {
        if (messages.length) await b.inbox.acceptGitHubBatch(githubState(b)!, messages, groups, () => {
          if (!authorized()) throw new Error("GitHub admission fenced");
        }, acquisitions);
      } catch {
        if (authorized()) b.coordinator.failStorage(b);
        return false;
      }
      return authorized() && checkpoint();
    });
  }

  async function pollReactions(operation: Github, recheck: () => Promise<void>, floor: number, authEpoch: number, budget: number, context: TurnContext) {
    const authorized = () => live() && b.github.authEpoch === authEpoch;
    syncReactionQueue();
    const started = Date.now();
    const requests: ReactionPageRequest[] = [];
    for (const [id, work] of queue) {
      const target = queuedTarget(id);
      if (!target || work.due > started) continue;
      if (requests.length && work.sweep) continue;
      const since = Math.max(floor, target.checkpointAt ? Date.parse(target.checkpointAt) - overlap : floor);
      requests.push({ target, floor: work.sweep?.floor ?? new Date(since).toISOString(), ...work.sweep?.next });
      if (work.sweep || requests.length === budget) break;
    }
    if (!requests.length) return 0;
    for (const { target: { contentId } } of requests) {
      const work = queue.get(contentId)!;
      queue.delete(contentId);
      queue.set(contentId, work);
    }
    const retry = (work: Work, issue: ReactionFailure) => {
      work.issue = { status: issue.status, reason: issue.reason };
      work.due = Date.now() + (issue.status === "incomplete" ? Math.max(primary, 60_000) : nestedInterval);
      work.sweep = undefined;
    };
    let results: ReactionPageResult[];
    try {
      results = await operation.reactionPages(requests, signal, !!config.contextSince);
    } catch (error) {
      // Quota applies to the live generation even when this credential was fenced.
      if (live() && isQuotaError(error)) throw error;
      if (!authorized()) return requests.length;
      if (error instanceof GithubError && error.status === 401) throw error;
      await recheck();
      if (!authorized()) return requests.length;
      for (const { target } of requests) retry(queue.get(target.contentId)!, { status: "incomplete", reason: "reaction request failed" });
      return requests.length;
    }
    if (!authorized()) return requests.length;
    const messages: IncomingMessage[] = [];
    const completed: GitHubState["reactionTargets"] = {};
    const advance: (() => void)[] = [];
    for (const [index, { target, floor }] of requests.entries()) {
      const work = queue.get(target.contentId)!;
      const result = results[index];
      if (!result || result.status !== "page") {
        advance.push(() => retry(work, result ?? { status: "incomplete", reason: "incomplete response" }));
        continue;
      }
      const { snapshot, next } = result;
      const pageIds = result.rawIds ?? result.reactions.map(({ id }) => id);
      const sweep = work.sweep;
      const cursors = sweep?.cursors ?? new Set<string>();
      const ids = sweep?.ids ?? new Set<string>();
      if (pageIds.some(id => ids.has(id)) || (next && (cursors.has(next.after) || cursors.size >= reactionCursorLimit))) {
        advance.push(() => retry(work, { status: "incomplete", reason: "invalid continuation" }));
        continue;
      }
      const mentioned = addressesTarget(snapshot, config.handle);
      const reply = !mentioned && snapshot.sender && matchingOwnedReply({ ...snapshot, sender: snapshot.sender }, config, githubEligibleReplies(githubState(b)!));
      if (mentioned || reply) for (const { id, content, createdAt, sender } of result.reactions) {
        messages.push({
          contentId: target.contentId, repository: target.repository, source: target.source, thread: target.thread,
          body: snapshot.body, title: snapshot.title, url: snapshot.url, sender, triggeredAt: createdAt,
          ...(snapshot.snapshot ? { snapshot: snapshot.snapshot } : {}),
          id: "reaction:" + id, trigger: { kind: "reacted", reactionId: id, reaction: content,
            ...(reply ? { reply: { id: reply.id, handle: reply.handle } } : {}) },
        });
      }
      advance.push(() => {
        const sweepStart = sweep?.started ?? started;
        if (next) {
          cursors.add(next.after);
          for (const id of pageIds) ids.add(id);
          work.sweep = { started: sweepStart, floor, next, cursors, ids };
          work.due = started;
        } else {
          completed[target.contentId] = { ...target, checkpointAt: new Date(sweepStart).toISOString() };
          work.sweep = undefined;
          work.due = sweepStart + primary;
        }
        work.issue = undefined;
      });
    }
    const committed = await admit(operation, recheck, authorized, context, messages, async () => {
      for (const update of advance) update();
      const state = githubState(b)!;
      return !Object.keys(completed).length || b.coordinator.commit(b, { ...state,
        reactionTargets: { ...state.reactionTargets, ...completed } });
    });
    if (committed && authorized()) b.coordinator.schedulePump(b);
    return requests.length;
  }

  const feedbackQueue = new Set<string>();
  const ineligibleFeedback = new WeakMap<FeedbackAction, GitHubState["replies"]>();

  function feedbackCandidates() {
    const state = githubState(b);
    const candidates = new Map<string, FeedbackReservation & {
      action: Exclude<FeedbackAction, { status: "applied" }>; due: number;
    }>();
    if (!live() || !state?.github.config.writesEnabled) return candidates;
    const { config, account } = state.github;
    const now = Date.now();
    for (const record of Object.values(state.messages)) {
      if (!isGitHubRecord(record) || isGitHubContext(record)) continue;
      for (const kind of ["eyes", "label"] as const) {
        const action = record.feedback?.[kind];
        if (!action || action.status === "applied" || ineligibleFeedback.get(action) === state.replies || !matchesFeedbackConfig(record, kind, config) ||
          !githubHistoryEligible(state, record.githubProvenance, record.receivedAt) ||
            (action.status === "attempted" && action.accountId !== account.id)) continue;
        const decision = githubFeedbackDecision(action, now, feedbackCooldownUntil);
        if ("due" in decision) candidates.set(kind + ":" + record.messageId, { record, kind, action, due: decision.due });
      }
    }
    return candidates;
  }

  function feedbackDeadline() {
    let next = Infinity;
    for (const candidate of feedbackCandidates().values()) next = Math.min(next, candidate.due);
    return next;
  }

  async function pollFeedback(operation: Github, failureDeadline: (error: unknown) => number) {
    const authority = captureWrite(b.coordinator, b.ctx);
    if (!authority) return;
    const { config, account, signal } = authority;
    const candidates = feedbackCandidates();
    for (const key of feedbackQueue) if (!candidates.has(key)) feedbackQueue.delete(key);
    for (const key of candidates.keys()) feedbackQueue.add(key);
    const batch = [...feedbackQueue].filter(key => candidates.get(key)!.due <= Date.now()).slice(0, feedbackBatch);
    if (!batch.length) return;
    const gh = await authority.pin(operation);
    for (const key of batch) {
      if (!authority.live()) break;
      feedbackQueue.delete(key);
      feedbackQueue.add(key);
      const { record: r, kind, action } = candidates.get(key)!;
      const decision = githubFeedbackDecision(action, Date.now(), feedbackCooldownUntil);
      if (!("due" in decision) || decision.due > Date.now()) continue;
      const reservationKey = kind + ":" + r.deliveryId;
      const exactRecord = (expected: FeedbackAction) =>
        exactFeedbackRecord(b.state?.messages ?? {}, { record: r, kind, action: expected });
      if (!exactRecord(action)) continue;
      const started = Date.now();
      const attempts = (action.recovery?.attempts ?? (action.status === "attempted" ? 1 : 0)) + 1;
      // A legacy attempted action already spent one round, but has no historical clock.
      let firstAttemptAt = action.recovery?.firstAttemptAt ?? (action.status === "queued" ? feedbackTime(started) : undefined);
      const budget = () => ({ attempts, firstAttemptAt: firstAttemptAt ??= feedbackTime(Date.now()) });
      const expired = () => firstAttemptAt !== undefined && Date.now() >= Date.parse(firstAttemptAt) + githubFeedbackWindow;
      const exhausted = (): FeedbackAction => ({ ...action, recovery: { ...budget(), stop: "exhausted" } });
      const recovery = (error?: unknown): FeedbackRecovery => {
        const base = budget();
        if (!isQuotaError(error)) {
          if (error instanceof GithubFeedbackRejected) return { ...base, stop: "rejected" };
          if (error instanceof GithubDestinationRejected || error instanceof WritePreparationError) return { ...base, stop: "unverified" };
          if (attempts === githubFeedbackLimit) return { ...base, stop: "exhausted" };
        }
        const deadline = error === undefined ? 0 : failureDeadline(error);
        return { ...base, retryAt: feedbackTime(Math.max(deadline, Date.now() + feedbackBackoff(attempts))) };
      };
      const update = (expected: FeedbackAction, next: FeedbackAction, mode: "reserve" | "outcome") => b.coordinator.serialized(async () => {
        if (!authority.sameSession() || (mode === "reserve" && !authority.live())) return;
        const latest = exactRecord(expected);
        const feedback = latest?.feedback;
        if (!feedback) return;
        const lapsed = mode === "reserve" && expired();
        const value = lapsed ? exhausted() : next;
        const replacement = kind === "eyes" ? value : { ...value, name: r.feedback!.label!.name };
        const fence = mode === "reserve" ? () => {
          if (!authority.live() || !exactRecord(expected)) throw new ConfigError("GitHub feedback reservation was fenced.");
        } : undefined;
        if (!await b.coordinator.patchRecord(b, { ...latest, feedback: { ...feedback, [kind]: replacement } }, fence) || lapsed) return;
        if (mode === "reserve" && action.status === "queued") {
          b.github.feedbackReservations.set(reservationKey, { record: r, kind, action: replacement, priorRecovery: action.recovery });
        }
        return replacement;
      });
      let attempted: FeedbackAction | undefined;
      let invoked = false;
      let failed = false;
      try {
        const body = await b.inbox.readArtifact(r);
        authority.assertLive();
        const { replies } = githubState(b)!;
        if (!matchesDelivery(r, body, config, githubEligibleReplies(githubState(b)!))) { ineligibleFeedback.set(action, replies); continue; }
        const destination = await gh.verifyTarget(r.source, signal);
        authority.assertLive(destination);
        const labelId = kind === "label" ? await gh.resolveReceiptLabel(destination, r.feedback!.label!.name, signal) : undefined;
        await authority.checkCredential(gh, destination);
        // Every mutation, including a retry, must have a durable reservation.
        attempted = await update(action, { status: "attempted", accountId: account.id, recovery: recovery() }, "reserve");
        if (!attempted) continue;
        await authority.checkCredential(gh, destination);
        authority.assertLive(destination);
        if (!exactRecord(attempted)) continue;
        if (expired()) {
          failed = true;
          await update(attempted, exhausted(), "outcome");
          continue;
        }
        // No await between releasing the known-unsent reservation and invoking.
        if (action.status === "queued") {
          if (b.github.feedbackReservations.get(reservationKey)?.action !== attempted) continue;
          b.github.feedbackReservations.delete(reservationKey);
        }
        invoked = true;
        if (labelId === undefined) await gh.ensureEyes(destination, account, signal);
        else await gh.ensureLabel(destination, labelId, signal);
        if (await update(attempted, { status: "applied", accountId: account.id }, "outcome")) b.coordinator.status(b);
      } catch (error) {
        const quota = isQuotaError(error);
        // A recheck can fence this credential while still reporting a real
        // transport failure. A stopped generation or a passive auth hold is different.
        const passive = isAuthRejection(error) || !live() ||
          (error instanceof WritePreparationError && error.reason !== "destination_rejected");
        if (quota || !passive) {
          failed = true;
          const result = recovery(error);
          await update(attempted ?? action, invoked || action.status === "attempted" ?
            { status: "attempted", accountId: account.id, recovery: result } : { status: "queued", recovery: result }, "outcome");
        }
        // Quota cools this generation even when the credential recheck fenced it.
        if (live() && (quota || (isAuthRejection(error) && authority.live()))) throw error;
      } finally {
        if (attempted && !invoked && !failed && action.status === "attempted") {
          // A fenced retry never changed the original account or proved the earlier write absent.
          if (await update(attempted, action, "outcome")) b.github.wakeFeedback?.();
        }
        if (attempted && !invoked && action.status === "queued") await b.coordinator.serialized(async () => {
          const reservation = b.github.feedbackReservations.get(reservationKey);
          if (!authority.sameSession() || !attempted || !reservation || reservation.action !== attempted) return;
          const latest = exactRecord(attempted);
          if (latest) await b.coordinator.patchRecord(b, queuedFeedback(latest, reservation));
          b.github.feedbackReservations.delete(reservationKey);
        });
      }
    }
  }

  function arm(deadline: number) {
    const wait = Math.min(Math.max(1000, deadline - Date.now()), 2 ** 31 - 1);
    b.github.pollTimer = setTimeout(() => void tick(), wait);
    b.github.pollTimer.unref();
  }

  const nextAfterFailure = () => Math.min(cooldownUntil, feedbackDeadline());

  b.github.wakeFeedback = () => {
    if (!live()) return;
    feedbackRequested = true;
    // Re-arm an idle coordinator, but never start a second concurrent tick.
    if (b.github.pollTimer) {
      clearTimeout(b.github.pollTimer);
      arm(cooldownUntil ? nextAfterFailure() : Date.now());
    }
  };
  async function tick() {
    if (!boundGeneration()) return;
    b.github.pollTimer = undefined;
    interrupted = false;
    try { await pollTurn(); }
    finally {
      if (boundGeneration() && interrupted && !b.github.pollTimer) {
        b.github.verification = "unverified";
        b.github.problem = { kind: "retrying", detail: "GitHub registry authority is temporarily unavailable; retrying." };
        b.coordinator.status(b);
        arm(Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(authorityFailures++, 5)));
      } else if (!interrupted) authorityFailures = 0;
    }
  }

  async function pollTurn() {
    if (!live()) return;
    const discoveryReady = Date.now() >= cooldownUntil;
    if (!discoveryReady && Date.now() < feedbackDeadline()) { arm(nextAfterFailure()); return; }
    syncReactionQueue();
    const { account, accountLogin, activatedAt, priorScopes } = githubState(b)!.github;
    // REST's since is exclusive; admission still applies the inclusive cutoff.
    const scopeFloor = Date.parse(priorScopes?.[0]?.cutoff ?? activatedAt);
    const floor = scopeFloor - 1000;
    // A root that moves ahead of the cursor may reappear only next sweep.
    // Its application can predate the root's newer updated_at (e.g. unlabeling).
    const labelSince = new Date(scopeFloor).toISOString();
    const context: TurnContext = { calls: 0, byConversation: new Map(), seen: new Map(),
      attachments: { attempts: 8, bytes: githubAttachmentBytes } };
    const authEpoch = b.github.authEpoch;
    if (b.github.verification === "verified") b.github.verification = "revalidating";
    const authorized = () => live() && b.github.authEpoch === authEpoch;
    const checkTurn = () => {
      if (live() && !authorized()) throw new GithubError("GitHub credential changed during polling; retrying with the active credential");
      return live();
    };
    let fenced = false;
    const fence = () => {
      if (fenced || !live() || !invalidateAuth(b, poll, authEpoch)) return;
      fenced = true;
      pinned = undefined;
      for (const work of queue.values()) work.sweep = undefined;
    };
    const ownsAuthError = () => live() && b.github.authEpoch === authEpoch + Number(fenced);
    const failureDeadlines = (error: unknown) => {
      const now = Date.now();
      const backoff = now + 15_000 * 2 ** Math.min(failures, 5);
      const provider = Math.max(
        (error instanceof GithubError ? error.retryAt : undefined) ?? 0, context.retryAt ?? 0);
      return {
        // A feedback-only turn does not start a new discovery interval.
        discovery: Math.max(discoveryReady ? now + primary : cooldownUntil, backoff, provider),
        feedback: Math.max(feedbackCooldownUntil, provider || backoff),
        quota: context.retryAt !== undefined || isQuotaError(error),
      };
    };
    let feedbackFailure: ReturnType<typeof failureDeadlines> | undefined;
    try {
      if (pinnedEpoch !== authEpoch) {
        pinned = undefined;
        for (const work of queue.values()) work.sweep = undefined;
      }
      let operation: Github;
      const recheck = async () => {
        try {
          const result = await operation.recheck(account, signal, fence);
          if (result === "changed") throw new GithubError("GitHub account changed during polling", 401);
          if (result === "rotated" || b.github.authEpoch !== authEpoch) {
            throw new GithubError("GitHub credential changed during polling; retrying with the active credential");
          }
        } catch (error) {
          fence();
          throw error;
        }
      };
      try {
        operation = pinned ?? await b.github.gh.pin(signal, accountLogin);
        if (!checkTurn()) return;
        if (pinned) await recheck(); // Check continuity before reusing a credential or cursor.
        if (!checkTurn()) return;
        const identity = await operation.account(signal);
        if (!checkTurn()) return;
        if (identity.id !== account.id) throw new GithubError("GitHub account changed during polling", 401);
        await recheck();
        if (!checkTurn()) return;
      } catch (error) {
        fence();
        throw error;
      }
      pinned = operation;
      pinnedEpoch = authEpoch;
      b.github.verification = "verified";
      if (b.github.initialVerificationPending) {
        b.github.initialVerificationPending = false;
        b.coordinator.status(b);
      }
      b.coordinator.schedulePump(b);
      const maintenance = feedbackRequested || Date.now() >= Math.min(maintenanceDue, feedbackDeadline());
      const runFeedbackFirst = feedbackFirst;
      if (discoveryReady) feedbackFirst = !feedbackFirst;
      // Alternate ordering so a sweep that exhausts this tick's quota does not always go first.
      const runReactionsFirst = reactionsFirst;
      if (discoveryReady) reactionsFirst = !reactionsFirst;
      const maintain = async () => {
        feedbackRequested = false;
        await pollFeedback(operation, error => {
          const deadlines = failureDeadlines(error);
          if (isQuotaError(error)) feedbackFailure = deadlines;
          return deadlines.feedback;
        });
        if (checkTurn() && discoveryReady) maintenanceDue = Date.now() + primary;
      };
      // ponytail: bounded serial reaction slices; long discovery sweeps may delay coverage.
      let budget = discoveryReady ? reactionBatch : 0;
      const respectQuota = () => {
        if (context.retryAt !== undefined) throw new GithubError("GitHub rate limit", 429, context.retryAt);
      };
      const react = async () => {
        if (!checkTurn()) return false;
        const attempted = await pollReactions(operation, recheck, scopeFloor, authEpoch, budget, context);
        respectQuota();
        budget -= attempted;
        return checkTurn() && attempted > 0;
      };
      if (maintenance && runFeedbackFirst) await maintain();
      if (!checkTurn()) return;
      if (runReactionsFirst && budget > 0) await react();
      if (!checkTurn()) return;
      for (const { repo, entries } of discoveryReady ? discovery : []) {
        const now = Date.now();
        const ready = entries.filter(({ key }) => groupDue(key) <= now);
        if (!ready.length) continue;
        const postponeRepo = () => {
          const retry = Date.now() + Math.max(primary, 60_000);
          for (const { key } of entries) due.set(key, Math.max(groupDue(key), retry));
        };
        let resolved: Awaited<ReturnType<Github["repository"]>>;
        const repoKey = repo.id + ":repository";
        try {
          resolved = await operation.repository(repo.nameWithOwner, signal);
        } catch (error) {
          if (live() && isQuotaError(error)) throw error;
          if (!checkTurn()) return;
          if (error instanceof GithubError && error.status === 401) throw error;
          await recheck();
          if (!checkTurn()) return;
          postponeRepo();
          b.github.coverage.set(repoKey, repo.nameWithOwner + ": repository unavailable");
          b.coordinator.status(b);
          continue;
        }
        if (!checkTurn()) return;
        if (resolved.id !== repo.id) {
          postponeRepo();
          b.github.coverage.set(repoKey, repo.nameWithOwner + ": repository identity no longer matches");
          b.coordinator.status(b);
          continue;
        }
        if (b.github.coverage.delete(repoKey)) b.coordinator.status(b);
        for (const { group, sources, nested, key } of ready) {
          if (!checkTurn()) return;
          if (group === "discussions" && !resolved.discussionsEnabled) {
            due.set(key, Date.now() + nestedInterval);
            b.github.coverage.set(key, repo.nameWithOwner + ": Discussions disabled");
            b.coordinator.status(b);
            continue;
          }
          const started = Date.now();
          const checkpoint = githubState(b)!.github.checkpoints[key];
          const since = nested ? undefined : new Date(Math.max(floor, checkpoint ? Date.parse(checkpoint) - overlap : floor)).toISOString();
          let result: Awaited<ReturnType<Github["scan"]>>;
          try {
            result = await operation.scan(resolved, group, { since, sources, signal, handle: config.handle,
              ...(config.contextSince ? { wantsContext: (action: IncomingMessage) => authorized() && wantsContext(action) } : {}),
              ...(group === "issues" ? { labelSince } : {}) });
          } catch (error) {
            if (live() && isQuotaError(error)) throw error;
            if (!checkTurn()) return;
            if (error instanceof GithubError && error.status === 401) throw error;
            await recheck();
            if (!checkTurn()) return;
            due.set(key, Date.now() + Math.max(nested ? nestedInterval : primary, 60_000));
            b.github.coverage.set(key, repo.nameWithOwner + ": " + group + " unavailable");
            b.coordinator.status(b);
            continue;
          }
          if (!checkTurn()) return;
          const committed = await admit(operation, recheck, authorized, context, result.messages, async () => {
            const state = githubState(b)!;
            const discovered = (result.targets ?? []).filter(target => target.repository.id === resolved.id &&
              sources.includes(target.source) && matchesScope(target, config) && !Object.hasOwn(state.reactionTargets, target.contentId));
            if (nested && !discovered.length) return true;
            return b.coordinator.commit(b, { ...state,
              github: { ...state.github, checkpoints: nested ? state.github.checkpoints : { ...state.github.checkpoints, [key]: result.checkpointAt ?? new Date(started).toISOString() } },
              reactionTargets: discovered.length ? { ...state.reactionTargets, ...Object.fromEntries(discovered.map(target => [target.contentId, target])) } : state.reactionTargets,
            });
          }, result.contextHints);
          if (!checkTurn() || !committed) return;
          due.set(key, nested ? started + nestedInterval : Date.now() + primary);
          b.github.rejected.set(key, result.rejectedEdits);
          b.github.unverifiedPublications.set(key, result.unverifiedPublications ?? 0);
          if (nested && Date.now() - started > nestedInterval) b.github.coverage.set(key, repo.nameWithOwner + ": " + group + " sweep exceeded five minutes");
          else b.github.coverage.delete(key);
          b.coordinator.status(b);
          b.coordinator.schedulePump(b);
          respectQuota();
        }
      }
      if (maintenance && !runFeedbackFirst) await maintain();
      if (!checkTurn()) return;
      while (budget > 0 && (budget === reactionBatch || otherDeadline() > Date.now())) {
        if (!await react()) break;
      }
      if (!checkTurn()) return;
      feedbackCooldownUntil = 0;
      if (discoveryReady) {
        failures = 0;
        cooldownUntil = 0;
        b.github.problem = undefined;
      }
    } catch (error) {
      if (!live()) return;
      // An optional quota response still applies if the mandatory recheck also failed.
      const deadlines = feedbackFailure ?? failureDeadlines(error);
      // A 401 from a superseded epoch follows the ordinary retry path;
      // only the current turn or its own fence may pause this generation.
      if (isAuthRejection(error) && ownsAuthError()) {
        fence();
        await pauseAuth(b);
        return;
      }
      b.github.problem = deadlines.quota
        ? { kind: "retrying", label: "waiting to retry", detail: "GitHub rate limit; waiting to retry." }
        : { kind: "retrying", detail: "GitHub polling failed; incomplete scans will retry from their checkpoint." };
      cooldownUntil = Math.max(cooldownUntil, deadlines.discovery);
      feedbackCooldownUntil = deadlines.feedback;
      failures++;
    }
    if (!live()) return;
    syncReactionQueue();
    updateReactionCoverage();
    b.coordinator.status(b);
    let next = Math.min(otherDeadline(), feedbackDeadline());
    for (const [id, work] of queue) if (queuedTarget(id)) next = Math.min(next, work.due);
    arm(cooldownUntil ? nextAfterFailure() : next);
  }
  void tick();
}

export async function removeGitHub(b: SessionRuntime, signal: AbortSignal) {
  if (!githubState(b) || b.state?.githubSetup) return false;
  const observed = b.coordinator.githubSnapshot(b);
  // Receipt-bearing disconnects settle first under serialization; polling
  // is stopped only once settlement succeeds, so a deferred disconnect
  // leaves the active listener running. No-receipt path fences promptly.
  const receipt = !!b.state?.github?.moveId;
  if (!receipt) { stopPoll(b); b.github.authEpoch++; }
  return b.coordinator.serialized(async () => {
    if (!b.coordinator.bound(b) || b.blocked || signal.aborted || !githubState(b)) return false;
    if (receipt) {
      if (!await b.coordinator.settleGitHubReceipt(b)) {
        throw new ConfigError("GitHub disconnect is deferred until its earlier move cleanup settles; reopen the source session first, then retry.");
      }
      if (signal.aborted || !githubState(b)) return false;
      stopPoll(b);
      b.github.authEpoch++;
    }
    await b.coordinator.reconcile(b);
    if (!b.coordinator.bound(b) || b.blocked || signal.aborted) return false;
    const state = githubState(b)!;
    const messages = foldGitHubReservations(b, state.messages);
    await b.github.closing;
    const accounts = b.coordinator.githubAccounts();
    const snapshot = b.coordinator.githubSnapshot(b);
    if (!samePersistedValue(snapshot.registration, observed.registration) ||
      !samePersistedValue(snapshot.reservation ?? {}, observed.reservation ?? {})) {
      throw new ConfigError("GitHub assignment changed before disconnect.");
    }
    const fence = () => {
      if (!b.coordinator.bound(b) || !b.writer?.fence() || b.blocked || signal.aborted ||
        b.state?.github?.assignmentId !== state.github.assignmentId) throw new ConfigError("GitHub session changed before disconnect.");
    };
    await accounts.release(snapshot, fence, signal);
    if (!await b.coordinator.commit(b, { ...state, github: undefined, messages }, fence)) return false;
    b.github.feedbackReservations.clear();
    b.coordinator.clearProviderDiagnostics(b, "github");
    b.coordinator.status(b);
    return true;
  });
}

export function githubConfiguration(b: SessionRuntime, ctx: ExtensionContext, command: NonNullable<SessionRuntime["command"]>,
  live: () => boolean, guard: () => void) {
  const { signal } = command;
  const pinIdentity = async (accountLogin?: string) => {
    if (accountLogin !== undefined && !validAccountLogin(accountLogin)) throw new ConfigError("Invalid GitHub account login.");
    const operation = await b.github.gh.pin(signal, accountLogin);
    const account = await operation.account(signal);
    guard();
    return { operation, account };
  };
  async function apply(draft: SettingsDraft, quick: boolean, reapply?: GitHubSnapshot) {
    guard();
    const original = githubState(b);
    if (b.state?.githubAdoption || b.state?.githubMove) throw new ConfigError("GitHub recovery is unfinished. Inspect /bot-status and reopen before editing.");
    const accounts = b.coordinator.githubAccounts();
    const observed = reapply ?? (original ? b.coordinator.githubSnapshot(b) : undefined);
    if (reapply && (!original || reapply.registration.botId !== original.github.botId ||
      reapply.reservation?.sessionId !== b.id || reapply.reservation.assignmentId !== original.github.assignmentId ||
      (reapply.reservation.sessionFile !== undefined && reapply.reservation.sessionFile !== b.file) || reapply.lock ||
      !samePersistedValue(accounts.bindingSnapshot(reapply.registration.botId), reapply))) {
      throw new ConfigError("The saved policy cannot be reapplied to this assignment.");
    }
    const requested = draft.botId && draft.botId !== original?.github.botId ? accounts.bindingSnapshot(draft.botId) : undefined;
    if (requested?.reservation) throw new ConfigError("This GitHub bot is assigned. Disconnect it from the source session before connecting here.");
    const fresh = !original || !!requested;
    command.provider = "github";
    const accountLogin = draft.account.kind === "global" ? draft.defaults.defaultAccount : draft.account.kind === "named" ? draft.account.login : undefined;
    const sameLocator = original && original.github.accountLogin?.toLowerCase() === accountLogin?.toLowerCase();
    const oldPoll = b.github.poll;
    const authEpoch = b.github.authEpoch;
    let fenced = false;
    let suspended = false;
    const fence = () => {
      if (!sameLocator || fenced || !live()) return;
      fenced = invalidateAuth(b, oldPoll, authEpoch);
    };
    const ownsFence = (poll: GitHubRuntime["poll"]) => fenced && live() && !b.blocked && b.github.poll === poll &&
      b.github.authEpoch === authEpoch + 1 && b.github.verification === "unverified";
    const rejectCredential = async (result: "changed" | "rotated") => {
      guard();
      if (result === "changed" && ownsFence(oldPoll) && b.state?.github?.active) await pauseAuth(b, command);
      throw new ConfigError(result === "changed" ? "GitHub authentication changed during validation. Select an account and retry." :
        "GitHub credential rotated during validation. Retry the save or activation.");
    };
    b.github.activation = command;
    b.coordinator.status(b);
    try {
      let candidate;
      try { candidate = await pinIdentity(accountLogin); }
      catch (error) {
        fence();
        if (isAuthRejection(error)) {
          if (sameLocator) await rejectCredential("changed");
          throw new ConfigError("Could not verify the selected GitHub credential. Check gh authentication or choose another account.");
        }
        throw error;
      }
      const { operation, account } = candidate;
      if (requested && requested.registration.account.id !== account.id) {
        if (sameLocator && original?.github.account.id !== account.id) fence();
        throw new ConfigError("Saved GitHub credential no longer verifies the same account.");
      }
      if (reapply && (reapply.registration.account.id !== account.id || reapply.registration.accountLogin !== accountLogin)) {
        throw new ConfigError("Saved GitHub credential changed; policy remains held.");
      }
      if (!reapply && !fresh && original && original.github.account.id !== account.id) {
        fence();
        if (!draft.accountEdited) await rejectCredential("changed");
        if (sameLocator) {
          // The old identity is no longer authorized. Keep it fenced while
          // confirmation is open; a successful apply can still stay active.
          if (!ownsFence(oldPoll)) await rejectCredential("changed");
          if (original.github.active) { stopPoll(b); suspended = true; }
          if (!await ctx.ui.confirm("GitHub identity changed", "Replace the saved GitHub identity with the newly verified " + account.login + "?", { signal })) {
            throw new ConfigError("GitHub identity replacement cancelled.");
          }
        }
      }
      guard();
      const recheck = async () => {
        guard();
        try {
          const result = await operation.recheck(account, signal, fence);
          guard();
          if (result !== "same") fence();
          return result;
        } catch (error) {
          fence();
          // Pause outside the serialized queue; fence immediately.
          if (isAuthRejection(error)) return "changed";
          throw error;
        }
      };
      let resolved;
      let proposed = draft;
      if (!original && !requested) {
        proposed = { ...draft, handle: draft.handle ?? draft.defaults.defaultHandle ?? `@${account.login}` };
        if (draft.repositoryNames === undefined && draft.repositories.length === 0) {
          let discovered;
          try { discovered = await operation.discover(signal); }
          catch (error) {
            if (error instanceof GithubError && (error.status === 401 || error.status === 429 || error.retryAt !== undefined)) throw error;
            throw new ConfigError("Unable to discover a GitHub repository. Use /bot to select one explicitly.");
          }
          proposed.repositories = [{ id: discovered.id, nameWithOwner: discovered.nameWithOwner }];
        }
      }
      if (!original && !requested && draft.authorLogins === undefined && !draft.authors.length) {
        // Opening the menu and saving profile preferences do not need a
        // sender lookup. Only a new bot without explicit senders does.
        let sender;
        try { sender = accountLogin === undefined ? account : (await pinIdentity()).account; }
        catch { guard(); throw new ConfigError("Cannot verify a default authorized sender. Choose one explicitly in /bot."); }
        proposed = { ...proposed, authors: [sender] };
      }
      try { resolved = await resolveConfig(operation, proposed, signal); }
      catch (error) {
        if (sameLocator && error instanceof GithubError) {
          // Invalidate a dispatch already waiting on disk before the
          // recheck awaits. The poll must verify again at the new epoch.
          fence();
          // Identical token bytes do not prove GitHub still accepts them.
          if (isAuthRejection(error)) await rejectCredential("changed");
          const result = await recheck();
          if (result !== "same") await rejectCredential(result);
        }
        throw error;
      }
      const config: BotConfig = resolved.config;
      const saved = fresh || reapply ? undefined : original?.github;
      if (draft.contextEnabled) {
        if (saved?.config.contextSince && saved.account.id === account.id && sameContextScope(saved.config, config)) {
          config.contextSince = saved.config.contextSince;
        } else {
          guard();
          if (!ctx.hasUI) throw new ConfigError("Confirm conversation context in /bot.");
          if (!await ctx.ui.confirm("Include conversation context for " + config.handle + " using @" + account.login + "?",
            "When an authorized request arrives, include and retain relevant contributions from the same configured conversation, including other authors' content. Pi Bots uses verified current snapshots, not a reconstruction of the conversation at request time. These may include posts and edits made after the request but before Pi Bots fetches context. These contributions do not authorize requests.", { signal })) {
            throw new ConfigError("Conversation context not confirmed. Turn it off to save without context.");
          }
        }
      }
      // Fence a dispatch already waiting on storage without waiting for its queue slot.
      const beforeQueue = await recheck();
      if (beforeQueue !== "same") return await rejectCredential(beforeQueue);
      guard();
      const result = await b.coordinator.serialized(async () => {
        guard();
        await b.coordinator.reconcile(b);
        const continuity = await recheck();
        if (continuity !== "same") return continuity;
        guard();
        const previous = githubState(b);
        // Never let configuration replace unresolved move evidence.
        if (b.state?.githubMove) throw new ConfigError("An unfinished GitHub move must be resolved first; inspect /bot-status.");
        const identityChanged = !!previous?.github.moveId && (fresh || previous.github.account.id !== account.id ||
          config.handle !== previous.github.config.handle ||
          JSON.stringify(canonicalRepositoryIds(previous.github.config.repositories)) !== JSON.stringify(canonicalRepositoryIds(config.repositories)));
        if (identityChanged && !await b.coordinator.settleGitHubReceipt(b)) {
          throw new ConfigError("GitHub settings change is deferred until its earlier move cleanup settles; reopen the source session first, then retry.");
        }
        if (draft.contextEnabled && !config.contextSince) {
          config.contextSince = newContextGrant(b.state?.messages ?? {}, saved?.config.contextSince);
        }
        if (previous?.github.botId !== original?.github.botId || previous?.github.assignmentId !== original?.github.assignmentId ||
          previous?.github.policyRevision !== original?.github.policyRevision) throw new ConfigError("GitHub assignment changed during validation.");
        const active = quick || (previous?.github.active ?? true);
        const window = receptionWindow(fresh || reapply ? undefined : previous?.github, b.state?.reactionTargets ?? {}, config);
        // Keep historical reply provenance after reconfiguration, not the old scan window.
        if (((fresh || reapply) && b.state) || (previous && previous.github.account.id !== account.id)) {
          window.checkpoints = {};
          window.reactionTargets = Object.fromEntries(Object.entries(b.state?.reactionTargets ?? window.reactionTargets).map(([id, target]) =>
            [id, { ...target, checkpointAt: undefined }]));
        }
        if (observed && !suspended && accounts.bindingSnapshot(observed.registration.botId).lock?.nonce !== observed.lock?.nonce) {
          throw new ConfigError("GitHub operation changed during validation. Reopen /bot and retry.");
        }
        stopPoll(b);
        b.github.authEpoch++;
        // Fold known-unsent attempts from this binding into the config
        // commit before any replacement generation can retry them.
        const messages = foldGitHubReservations(b, b.state?.messages ?? {});
        const { reactionTargets, ...reception } = window;
        await b.github.closing;
        guard();
        if (!await b.coordinator.claimWriter(b)) return;
        const registryFence = () => {
          guard();
          if (!b.writer?.fence() || b.state?.github?.assignmentId !== original?.github.assignmentId) {
            throw new ConfigError("GitHub session writer or previous assignment changed.");
          }
        };
        registryFence();
        const policy = githubPolicy(config);
        const name = draft.displayName?.trim() || (fresh ? requested?.registration.displayName : observed?.registration.displayName) || config.handle;
        const registration = { displayName: name, account, accountLogin, policy };
        if (reapply && !samePersistedValue(reapply.registration.policy, policy)) throw new ConfigError("Saved policy no longer validates unchanged.");
        const before = observed && accounts.bindingSnapshot(observed.registration.botId);
        if (observed && (!before || before.lock || !samePersistedValue(before.reservation ?? {}, observed.reservation ?? {}) ||
          !samePersistedValue(before.registration, observed.registration))) throw new ConfigError("GitHub owner or policy changed during validation.");
        const nextBase = { accountLogin, account, active, config, ...reception };
        let next: GitHubBinding;
        if (fresh) {
          if (requested && (!samePersistedValue(requested.registration.policy, policy) ||
            requested.registration.account.id !== account.id || requested.registration.accountLogin !== accountLogin)) {
            throw new ConfigError("Saved GitHub policy or credential changed. Check the registration before connecting.");
          }
          const target = requested ?? await accounts.createVerified(registration, signal);
          registryFence();
          const prepared = b.state?.githubSetup;
          const assignmentId = prepared?.botId === target.registration.botId && prepared.policyRevision === target.registration.revision ?
            prepared.assignmentId! : randomUUID();
          next = { ...nextBase, botId: target.registration.botId, policyRevision: target.registration.revision, assignmentId };
          if (!await b.coordinator.commit(b, { ...b.coordinator.sessionHistory(b), githubSetup: next }, registryFence)) return;
          const connected = await accounts.claimBinding(target, { sessionId: b.id, sessionFile: b.file, assignmentId }, registryFence, signal, before);
          if (connected.reservation?.assignmentId !== assignmentId) throw new ConfigError("GitHub assignment was not finalized.");
        } else {
          const updated = await accounts.savePolicy(before!, registration, registryFence, signal);
          const current = b.state!.github!;
          next = { ...current, ...nextBase, policyRevision: updated.registration.revision };
        }
        const prove = () => {
          registryFence();
          try {
            const { registration: current, reservation, lock } = accounts.bindingSnapshot(next.botId!);
            if (!lock && !accounts.registryLock() && reservation?.sessionId === b.id && reservation.assignmentId === next.assignmentId &&
              (reservation.sessionFile === undefined || reservation.sessionFile === b.file) && current.revision === next.policyRevision &&
              current.account.id === account.id && current.accountLogin === accountLogin &&
              samePersistedValue(current.policy, policy)) return;
          } catch { /* Missing or damaged registry leaves the projection fenced. */ }
          throw new ConfigError("GitHub registry ownership changed before setup finished.");
        };
        if (!await b.coordinator.commit(b, { ...b.coordinator.sessionHistory(b), github: next, githubSetup: undefined,
          reactionTargets, messages }, prove)) return;
        b.github.feedbackReservations.clear();
        suspended = false;
        if (!live()) return;
        b.coordinator.clearProviderDiagnostics(b, "github");
        b.github.coverage = resolved.coverage;
        b.github.activation = undefined;
        if (active) void startPoll(b);
        b.coordinator.status(b);
        return "saved";
      });
      guard();
      if (result === "changed" || result === "rotated") return await rejectCredential(result);
      if (result !== "saved") throw new ConfigError("Bot configuration was not saved.");
    } finally {
      if (suspended && ownsFence(undefined) && b.state?.github?.active) await pauseAuth(b, command);
      if (b.github.activation === command) b.github.activation = undefined;
      b.coordinator.status(b);
    }
  }
  return { pinIdentity, apply };
}
