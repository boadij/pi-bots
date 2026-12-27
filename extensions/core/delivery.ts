import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { contextPreview, githubEligibleReplies, githubFiles, githubHistoryEligible, isGitHubContext, matchesContext, matchesDelivery, sameConversation, type GitHubContextRecord } from "../github/model.ts";
import { envelope } from "./inbox.ts";
import { matchesSlackDelivery, slackFiles } from "../slack/model.ts";
import { discordFiles, matchesDiscordDelivery } from "../discord/model.ts";
import { digest, isSlackRecord, isDiscordRecord, isTelegramRecord, isGitHubRecord, hasGitHub, hasTelegram, type ProviderRecord } from "./model.ts";
import { isTelegramInteraction, matchesTelegramDelivery, telegramFiles, telegramFeedbackRecords } from "../telegram/model.ts";
import type { SessionRuntime } from "./session.ts";
import { githubLive, queueGitHubFeedback } from "../github/runtime.ts";
import { telegramLive, queueTelegramFeedback, telegramFeedback } from "../telegram/runtime.ts";

const receiptGrace = 30_000;
const receiptRetry = 250;
const inlineLimit = 128 * 1024;
const fanInBytes = 256 * 1024;
const fanInCount = 32;
const fanInFileBytes = 20_000_000;

export const githubMessageType = "pi-bots-github";
export const telegramMessageType = "pi-bots-telegram";
export const discordMessageType = "pi-bots-discord";
export const slackMessageType = "pi-bots-slack";
const messageTypes = { slack: slackMessageType, github: githubMessageType, telegram: telegramMessageType, discord: discordMessageType };
const messageType = (record: ProviderRecord) => messageTypes[record.source.provider];

function hasPersistedTranscript(file: string | undefined): boolean {
  if (!file) return false;
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function userEnvelopeText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    return content[0].text;
  }
}

function receiptDigests(entries: Iterable<unknown>, outstanding: ProviderRecord[]) {
  const wanted = new Map<string, Map<string, ProviderRecord>>();
  for (const r of outstanding) {
    if (!r.envelopeDigest) continue;
    const hashes = wanted.get(messageType(r)) ?? new Map<string, ProviderRecord>();
    hashes.set(r.envelopeDigest, r);
    wanted.set(messageType(r), hashes);
  }
  const found = new Set<ProviderRecord>();
  for (const entry of entries) {
    const value = entry as { type?: string; customType?: string; content?: unknown; message?: { role?: string; content?: unknown } } | null;
    if (value?.type === "custom_message" && value.customType && wanted.has(value.customType) && typeof value.content === "string") {
      const record = wanted.get(value.customType)?.get(digest(value.content));
      if (record) found.add(record);
    } else if (value?.type === "message" && value.message?.role === "user") {
      const body = userEnvelopeText(value.message.content);
      if (body === undefined) continue;
      const hash = digest(body);
      for (const hashes of wanted.values()) {
        const record = hashes.get(hash);
        if (record) found.add(record);
      }
    }
  }
  return found;
}

const githubContext = (r: ProviderRecord): r is GitHubContextRecord => isGitHubRecord(r) && isGitHubContext(r);
export const isPassiveDelivery = (r: ProviderRecord) => isGitHubRecord(r) ? isGitHubContext(r) : r.source.senderBot === true;

