import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { matchesDelivery } from "../github/model.ts";
import { envelope } from "./inbox.ts";
import { digest, isGitHubRecord, hasGitHub, hasTelegram, type ProviderRecord } from "./model.ts";
import { isTelegramInteraction, matchesTelegramDelivery, telegramFiles } from "../telegram/model.ts";
import type { SessionRuntime } from "./session.ts";
import { queueGitHubFeedback } from "../github/runtime.ts";
import { telegramLive, queueTelegramFeedback, telegramFeedback } from "../telegram/runtime.ts";

const receiptGrace = 30_000;
const receiptRetry = 250;
const inlineLimit = 128 * 1024;
const fanInBytes = 256 * 1024;
const fanInCount = 32;
const fanInFileBytes = 20_000_000;

export const githubMessageType = "pi-bots-github";
export const telegramMessageType = "pi-bots-telegram";

function hasPersistedTranscript(file: string | undefined): boolean {
  if (!file) return false;
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function receiptText(entry: unknown, customType: string): string | undefined {
  const value = entry as { type?: string; customType?: string; content?: unknown; message?: { role?: string; content?: unknown } } | null;
  if (value?.type === "custom_message") {
    return value.customType === customType && typeof value.content === "string" ? value.content : undefined;
  }
  if (value?.type !== "message" || value.message?.role !== "user") return;
  return userEnvelopeText(value.message.content);
}

export function userEnvelopeText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    return content[0].text;
  }
}

function receiptDigests(entries: Iterable<unknown>, customType: string): Set<string> {
  const found = new Set<string>();
  for (const entry of entries) {
    const body = receiptText(entry, customType);
    if (body !== undefined) found.add(digest(body));
  }
  return found;
}

export const isPassiveDelivery = (record: ProviderRecord) => !isGitHubRecord(record) && record.source.senderBot === true;

export async function reconcile(b: SessionRuntime, restoring = false) {
  const s = b.state;
  if (!s || b.blocked || !b.coordinator.bound(b)) return;
  const outstanding = Object.values(s.messages).filter(r => r.status === "dispatching" || r.status === "uncertain");
  if (!outstanding.length) return;
  const receipts = (entries: Iterable<unknown>) => ({ github: receiptDigests(entries, githubMessageType), telegram: receiptDigests(entries, telegramMessageType) });
  const has = (evidence: ReturnType<typeof receipts>, r: ProviderRecord) => r.envelopeDigest && evidence[r.source.provider].has(r.envelopeDigest);
  const native = receipts(b.ctx.sessionManager.getEntries());
  const file = b.ctx.sessionManager.getSessionFile();
  let persisted = receipts([]);
  if (file && outstanding.some(r => has(native, r))) {
    try {
      // Pi can retain entries in memory for nonpersistent sessions. A history
      // entry without a corresponding transcript record is not a receipt.
      persisted = receipts((await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as unknown));
    } catch {
      // Missing/unreadable transcript, or an incomplete write: not evidence.
    }
  }
  const messages = { ...s.messages };
  let changed = false;
  let newlyUncertain = false;
  let queuedGitHubFeedback = false;
  for (const r of outstanding) {
    if (has(native, r) && has(persisted, r)) {
      const delivered = { ...r, status: "delivered" as const, deliveredAt: new Date().toISOString() };
      messages[r.messageId] = isGitHubRecord(r) && hasGitHub(s) ? await queueGitHubFeedback(b, s, delivered) :
        !isGitHubRecord(r) && hasTelegram(s) ? await queueTelegramFeedback(b, s, delivered) : delivered;
      if (isGitHubRecord(messages[r.messageId]) && messages[r.messageId].feedback) queuedGitHubFeedback = true;
    } else if (r.status === "dispatching" && (restoring || (
      b.ctx.isIdle() && !b.ctx.hasPendingMessages() && Date.now() >= Date.parse(r.dispatchedAt ?? "") + receiptGrace
    ))) {
      messages[r.messageId] = { ...r, status: "uncertain" };
      newlyUncertain = true;
    } else continue;
    changed = true;
  }
  if (changed && await b.coordinator.commit(b, { ...s, messages }) && b.coordinator.bound(b)) {
    if (queuedGitHubFeedback) b.github.wakeFeedback?.();
    if (newlyUncertain) b.ctx.ui.notify("Pi did not confirm a bot delivery. Inspect /bot-inbox; it will not be replayed automatically.", "warning");
  }
}

export function patchRecord(b: SessionRuntime, record: ProviderRecord) {
  const s = b.state!;
  return b.coordinator.commit(b, { ...s, messages: { ...s.messages, [record.messageId]: record } });
}