export async function reconcile(b: SessionRuntime, restoring = false) {
  const s = b.state;
  if (!s || b.blocked || !b.coordinator.bound(b)) return;
  const outstanding = Object.values(s.messages).filter(r => r.status === "dispatching" || r.status === "uncertain");
  if (!outstanding.length) return;
  const receipts = (entries: Iterable<unknown>) => receiptDigests(entries, outstanding);
  const native = receipts(b.ctx.sessionManager.getEntries());
  const file = b.ctx.sessionManager.getSessionFile();
  let persisted = receipts([]);
  if (file && outstanding.some(r => native.has(r))) {
    try {
      // Pi can retain entries in memory for nonpersistent sessions. A history
      // entry without a corresponding transcript record is not a receipt.
      persisted = receipts((await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown));
    } catch {
      // Missing/unreadable transcript, or an incomplete write: not evidence.
    }
  }
  let messages: typeof s.messages | undefined;
  let newlyUncertain = false;
  let queuedGitHubFeedback = false;
  let queuedDiscordFeedback = false;
  let queuedSlackFeedback = false;
  for (const r of outstanding) {
    if (native.has(r) && persisted.has(r)) {
      const delivered = { ...r, status: "delivered" as const, deliveredAt: new Date().toISOString() };
      let record: ProviderRecord = isGitHubRecord(r) && !isGitHubContext(r) && hasGitHub(s) ? await queueGitHubFeedback(b, s, delivered) :
        isTelegramRecord(r) && hasTelegram(s) ? await queueTelegramFeedback(b, s, delivered) : delivered;
      if (isDiscordRecord(record) && record.source.kind === "message" && s.discord?.active && s.discord.config.writesEnabled &&
        matchesDiscordDelivery(record.source, s.discord.config)) {
        record = { ...record, feedback: { status: "pending" } };
        queuedDiscordFeedback = true;
      } else if (isSlackRecord(record) && record.source.kind === "message" && s.slack?.active && s.slack.config.writesEnabled &&
        matchesSlackDelivery(record.source, s.slack.config)) {
        record = { ...record, feedback: { status: "pending" } };
        queuedSlackFeedback = true;
      }
      (messages ??= { ...s.messages })[r.messageId] = record;
      if (isGitHubRecord(record) && record.feedback) queuedGitHubFeedback = true;
    } else if (r.status === "dispatching" && (restoring || (
      b.ctx.isIdle() && !b.ctx.hasPendingMessages() && Date.now() >= Date.parse(r.dispatchedAt ?? "") + receiptGrace
    ))) {
      (messages ??= { ...s.messages })[r.messageId] = { ...r, status: "uncertain" };
      newlyUncertain = true;
    }
  }
  if (messages && await b.coordinator.commit(b, { ...s, messages }) && b.coordinator.bound(b)) {
    // Native execution and a durable receipt are separate observations. Neither
    // a passive append nor restored history alone should start contextual typing.
    for (const prior of outstanding) {
      const record = messages[prior.messageId];
      if (isDiscordRecord(record) && record.status === "delivered" && !isPassiveDelivery(record) &&
        b.discordExecution?.delete(record.deliveryId)) b.discord?.activity(record);
      if (isSlackRecord(record) && record.status === "delivered" && !isPassiveDelivery(record) &&
        b.slackExecution?.delete(record.deliveryId)) b.slack?.activity(record);
    }
    if (queuedSlackFeedback) b.slack?.wakeFeedback();
    if (queuedDiscordFeedback) b.discord?.wakeFeedback();
    if (queuedGitHubFeedback) b.github.wakeFeedback?.();
    if (newlyUncertain) b.ctx.ui.notify("Pi did not confirm a bot delivery. Inspect /bot-status; it will not be replayed automatically.", "warning");
  }
}

export function patchRecord(b: SessionRuntime, record: ProviderRecord, fence?: () => void) {
  const s = b.state!;
  return b.coordinator.commit(b, { ...s, messages: { ...s.messages, [record.messageId]: record } }, fence);
}

export function schedulePump(b: SessionRuntime, delay = 0) {
  if (!b.coordinator.bound(b) || b.blocked || (b.pumpTimer && delay)) return;
  const records = Object.values(b.state?.messages ?? {});
  if (!b.pumpTimer && !records.some(r => r.status === "pending" || r.status === "dispatching" || r.status === "uncertain") &&
    !telegramFeedbackRecords(records).some(r => r.feedback?.status !== "applied")) {
    // Status also observes Telegram reassignment; skipping delivery must not skip that observation.
    b.coordinator.status(b);
    return;
  }
  clearTimeout(b.pumpTimer);
  b.pumpTimer = setTimeout(() => {
    b.pumpTimer = undefined;
    void b.coordinator.serialized(async () => {
      if (!b.coordinator.bound(b) || b.blocked) return;
      await reconcile(b);
      await deliver(b);
      const feedbackDelay = telegramFeedback(b);
      // Retry only while a submitted receipt can still be within its grace window.
      // Lifecycle events and settlement cover late persistence without an idle poller.
      const remaining = Object.values(b.state?.messages ?? {}).some(r => r.status === "dispatching" &&
        (Date.now() < Date.parse(r.dispatchedAt ?? "") + receiptGrace ||
          (b.ctx.isIdle() && !b.ctx.hasPendingMessages())));
      if (remaining || feedbackDelay !== undefined) schedulePump(b, Math.min(remaining ? receiptRetry : Infinity, feedbackDelay ?? Infinity));
      b.coordinator.status(b);
    });
  }, delay);
  b.pumpTimer.unref();
}

type StartupTrigger = { text: string; customType?: string };
export const matchesStartup = (r: ProviderRecord, startup: StartupTrigger) => r.status === "dispatching" &&
  (startup.customType === undefined || startup.customType === messageType(r)) &&
  r.envelopeDigest === digest(startup.text);

export async function deliver(b: SessionRuntime, startup?: StartupTrigger) {
  const s = b.state;
  const running = () => {
    const signal = b.ctx.signal;
    return !b.ctx.isIdle() && !!signal && !signal.aborted;
  };
  const steering = !startup && running();
  // Standalone compaction and startup are also busy, but not active agent runs.
  const canSubmit = () => b.coordinator.bound(b) && !b.blocked &&
    (startup ? !b.ctx.isIdle() : steering ? running() : b.ctx.isIdle() && !b.ctx.hasPendingMessages());
  if (!s || !canSubmit()) return;
  const poll = b.github.poll;
  const authEpoch = b.github.authEpoch;
  const records = Object.values(s.messages);
  const outstanding = records.filter(r => r.status === "dispatching");
  const trigger = startup ? outstanding.find(r => matchesStartup(r, startup)) : undefined;
  if (startup) {
    // An existing trigger may fan in; unrelated native startup may carry only passive peers.
    // A repeated startup must not take another batch from the same trigger.
    if (outstanding.length && (outstanding.length !== 1 || !trigger)) return;
  } else if (!steering && outstanding.length) return;
  const ordered = records.filter(r => r.status === "pending").sort((a, z) => a.receivedAt.localeCompare(z.receivedAt));
  if (!ordered.length) return;
  const ownStartup = !!trigger;
  const persistedSession = hasPersistedTranscript(b.file);
  const selected: { record: ProviderRecord; attempt: ProviderRecord; text: string; bodyStart: number }[] = [];
  let bytes = startup ? Buffer.byteLength(startup.text) : 0;
  let remainingChecks = fanInCount - 1;
  let fileBytes = 0;
  let firstFile = true;
  const verified = new Set<string>();
  const discord = b.discord;
  const slack = b.slack;
  // A pump holds session serialization. Bound both fast denials and cooldowns.
  // Only denials carry over to a continuation; never reuse positive authority.
  const denied = b.slackDeliveryDenied ?? new Set<string>();
  const allowed = new Set<string>();
  let slackBudget: AbortSignal | undefined;
  let slackChecks = 4;
  let deferredSlack = false;
  const run = b.telegram.run;
  const githubReplies = hasGitHub(s) ? githubEligibleReplies(s) : {};
  const live = (r: ProviderRecord) => b.coordinator.bound(b) && !b.blocked && (isGitHubRecord(r)
    ? !!s.github?.active && githubLive(b) && b.github.poll === poll && b.github.verification === "verified" && b.github.authEpoch === authEpoch
    : isTelegramRecord(r) ? !!s.telegram?.active && telegramLive(b, run)
    : isSlackRecord(r) ? !!s.slack?.active && !!slack && b.slack === slack && slack.live()
    : !!s.discord?.active && !!discord && b.discord === discord && discord.live());
  const holdArtifact = (r: ProviderRecord) => {
    if (!live(r)) return;
    if (!b.holds.has(r.messageId)) b.ctx.ui.notify("An inbox artifact cannot be verified; delivery was held.", "error");
    b.holds.set(r.messageId, "artifact unavailable or digest mismatch");
  };
  // Context enters the work list only behind a verified, participating request.
  const requests = new Map<string, string>();
  const groups = new Map<string, GitHubContextRecord[]>();
  const pending: ProviderRecord[] = [];
  for (const r of ordered.reverse()) {
    if (!githubContext(r)) pending.push(r);
    else if ((ownStartup || steering) && s.github && matchesContext(r.source, s.github)) {
      const root = r.source.snapshot.rootId;
      const group = groups.get(root) ?? [];
      group.push(r);
      groups.set(root, group);
    }
  }
  const includeContext = (r: ProviderRecord) => {
    if (!isGitHubRecord(r) || isGitHubContext(r) || !s.github) return;
    const { snapshot, contextCoverage } = r.source;
    if (!snapshot || !contextCoverage || contextCoverage.accountId !== s.github.account.id ||
        contextCoverage.contextSince !== s.github.config.contextSince) return;
    const group = groups.get(snapshot.rootId);
    if (!group) return;
    groups.delete(snapshot.rootId);
    for (const item of group) if (sameConversation(item.source, r.source)) {
      requests.set(item.messageId, r.messageId);
      pending.push(item);
    }
  };
  // Recheck the trigger's current addressing before taking its group, charging
  // the extra artifact read against the same startup verification budget.
  if (trigger && isGitHubRecord(trigger) && !isGitHubContext(trigger) &&
      trigger.source.snapshot && groups.has(trigger.source.snapshot.rootId)) pending.push(trigger);
  while (pending.length) {
    const r = pending.pop()!;
    // Outside startup, submit one request and its associated context per pump.
    if (!startup && selected.length && !githubContext(r)) break;
    if (startup ? !ownStartup && !isPassiveDelivery(r) : isPassiveDelivery(r) && !persistedSession) continue;
    if (!s[r.source.provider]) {
      b.holds.set(r.messageId, "excluded by current configuration");
      continue;
    }
    if (isGitHubRecord(r) && hasGitHub(s) && !githubHistoryEligible(s, r.githubProvenance, r.receivedAt)) {
      b.holds.set(r.messageId, "GitHub history belongs to another bot or has no verifiable legacy continuity");
      continue;
    }
    if (!live(r)) continue;
    if (isSlackRecord(r)) {
      const { channelId } = r.source.target;
      if (denied.has(channelId)) {
        b.holds.set(r.messageId, "Slack conversation access not verified");
        continue;
      }
      if (!allowed.has(channelId) && (!slackChecks || slackBudget?.aborted)) {
        deferredSlack = true;
        continue;
      }
    }
    // ponytail: bound associated artifact I/O, not only successful submissions.
    const bounded = !!startup || steering && selected.length > 0;
    if (bounded && (remainingChecks-- <= 0 || bytes >= fanInBytes)) break;
    let body: string;
    let path: string;
    let referenceBody: string | undefined;
    try {
      body = await b.inbox.readArtifact(r);
      referenceBody = await b.inbox.readReference(r);
      path = b.inbox.exposedPath(r);
    } catch {
      if (!b.coordinator.bound(b)) return;
      holdArtifact(r);
      continue;
    }
    if (!b.coordinator.bound(b)) return;
    if (!live(r)) continue;
    const eligible = githubContext(r) ? matchesContext(r.source, s.github!) :
      isGitHubRecord(r) ? matchesDelivery(r, body, s.github!.config, githubReplies) :
      isSlackRecord(r) ? matchesSlackDelivery(r.source, s.slack!.config) :
      isDiscordRecord(r) ? matchesDiscordDelivery(r.source, s.discord!.config) :
      matchesTelegramDelivery(r, s.telegram!, run!.operation!.identity.usernames);
    if (!eligible) {
      b.holds.set(r.messageId, "excluded by current configuration");
      continue;
    }
    if (Buffer.byteLength(body) > inlineLimit) {
      b.holds.set(r.messageId, "over 128 KiB inline limit");
      continue;
    }
    if (r === trigger) {
      includeContext(r);
      continue;
    }
    const text = envelope(r, isGitHubRecord(r) ? s.github!.config.handle : "", body, path, referenceBody,
      ref => b.inbox.exposedFilePath(ref), b.inbox.referencePath(r));
    const size = Buffer.byteLength(text);
    if (size > inlineLimit && (isSlackRecord(r) || isDiscordRecord(r) || isTelegramRecord(r) && (r.source.reference || r.source.forwardedFrom))) {
      b.holds.set(r.messageId, "over 128 KiB contextual envelope limit");
      continue;
    }
    if (bounded && bytes + size > fanInBytes) break;
    const refs = isGitHubRecord(r) ? githubFiles(r.source) : isTelegramRecord(r) ? telegramFiles(r.source) :
      isSlackRecord(r) ? slackFiles(r.source) : discordFiles(r.source);
    if (refs.length) {
      const files = new Map(refs.map(ref => [ref.digest + ":" + ref.size + ":" + ref.fileName, ref]));
      for (const key of files.keys()) if (verified.has(key)) files.delete(key);
      // Budget the whole candidate before opening any file, charging failed reads too.
      const required = [...files.values()].reduce((total, ref) => total + ref.size, 0);
      // Reactions and callbacks have only a parent file; only submitted snapshots can exceed the batch limit.
      if (bounded && required && fileBytes + required > fanInFileBytes && !(firstFile && isTelegramRecord(r) && isTelegramInteraction(r.source))) break;
      try {
        for (const [key, ref] of files) {
          firstFile = false;
          fileBytes += ref.size;
          await b.inbox.readFileArtifact(ref, ref.size);
          if (!b.coordinator.bound(b)) return;
          verified.add(key);
        }
      } catch {
        if (!b.coordinator.bound(b)) return;
        holdArtifact(r);
        continue;
      }
    }
    if (isSlackRecord(r)) {
      const { channelId } = r.source.target;
      // Share a check only within this batch. Leave unavailable channels pending
      // for a future wake, without blocking selection of unrelated work.
      if (!allowed.has(channelId)) {
        slackBudget ??= AbortSignal.timeout(5000);
        if (slackBudget.aborted) {
          deferredSlack = true;
          continue;
        }
        slackChecks--;
        const access = await slack!.deliveryAccess(channelId, slackBudget);
        if (!live(r) || !canSubmit()) continue;
        if (!access) {
          denied.add(channelId);
          b.holds.set(r.messageId, "Slack conversation access not verified");
          continue;
        }
        allowed.add(channelId);
      }
    }
    b.holds.delete(r.messageId);
    bytes += size;
    const attempt: ProviderRecord = { ...r, status: "dispatching", dispatchedAt: new Date().toISOString(), envelopeDigest: digest(text) };
    const renderedBody = githubContext(r) ? contextPreview(body) : body;
    selected.push({ record: r, attempt, text, bodyStart: text.length - renderedBody.length });
    if (!startup && !steering) break;
    includeContext(r);
  }
  // Each continuation skips the channels already denied in this sweep. Once
  // no unchecked work remains, only an independent wake retries those holds.
  if (slack && b.slack === slack) {
    b.slackDeliveryDenied = deferredSlack ? denied : undefined;
    if (deferredSlack && slack.live() && canSubmit()) schedulePump(b);
  }
  // Both pump and startup hold serialization through submission. Reception edits share
  // that queue; local binding edits also invalidate the listener checked by live().
  const ready = selected.filter(({ record }) => live(record));
  if (!ready.length || !canSubmit()) return;
  const messages = { ...s.messages };
  for (const { attempt } of ready) messages[attempt.messageId] = attempt;
  if (!await b.coordinator.commit(b, { ...s, messages })) return;
  // Pi #11267: a first custom turn does not create a transcript.
  if (!b.coordinator.bound(b)) return;
  const unsent: ProviderRecord[] = [];
  const participating = new Set([trigger?.messageId]);
  for (const { record: r, text, bodyStart } of ready) {
    if (!live(r) || !canSubmit() || (githubContext(r) && (!b.state?.github || !matchesContext(r.source, b.state.github) ||
        !participating.has(requests.get(r.messageId)!))) || (!startup && isPassiveDelivery(r) && !hasPersistedTranscript(b.file))) {
      unsent.push(r);
      continue;
    }
    try {
      if (startup || persistedSession) {
        b.coordinator.pi.sendMessage<{ source: ProviderRecord["source"]; bodyStart: number }>({
          customType: messageType(r), content: text, display: true,
          details: { source: r.source, bodyStart },
        }, startup ? { deliverAs: "nextTurn" } : isPassiveDelivery(r) ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" });
      } else {
        b.coordinator.pi.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: false });
      }
      participating.add(r.messageId);
    } catch {
      // Even a throwing submission is ambiguous after the durable attempt.
    }
  }
  if (unsent.length && b.coordinator.bound(b)) {
    // Only records for which no submission was attempted may return to pending.
    const latest = b.state!;
    const messages = { ...latest.messages };
    for (const r of unsent) messages[r.messageId] = r;
    await b.coordinator.commit(b, { ...latest, messages });
  }
  schedulePump(b);
}