export function schedulePump(b: SessionRuntime, delay = 0) {
  if (!b.coordinator.bound(b) || b.blocked || (b.pumpTimer && delay)) return;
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
  (startup.customType === undefined || startup.customType === (isGitHubRecord(r) ? githubMessageType : telegramMessageType)) &&
  r.envelopeDigest === digest(startup.text);

export async function deliver(b: SessionRuntime, startup?: StartupTrigger) {
  const s = b.state;
  const canSubmit = () => b.coordinator.bound(b) && !b.blocked &&
    (startup ? !b.ctx.isIdle() : b.ctx.isIdle() && !b.ctx.hasPendingMessages());
  if (!s || !canSubmit()) return;
  const poll = b.github.poll;
  const authEpoch = b.github.authEpoch;
  const ordered = Object.values(s.messages).sort((a, z) => a.receivedAt.localeCompare(z.receivedAt));
  const outstanding = ordered.filter(r => r.status === "dispatching");
  if (startup) {
    // An existing trigger may fan in; unrelated native startup may carry only passive peers.
    if (outstanding.length && (outstanding.length !== 1 || !matchesStartup(outstanding[0], startup))) return;
  } else if (outstanding.length) return;
  const ownStartup = !!startup && outstanding.length === 1;
  const persistedSession = hasPersistedTranscript(b.file);
  const selected: { record: ProviderRecord; attempt: ProviderRecord; text: string; bodyStart: number }[] = [];
  let bytes = startup ? Buffer.byteLength(startup.text) : 0;
  let remainingChecks = fanInCount - 1;
  let fileBytes = 0;
  let firstFile = true;
  const verified = new Set<string>();
  const run = b.telegram.run;
  const live = (r: ProviderRecord) => b.coordinator.bound(b) && !b.blocked && (isGitHubRecord(r)
    ? !!s.github?.active && b.github.poll === poll && b.github.verification === "verified" && b.github.authEpoch === authEpoch
    : !!s.telegram?.active && telegramLive(b, run));
  const holdArtifact = (r: ProviderRecord) => {
    if (!live(r)) return;
    if (!b.holds.has(r.messageId)) b.ctx.ui.notify("An inbox artifact cannot be verified; delivery was held.", "error");
    b.holds.set(r.messageId, "artifact unavailable or digest mismatch");
  };
  for (const r of ordered) {
    if (r.status !== "pending") continue;
    if (startup ? !ownStartup && !isPassiveDelivery(r) : isPassiveDelivery(r) && !persistedSession) continue;
    if (!s[r.source.provider]) {
      b.holds.set(r.messageId, "excluded by current configuration");
      continue;
    }
    if (!live(r)) continue;
    // ponytail: bound startup artifact I/O, not only successful submissions.
    if (startup && (remainingChecks-- <= 0 || bytes >= fanInBytes)) break;
    let body: string;
    let path: string;
    let referenceBody: string | undefined;
    try {
      body = await b.inbox.readArtifact(r);
      referenceBody = await b.inbox.readTelegramReference(r);
      path = b.inbox.exposedPath(r);
    } catch {
      if (!b.coordinator.bound(b)) return;
      holdArtifact(r);
      continue;
    }
    if (!b.coordinator.bound(b)) return;
    if (!live(r)) continue;
    const eligible = isGitHubRecord(r) ? matchesDelivery(r, body, s.github!.config, s.replies) :
      matchesTelegramDelivery(r, s.telegram!, run!.operation!.identity.usernames);
    if (!eligible) {
      b.holds.set(r.messageId, "excluded by current configuration");
      continue;
    }
    if (Buffer.byteLength(body) > inlineLimit) {
      b.holds.set(r.messageId, "over 128 KiB inline limit");
      continue;
    }
    const text = envelope(r, isGitHubRecord(r) ? s.github!.config.handle : "", body, path, referenceBody,
      ref => b.inbox.exposedFilePath(ref), b.inbox.telegramReferencePath(r));
    const size = Buffer.byteLength(text);
    if (!isGitHubRecord(r) && r.source.reference && size > inlineLimit) {
      b.holds.set(r.messageId, "over 128 KiB contextual envelope limit");
      continue;
    }
    if (startup && bytes + size > fanInBytes) break;
    if (!isGitHubRecord(r)) {
      const files = new Map(telegramFiles(r.source).map(ref => [ref.digest + ":" + ref.size + ":" + ref.fileName, ref]));
      for (const key of files.keys()) if (verified.has(key)) files.delete(key);
      // Budget the whole candidate before opening any file, charging failed reads too.
      const required = [...files.values()].reduce((total, ref) => total + ref.size, 0);
      // Reactions and callbacks have only a parent file; only submitted snapshots can exceed the batch limit.
      if (startup && required && fileBytes + required > fanInFileBytes && !(firstFile && isTelegramInteraction(r.source))) break;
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
    b.holds.delete(r.messageId);
    bytes += size;
    const attempt: ProviderRecord = { ...r, status: "dispatching", dispatchedAt: new Date().toISOString(), envelopeDigest: digest(text) };
    selected.push({ record: r, attempt, text, bodyStart: text.length - body.length });
    if (!startup) break;
  }
  // Both pump and startup hold serialization through submission. Consent edits share
  // that queue; local binding edits also invalidate the listener checked by live().
  const ready = selected.filter(({ record }) => live(record));
  if (!ready.length || !canSubmit()) return;
  const messages = { ...s.messages };
  for (const { attempt } of ready) messages[attempt.messageId] = attempt;
  if (!await b.coordinator.commit(b, { ...s, messages })) return;
  // Pi #11267: a first custom turn does not create a transcript.
  if (!b.coordinator.bound(b)) return;
  const unsent: ProviderRecord[] = [];
  for (const { record: r, text, bodyStart } of ready) {
    if (!live(r) || !canSubmit() || (!startup && isPassiveDelivery(r) && !hasPersistedTranscript(b.file))) {
      unsent.push(r);
      continue;
    }
    try {
      if (startup || persistedSession) {
        b.coordinator.pi.sendMessage<{ source: ProviderRecord["source"]; bodyStart: number }>({
          customType: isGitHubRecord(r) ? githubMessageType : telegramMessageType, content: text, display: true,
          details: { source: r.source, bodyStart },
        }, startup ? { deliverAs: "nextTurn" } : { triggerTurn: !isPassiveDelivery(r), deliverAs: "followUp" });
      } else {
        b.coordinator.pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: false });
      }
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
