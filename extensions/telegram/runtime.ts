import { randomUUID } from "node:crypto";
import { suggestBotName } from "../core/bot-name.ts";
import {
  DisplayNameCoalescer, classifyObservedName, classifyPendingName, displayNameLimits, fitDisplayName,
  invalidateDisplayNameContext, parseDisplayName, referencedDisplayNameVariables, renderDisplayName,
  resolveDisplayNameValues, type NameTargetState, type NamingRecord,
} from "../core/display-name.ts";
import type { DisplayNameCommit, EditorSnapshot, TargetOutcome } from "../settings.ts";
import timers from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Inbox, envelope } from "../core/inbox.ts";
import {
  digest, fileArtifact, hash, isTelegramRecord, samePersistedValue, hasTelegram, type BoundTelegramState, type ProviderRecord,
  type ProviderState, type TelegramState, ConfigError,
} from "../core/model.ts";
import {
  projectTelegramConfig, validTelegramBotConfiguration, validateTelegramBinding, pruneTelegramMetadata, type TelegramBotPolicy, type TelegramBotConfiguration,
  eligibleActivityChat, telegramTypingRoute, applyTelegramMembership, migrateTelegramChat, updateConversationSenders,
  telegramFiles, telegramPeerSince, telegramReceptionExclusion, telegramConversationSnapshot, type TelegramConfig,
  telegramFeedbackWindow, telegramFeedbackRetryAt, telegramFeedbackRecords, type TelegramRecord, knownTelegramMessage,
  matchesTelegramBinding, matchesTelegramDelivery, matchesTelegramReception, observeTelegram,
  resolveTelegramCallback, telegramKeyboardMarkup, type TelegramCallbackInput,
  resolveTelegramDestination, isMessageTarget, telegramEventId, telegramGeneral, telegramReference, type TelegramReply,
  type TelegramDestination, type TelegramSource,
} from "./model.ts";
import {
  TelegramAccounts, TelegramLockCleanupError, TelegramOwnershipError, createTelegramPairing,
  isTelegramPairingControl, matchesTelegramOwner, type TelegramAccount, type RegisteredTelegramAccount,
  type ManagedTelegramSetup, type TelegramOperation, type TelegramOwner, type TelegramReplacement, type TelegramPolicyAuthority as PolicyAuthority,
} from "./accounts.ts";
import {
  TelegramError, normalizeTelegramMessage, telegramLegacyConversationControl, telegramMessageSource,
  documentLimit, photoLimit, validateTelegramUpload, type TelegramUpload, type TelegramAcquisition,
  type TelegramTypingRoute, pollTelegram, selectTelegramPublication, waitTelegramRetry, type TelegramUpdate,
} from "./telegram.ts";
import { editDisplayName, waitForTelegram } from "../settings.ts";
import { generateAvatar } from "./avatar.ts";
import type { SessionRuntime, SessionCoordinator } from "../core/session.ts";
import { prepareLocalFile, published, WritePreparationError, type AttachmentInput, type ReplyTransaction } from "../core/publication.ts";
import { peerLabel, telegramChatLabel, telegramBotLabel } from "../presentation.ts";

export type TelegramRuntime = {
  run?: TelegramRun;
  policyApplying?: boolean;
  activity?: Activity | null;
  typingCooldown?: { botId: string; assignmentId: string; until: number };
  contact?: string;
  feedbackProblems?: Map<string, string>;
  unsupported?: Map<string, number>;
  epoch?: number;
  verificationPending?: boolean;
  movedAssignment?: string;
  movingAssignment?: string;
  problem?: { kind: "retrying" | "blocked"; detail: string; label?: string };
  visibilityWarnings?: { assignmentId: string; group?: boolean; peer?: boolean };
};

type TelegramRun = {
  controller: AbortController;
  operation?: TelegramOperation;
  ownerFile?: string;
  task?: Promise<void>;
  typingTask?: Promise<void>;
  ready?: boolean;
  feedback?: boolean;
  metadataRefresh?: Promise<void>;
  avatarTask?: Promise<void>;
  metadataDue?: Map<string, number>;
  metadataCooldown?: number;
  groupVisibility?: string;
  peerVisibility?: string;
  peerObservation?: Map<string, string>;
  nameSync?: DisplayNameCoalescer;
  nameWarned?: Set<string>;
  nameLock?: Promise<void>;
  uploading?: { id: string; reserved: Promise<void> };
  writes: Map<Promise<unknown>, string | undefined>;
};

export const telegramOwner = (b: SessionRuntime): TelegramOwner => {
  if (!b.state?.telegram) throw new TelegramError("conflict");
  return { sessionId: b.id, sessionFile: b.file, assignmentId: b.state.telegram.config.assignmentId };
};

function sameTelegramAuthorization(a: TelegramState["telegram"]["config"], b: TelegramState["telegram"]["config"]) {
  return samePersistedValue({ ...a, metadata: undefined }, { ...b, metadata: undefined });
}

const telegramOwns = (b: SessionRuntime, run: TelegramRun | undefined) => Boolean(run && b.telegram.run === run && b.coordinator.bound(b) &&
  !b.blocked && !run.controller.signal.aborted && run.operation?.fence());
export const telegramLive = (b: SessionRuntime, run: TelegramRun | undefined) => !!run?.ready && !b.telegram.policyApplying && !!b.state?.telegram?.policyRevision && telegramOwns(b, run);

type TypingCandidate = {
  route: TelegramTypingRoute;
  senderSince: string;
  chatSince: string;
  request?: { id: string; fingerprint: string };
  revoked?: boolean;
};

type Activity = {
  ctx: ExtensionContext;
  run: TelegramRun;
  controller: AbortController;
  started: number;
  botId: string;
  assignmentId: string;
  activatedAt: string;
  policyRevision: string;
  candidates: TypingCandidate[];
  suppressed: Set<string>;
};

function sameSession(b: SessionRuntime, ctx: ExtensionContext) {
  return b.id === ctx.sessionManager.getSessionId() && (!b.file || b.file === ctx.sessionManager.getSessionFile());
}

function activityState(b: SessionRuntime, a: Activity) {
  const state = b.state;
  if (b.telegram.activity !== a || a.controller.signal.aborted || a.ctx.isIdle() || !sameSession(b, a.ctx) ||
      !hasTelegram(state) || !state.telegram.active || state.telegram.activatedAt !== a.activatedAt || state.telegram.policyRevision !== a.policyRevision) return;
  const { config } = state.telegram;
  if (config.writesEnabled && config.botId === a.botId && config.assignmentId === a.assignmentId &&
      telegramLive(b, a.run)) return state;
}

export function beginTelegramActivity(b: SessionRuntime, ctx: ExtensionContext) {
  if (b.telegram.activity !== undefined || !sameSession(b, ctx) || ctx.isIdle() || !b.coordinator.bound(b) || b.blocked) return;
  // Even an ineligible execution must not attach to a new binding on a continuation.
  b.telegram.activity = null;
  const run = b.telegram.run;
  const binding = b.state?.telegram;
  if (!run || run.controller.signal.aborted || !binding?.active || !binding.policyRevision || b.telegram.policyApplying || !binding.config.writesEnabled) return;
  const { botId, assignmentId, activityChatId: chatId, chats, senders } = binding.config;
  const candidates: TypingCandidate[] = [];
  if (chatId && eligibleActivityChat(binding.config, chatId)) {
    candidates.push({ route: { botId, chatId }, senderSince: senders[chatId], chatSince: chats[chatId] });
  }
  b.telegram.activity = { run, ctx, controller: new AbortController(), started: performance.now(), botId, assignmentId,
    activatedAt: binding.activatedAt, policyRevision: binding.policyRevision, candidates, suppressed: new Set() };
  maybeStartTyping(b);
}

export function endTelegramActivity(b: SessionRuntime, ctx: ExtensionContext) {
  if (!sameSession(b, ctx)) return;
  b.telegram.activity?.controller.abort();
  b.telegram.activity = undefined;
}

// Only receipt status, deliveredAt and feedback can advance during this execution.
function attemptFingerprint(r: TelegramRecord) {
  return digest(JSON.stringify([r.messageId, r.deliveryId, r.dispatchedAt, r.envelopeDigest, r.receivedAt,
    r.artifactPath, r.fileName, r.contentDigest, r.source]));
}

export function observeTelegramActivity(b: SessionRuntime, ctx: ExtensionContext, text: string) {
  const a = b.telegram.activity;
  if (!a || !sameSession(b, ctx) || ctx.isIdle()) return;
  const state = activityState(b, a);
  // One fan-in worth of distinct requests per execution, including revoked evidence, plus the operator.
  if (!state || a.candidates.filter(c => c.request).length >= 32) return;
  const envelopeDigest = digest(text);
  const matches = Object.values(state.messages).filter(r => r.status === "dispatching" && isTelegramRecord(r) && r.envelopeDigest === envelopeDigest);
  const r = matches[0];
  const { identity } = a.run.operation!;
  if (matches.length !== 1 || !isTelegramRecord(r) || a.candidates.some(c => c.request?.id === r.messageId) ||
      !matchesTelegramDelivery(r, state.telegram, identity.usernames)) return;
  const route = telegramTypingRoute(state, r.source, identity.hasTopicsEnabled);
  if (!route) return;
  const { chats, senders } = state.telegram.config;
  a.candidates.push({ route, senderSince: senders[r.source.senderId], chatSince: chats[route.chatId],
    request: { id: r.messageId, fingerprint: attemptFingerprint(r) } });
  maybeStartTyping(b);
}

function eligibleTyping(state: TelegramState, { identity }: TelegramOperation, c: TypingCandidate) {
  const { config } = state.telegram;
  const { chatId } = c.route;
  if (config.chats[chatId] !== c.chatSince) return false;
  if (!c.request) return !identity.hasTopicsEnabled && config.activityChatId === chatId &&
    eligibleActivityChat(config, chatId) && config.senders[chatId] === c.senderSince;
  const r = state.messages[c.request.id];
  if (!r || !isTelegramRecord(r) || r.status === "discarded" || r.status === "pending" ||
      config.senders[r.source.senderId] !== c.senderSince || attemptFingerprint(r) !== c.request.fingerprint ||
      !matchesTelegramDelivery(r, state.telegram, identity.usernames)) return false;
  const route = telegramTypingRoute(state, r.source, identity.hasTopicsEnabled);
  return route?.chatId === chatId && route.messageThreadId === c.route.messageThreadId;
}

const routeKey = ({ chatId, messageThreadId }: TelegramTypingRoute) => chatId + ":" + (messageThreadId ?? "");
const hasCandidate = (a: Activity) => a.candidates.some(c => !c.revoked && !a.suppressed.has(routeKey(c.route)));

function maybeStartTyping(b: SessionRuntime) {
  const a = b.telegram.activity;
  if (!a || a.run.typingTask || !hasCandidate(a) || !activityState(b, a)) return;
  const task = Promise.resolve().then(() => refreshTyping(b, a)).catch(() => a.controller.abort()).finally(() => {
    if (a.run.typingTask !== task) return;
    a.run.typingTask = undefined;
    // Settlement or a new candidate can race the previous task unwinding.
    if (!a.run.controller.signal.aborted) maybeStartTyping(b);
  });
  a.run.typingTask = task;
}

function deferTyping(b: SessionRuntime, run: TelegramRun, error: TelegramError) {
  const config = b.state?.telegram?.config;
  if (error.kind !== "rate_limited" || !config || !telegramLive(b, run)) return;
  const { botId, assignmentId } = config;
  const prior = b.telegram.typingCooldown;
  const until = performance.now() + (error.retryAfter ?? 60) * 1000;
  if (prior?.botId !== botId || prior.assignmentId !== assignmentId || prior.until < until) {
    b.telegram.typingCooldown = { botId, assignmentId, until };
  }
}

async function refreshTyping(b: SessionRuntime, a: Activity) {
  const { run } = a;
  const operation = run.operation!;
  const signal = AbortSignal.any([a.controller.signal, run.controller.signal]);
  const cooldown = () => {
    const limit = b.telegram.typingCooldown;
    const until = limit?.botId === a.botId && limit.assignmentId === a.assignmentId ? limit.until : 0;
    return Math.max(until - performance.now(), (run.metadataCooldown ?? 0) - Date.now());
  };
  let next = a.started + 1_000;
  while (activityState(b, a) && hasCandidate(a)) {
    const wait = Math.max(next - performance.now(), cooldown());
    if (wait > 0) {
      await timers.setTimeout(Math.min(Math.ceil(wait), 2_000_000_000), undefined, { signal, ref: false });
      continue;
    }
    next = performance.now() + 4_000;
    const sent = new Set<string>();
    for (const c of a.candidates) {
      const key = routeKey(c.route);
      if (c.revoked || a.suppressed.has(key)) continue;
      const state = activityState(b, a);
      if (!state) return;
      if (!eligibleTyping(state, operation, c)) { c.revoked = true; continue; }
      if (sent.has(key)) continue;
      if (cooldown() > 0) break;
      sent.add(key);
      try {
        await operation.client.typing(c.route, signal);
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        if (error.kind === "rate_limited") {
          deferTyping(b, run, error);
          break;
        }
        if (!activityState(b, a)) return;
        if (error.kind === "credential" || error.kind === "conflict") {
          telegramError(b, error);
          run.controller.abort();
          return;
        }
        if (error.kind === "rejected" || error.kind === "invalid_request") a.suppressed.add(key);
      }
    }
    next = Math.max(next, performance.now() + 500);
  }
}

export function telegramWrite(coordinator: SessionCoordinator, ctx: ExtensionContext, cancellation?: AbortSignal) {
  const b = coordinator.current;
  if (!b?.file || b.file !== ctx.sessionManager.getSessionFile() || b.id !== ctx.sessionManager.getSessionId() ||
      !b.state?.telegram?.active || !b.state.telegram.config.writesEnabled || !telegramLive(b, b.telegram.run)) return;
  const run = b.telegram.run!;
  const operation = run.operation!;
  const { config, policyRevision } = b.state.telegram;
  const signal = cancellation ? AbortSignal.any([run.controller.signal, cancellation]) : run.controller.signal;
  const sameSession = () => b.coordinator.bound(b) && !b.blocked;
  const assertLive = (destination: string, target: TelegramDestination) => {
    if (cancellation?.aborted) throw new WritePreparationError("cancelled");
    const state = b.state;
    if (!telegramLive(b, run) || !state?.telegram?.active || state.telegram.policyRevision !== policyRevision || !sameTelegramAuthorization(state.telegram.config, config)) {
      throw new WritePreparationError("authority_changed");
    }
    const resolved = resolveTelegramDestination(state, destination);
    if (!resolved || telegramReference(resolved) !== telegramReference(target)) throw new WritePreparationError("destination_rejected");
  };
  return { b, run, operation, signal, sameSession, assertLive, ctx, assignmentId: config.assignmentId, uploadsEnabled: config.uploadsEnabled };
}

function trackTelegram<T>(run: TelegramRun, work: Promise<T>, publicationId?: string): Promise<T> {
  run.writes.set(work, publicationId);
  const done = () => { run.writes.delete(work); };
  void work.then(done, done);
  return work;
}

function trackAvatar(run: TelegramRun, work: Promise<void>): Promise<void> {
  run.avatarTask = trackTelegram(run, work);
  const done = () => { if (run.avatarTask === work) run.avatarTask = undefined; };
  void work.then(done, done);
  return work;
}

async function applyAvatar(operation: TelegramOperation, handle: string, fence: () => void, signal: AbortSignal) {
  fence();
  let bytes: Buffer;
  try { bytes = generateAvatar(handle); }
  catch { throw new ConfigError("Telegram avatar generation failed. Install Pi Bots dependencies (npm ci in a checkout)."); }
  fence();
  try { await operation.client.setProfilePhoto(bytes, signal); }
  catch (error) {
    if (error instanceof TelegramError && error.definitive) throw error;
    throw new ConfigError("Telegram avatar update unconfirmed. Check the profile before retrying.");
  }
}

function initialAvatar(b: SessionRuntime, accounts: TelegramAccounts, run: TelegramRun, operation: TelegramOperation, fence: () => void) {
  const signal = run.controller.signal;
  void trackAvatar(run, (async () => {
    try {
      fence();
      if (!await accounts.takeAvatarSetup(operation, signal)) return;
      fence();
      if (!await operation.client.hasProfilePhoto(signal)) {
        await applyAvatar(operation, operation.identity.username, fence, signal);
      }
    } catch (error) {
      if (!signal.aborted && b.coordinator.bound(b) && operation.fence()) {
        b.ctx.ui.notify(error instanceof ConfigError ? error.message :
          "Telegram avatar setup skipped. Use Set Pi Bots avatar to try manually.", "warning");
      }
    }
  })());
}

export async function setTelegramAvatar(b: SessionRuntime, expected: BindingSnapshot, signal: AbortSignal) {
  const accounts = b.coordinator.registry();
  const botId = expected.configuration.policy.botId;
  const active = b.state?.telegram?.active;
  const run = b.telegram.run;
  const check = () => {
    if (signal.aborted || !b.coordinator.bound(b) || b.blocked || !b.writer || !hasTelegram(b.state) ||
        b.state.telegram.config.botId !== botId || !b.state.telegram.activatedAt || b.state.telegram.active !== active ||
        !matchesTelegramOwner(expected.reservation, telegramOwner(b))) throw new TelegramError("conflict", true);
    const current = accounts.bindingSnapshot(botId);
    if (current.generation !== expected.generation || !matchesTelegramOwner(current.reservation, telegramOwner(b)) ||
        (run ? !telegramLive(b, run) : !!b.telegram.run)) throw new TelegramError("conflict", true);
  };
  check();
  const apply = async (operation: TelegramOperation, cancel: AbortSignal) => {
    const fence = () => {
      check();
      if (cancel.aborted || !operation.fence()) throw new TelegramError("conflict", true);
    };
    fence();
    const identity = await operation.client.getMe(cancel);
    if (identity.botId !== botId) throw new TelegramError("credential", true);
    await applyAvatar(operation, identity.username, fence, cancel);
  };
  if (run) {
    if (run.avatarTask) throw new ConfigError("Avatar update in progress. Try again shortly.");
    await trackAvatar(run, apply(run.operation!, AbortSignal.any([signal, run.controller.signal])));
  } else {
    if (active) throw new ConfigError("Wait for Telegram verification or pause communication first.");
    const operation = await accounts.open(botId, telegramOwner(b), signal);
    try { await apply(operation, signal); }
    finally { await operation.close(); }
  }
}

export function stopTelegram(b: SessionRuntime) {
  b.telegram.epoch = (b.telegram.epoch ?? 0) + 1;
  b.telegram.activity?.controller.abort();
  b.telegram.run?.controller.abort();
}

export async function settleTelegram(b: SessionRuntime) {
  const run = b.telegram.run;
  stopTelegram(b);
  await run?.task;
}

/** An observed replacement assignment is normal detachment, not a receiver failure. */
export function observeTelegramMove(b: SessionRuntime, { projection = false } = {}): boolean {
  const state = b.state?.telegram;
  if (!state || (b.blocked && !projection) || !b.coordinator.bound(b)) return false;
  const { botId, assignmentId, metadata } = state.config;
  if (b.telegram.movedAssignment === assignmentId) return true;
  try {
    const accounts = b.coordinator.registry();
    const owner = accounts.reservation(botId, { readOnly: b.blocked });
    if (!owner || matchesTelegramOwner(owner, telegramOwner(b))) return false;
    b.telegram.movedAssignment = assignmentId;
    if (b.blocked) return true;
    b.telegram.visibilityWarnings = undefined;
    b.telegram.problem = undefined;
    b.telegram.verificationPending = false;
    stopTelegram(b);
    let name = telegramBotLabel({ ...metadata?.self, botId });
    try {
      const account = accounts.list().find(account => account.botId === botId);
      if (account) name = telegramBotLabel(account);
    } catch { /* Assignment is already verified. */ }
    b.ctx.ui.notify("Telegram: " + name +
      (owner.sessionId === b.id ? " connection replaced." : " moved to another session."), "info");
    return true;
  } catch { return false; }
}

export function telegramError(b: SessionRuntime, error: unknown, kind: "blocked" | "retrying" = "blocked") {
  if (observeTelegramMove(b) && (error instanceof TelegramOwnershipError || error instanceof TelegramError && error.kind === "conflict")) {
    b.coordinator.status(b);
    return;
  }
  const detail = error instanceof TelegramLockCleanupError || error instanceof TelegramOwnershipError ? error.message : error instanceof TelegramError ? error.message + "." :
    error instanceof Error && error.message === "Telegram webhook is active; polling was not started." ? error.message :
      "Telegram operation stopped; check account credentials, reservation and local runtime locks.";
  b.telegram.problem = { kind, detail,
    ...(kind === "retrying" && error instanceof TelegramError && error.kind === "rate_limited" && { label: "waiting to retry" }) };
  b.coordinator.status(b);
}

// ponytail: descriptions refresh once per owned listener lifecycle, not on every turn or message.
function refreshTelegramProfile(b: SessionRuntime, run: TelegramRun, operation: TelegramOperation) {
  const work = (async () => {
    try {
      const { retryAfter, ...descriptions } = await operation.client.getProfileDescriptions(run.controller.signal);
      if (retryAfter !== undefined) run.metadataCooldown = Math.max(run.metadataCooldown ?? 0, Date.now() + retryAfter * 1000);
      if (!Object.keys(descriptions).length) return;
      await b.coordinator.serialized(async () => {
        const latest = b.state;
        if (!telegramLive(b, run) || !hasTelegram(latest) || latest.telegram.config.botId !== operation.identity.botId) return;
        const config = latest.telegram.config;
        const metadata = config.metadata;
        if (!metadata?.self) return;
        const self = { ...metadata.self, ...descriptions };
        if (self.description === "") delete self.description;
        if (self.shortDescription === "") delete self.shortDescription;
        if (samePersistedValue(metadata.self, self)) return;
        await b.coordinator.commit(b, { ...latest, telegram: { ...latest.telegram,
          config: { ...config, metadata: { ...metadata, self } } } });
      });
    } catch { /* Optional metadata does not gate communication. */ }
  })();
  run.metadataRefresh = work;
  void work.then(() => { if (run.metadataRefresh === work) run.metadataRefresh = undefined; });
}

export function refreshTelegramGroup(b: SessionRuntime, chatId: string) {
  const run = b.telegram.run;
  const state = b.state;
  if (!telegramLive(b, run) || !run || run.metadataRefresh || !hasTelegram(state) ||
      !Object.hasOwn(state.telegram.config.chats, chatId) || !chatId.startsWith("-")) return;
  const now = Date.now();
  const due = run.metadataDue ??= new Map();
  if (Math.max(due.get(chatId) ?? 0, run.metadataCooldown ?? 0) > now) return;
  due.set(chatId, now + 300_000);
  const revision = state.telegram.policyRevision;
  const operation = run.operation!;
  const work = (async () => {
    try {
      const { chat, details, retryAfter } = await operation.client.getGroupDetails(chatId, run.controller.signal);
      if (retryAfter !== undefined) run.metadataCooldown = Math.max(run.metadataCooldown ?? 0, Date.now() + retryAfter * 1000);
      await b.coordinator.serialized(async () => {
        const latest = b.state;
        if (!telegramLive(b, run) || !hasTelegram(latest) || latest.telegram.policyRevision !== revision) return;
        const config = latest.telegram.config;
        const previous = config.metadata?.chats[chatId];
        if (!chat && !previous) return;
        const snapshot = telegramConversationSnapshot(latest, chatId, operation.identity.usernames);
        if (details.administratorIds) details.administratorIds = details.administratorIds.filter(id =>
          id === config.botId || snapshot?.observedParticipants.some(p => p.id === id)).sort().slice(0, 64);
        const { observedAt: priorAt, ...priorDetails } = previous?.details ?? {};
        const refreshed = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
        const nextDetails = Object.keys(refreshed).length ? refreshed : priorDetails;
        const at = new Date().toISOString();
        const observed = chat ? observeTelegram(config, { chatId, triggeredAt: at, context: { chat } }) : config;
        const metadata = observed.metadata!;
        const entry = metadata.chats[chatId];
        if (!entry) return;
        const changed = !samePersistedValue(priorDetails, nextDetails);
        const next = { ...observed, metadata: { ...metadata, chats: { ...metadata.chats, [chatId]: {
          ...entry, details: changed ? { ...nextDetails, observedAt: at } : previous?.details,
        } } } };
        if (!changed && priorAt && previous && samePersistedValue({ ...entry, observedAt: previous.observedAt }, previous)) return;
        if (!samePersistedValue(config, next)) await b.coordinator.commit(b, { ...latest, telegram: { ...latest.telegram, config: next } });
      });
    } catch { /* Optional metadata is never required for delivery. */ }
  })();
  run.metadataRefresh = work;
  // Join the existing operation lifecycle; no independent timer or listener.
  void work.then(() => { if (run.metadataRefresh === work) run.metadataRefresh = undefined; });
}

async function admitTelegram(b: SessionRuntime, operation: TelegramOperation, update: TelegramUpdate, fence: () => void, signal: AbortSignal,
  authorizationSaved?: (config: TelegramConfig) => void) {
  if (update.kind === "ignored" || update.kind === "managed_bot" || isTelegramPairingControl(update)) return;
  let callback: TelegramCallbackInput | undefined;
  if (update.kind === "callback") {
    if (!update.candidate) return;
    const { candidate, queryId, updateId, observedAt } = update;
    callback = { ...candidate, queryId, updateId, observedAt,
      context: { ...candidate.context, botUsername: operation.identity.username } };
    const { state, telegram: { run } } = b;
    // Only wait for the matching in-flight publication, never feedback or typing.
    // Admission resolves the registered origin again under serialization.
    if (run?.operation === operation && hasTelegram(state) && resolveTelegramCallback(state, callback) === "pending") {
      const writes = [];
      for (const [work, id] of run.writes) {
        const reply = id && state.replies[id];
        if (reply && reply.provider === "telegram" && reply.status === "publishing" && reply.keyboard &&
            samePersistedValue(telegramKeyboardMarkup(reply)!, candidate.markup)) writes.push(work);
      }
      await Promise.allSettled(writes);
    }
  }
  if (update.kind === "reaction" && b.state?.telegram && b.telegram.run) {
    const locator = { botId: operation.identity.botId, chatId: update.chatId, messageId: update.messageId };
    // A reaction may arrive before the send result is registered. Wait outside
    // the serialized commit boundary; never infer ownership from a pending send.
    if (matchesTelegramReception({ target: locator, senderId: update.senderId, triggeredAt: update.triggeredAt,
      addressing: { kind: "reaction" } }, b.state.telegram, operation.identity.usernames) &&
      !knownTelegramMessage(b.state, locator) && Object.values(b.state.replies).some(reply =>
        reply.provider === "telegram" && reply.status === "publishing" && reply.target.botId === locator.botId &&
        reply.target.chatId === locator.chatId)) await Promise.allSettled(b.telegram.run.writes.keys());
  }
  const admit = (outcome?: TelegramAcquisition) => b.coordinator.serialized(() => b.coordinator.registry().withAuthority(operation, async authority => {
    fence();
    const state = b.state;
    if (!hasTelegram(state) || state.telegram.config.botId !== operation.identity.botId) throw new TelegramError("conflict");
    const saveAuthorization = async (config: TelegramConfig) => {
      if (!await commitTelegramPolicy(b, authority, { ...state, telegram: { ...state.telegram, config } })) throw new TelegramError("held");
      fence();
      authorizationSaved?.(config);
    };
    if (update.kind === "membership") {
      const config = applyTelegramMembership(state.telegram, update);
      if (config === state.telegram.config) return;
      const connected = Object.hasOwn(config.chats, update.chatId);
      const wasConnected = Object.hasOwn(state.telegram.config.chats, update.chatId);
      await saveAuthorization(config);
      if (connected !== wasConnected) {
        if (!connected) {
          b.telegram.feedbackProblems?.delete(update.chatId);
          b.telegram.unsupported?.delete(update.chatId);
          b.telegram.run?.metadataDue?.delete(update.chatId);
        }
        b.ctx.ui.notify("Telegram group " + (connected ? "connected: " + telegramChatLabel(config, update.chatId) :
          "disconnected: " + telegramChatLabel(state.telegram.config, update.chatId)), "info");
      }
      b.coordinator.status(b);
      b.coordinator.schedulePump(b);
      return;
    }
    if (!state.telegram.active) return;
    if (update.kind === "migration") {
      const config = migrateTelegramChat(state.telegram, update);
      if (config === state.telegram.config) return;
      const label = telegramChatLabel(state.telegram.config, update.fromChatId);
      await saveAuthorization(config);
      b.telegram.feedbackProblems?.delete(update.fromChatId);
      b.telegram.unsupported?.delete(update.fromChatId);
      b.telegram.run?.metadataDue?.delete(update.fromChatId);
      b.ctx.ui.notify("Telegram group migrated: " + label + ". Authorization transferred; historical destinations unchanged." +
        (config.conversationReception?.[update.toChatId] ? " Review followed senders in Connected chats." : ""), "info");
      b.coordinator.status(b);
      b.coordinator.schedulePump(b);
      return;
    }
    if (update.kind === "topic") {
      const observation = update.observation;
      if (!Object.hasOwn(state.telegram.config.chats, observation.chatId) ||
        Date.parse(observation.triggeredAt) < Math.max(Date.parse(state.telegram.activatedAt), Date.parse(state.telegram.config.chats[observation.chatId]))) return;
      const config = observeTelegram(state.telegram.config, observation);
      if (!samePersistedValue(config, state.telegram.config)) {
        if (!await b.coordinator.commit(b, { ...state, telegram: { ...state.telegram, config } })) throw new TelegramError("held");
        b.coordinator.status(b);
      }
      return;
    }
    const observePeer = (source: Pick<TelegramSource, "senderBot" | "target" | "triggeredAt"> | undefined, result: string) => {
      if (!source?.senderBot || !Object.hasOwn(state.telegram.config.chats, source.target.chatId) || !b.telegram.run) return;
      const chatId = source.target.chatId;
      if (telegramPeerSince(state.telegram.config, chatId) === undefined) return;
      (b.telegram.run.peerObservation ??= new Map()).set(chatId,
        "message " + source.target.messageId + " at " + source.triggeredAt + ": " + result);
    };
    if (update.kind === "unsupported") {
      const source = telegramMessageSource(operation.identity, update.message);
      observePeer(source, "unsupported publication");
      if (source && source.addressing.kind !== "unaddressed" && matchesTelegramReception(source, state.telegram, operation.identity.usernames)) {
        const chat = source.target.chatId;
        const problems = b.telegram.unsupported ??= new Map();
        if ((problems.get(chat) ?? 0) < source.target.messageId) {
          problems.set(chat, source.target.messageId);
          b.ctx.ui.notify("Unsupported Telegram request in " + telegramChatLabel(state.telegram.config, chat) +
            ". Only complete text, supported rich messages and supported attachments are accepted.", "warning");
        }
      }
      return;
    }
    // A lifecycle fence can throw inside Inbox between local writes. Only
    // actual storage failures should stop the independent GitHub binding.
    let fenced = false;
    const current = () => {
      try { fence(); return true; }
      catch (error) { fenced = true; throw error; }
    };
    try {
      if (update.kind === "callback") {
        if (await b.inbox.acceptTelegramCallback(state, callback!, operation.identity.usernames, current) === "accepted") {
          b.coordinator.schedulePump(b);
        }
        return;
      }
      if (update.kind === "reaction") {
        if (await b.inbox.acceptTelegramReaction(state, operation.identity.botId, {
          ...update, context: { ...update.context, botUsername: operation.identity.username },
        }, operation.identity.usernames) === "accepted") b.coordinator.schedulePump(b);
        return;
      }
      const legacy = telegramLegacyConversationControl(operation.identity, update.message);
      if (legacy !== undefined) {
        const source = telegramMessageSource(operation.identity, update.message);
        // Retired opt-ins never grant access or start inference. Keep the existing
        // withdrawal promise: a verified, current withdrawal only narrows reception.
        if (source && !Object.hasOwn(state.messages, telegramEventId(source.target))) {
          if (!legacy && matchesTelegramBinding(source, state.telegram)) {
            const { chatId } = source.target;
            const policy = state.telegram.config.conversationReception?.[chatId];
            const since = policy?.senders?.[source.senderId];
            const continuous = policy?.withdrawalSince?.[source.senderId];
            if (policy && since && Date.parse(source.triggeredAt) >= Date.parse(continuous ?? since) &&
                (continuous || matchesTelegramReception(source, state.telegram, operation.identity.usernames))) {
              const config = { ...state.telegram.config, conversationReception: {
                ...state.telegram.config.conversationReception,
                [chatId]: updateConversationSenders(policy, Object.keys(policy.senders ?? {}).filter(id => id !== source.senderId), source.triggeredAt),
              } };
              fenced = true; // Registry failures are Telegram-only; commit handles actual inbox failures.
              await saveAuthorization(config);
              b.coordinator.status(b);
              b.coordinator.schedulePump(b);
            }
          }
          return;
        }
      }
      const message = normalizeTelegramMessage(operation.identity, update.message);
      if (message) {
        const result = message.attachment && !outcome
          ? await b.inbox.preflightTelegram(state, message, operation.identity.usernames)
          : await b.inbox.acceptTelegram(state, message, operation.identity.usernames, update.message.topic, outcome, current);
        if (result === "eligible") return message;
        observePeer(message, result === "irrelevant" ?
          telegramReceptionExclusion(message, state.telegram, operation.identity.usernames) ?? result : result);
        if (result === "accepted") {
          b.coordinator.schedulePump(b);
          refreshTelegramGroup(b, message.target.chatId);
        }
      }
    } catch (error) {
      if (!fenced && b.coordinator.bound(b)) b.coordinator.failStorage(b);
      throw error;
    }
  }, signal));
  const request = await admit();
  if (!request?.attachment) return;
  fence();
  // Acquire only the receiving message's primary file. External media is metadata, never a download request.
  const outcome = await operation.client.acquire(request.attachment, !!request.protectedContent, signal, () => {
    fence();
    const binding = b.state?.telegram;
    return !b.telegram.policyApplying && !!binding?.active && matchesTelegramReception(request, binding, operation.identity.usernames);
  });
  fence();
  const retry = outcome && "reason" in outcome ? outcome.retryAfter : undefined;
  const run = b.telegram.run;
  if (retry && run?.operation === operation) run.metadataCooldown = Math.max(run.metadataCooldown ?? 0, Date.now() + retry * 1000);
  // A skipped download repeats preflight. Hold for retry only if the file is still eligible.
  if (await admit(outcome)) throw new TelegramError("held");
  fence();
  if (retry) {
    const error = new TelegramError("rate_limited", false, retry);
    if (run?.operation === operation) telegramError(b, error, "retrying");
    await waitTelegramRetry(signal, 0, error);
    fence();
  }
}

async function readOwnedTelegram(b: SessionRuntime, botId: string, fence: () => void) {
  fence();
  const state = b.state;
  const observed = await b.inbox.peekState();
  fence();
  if (!hasTelegram(state) || !hasTelegram(observed) || observed.telegram.config.botId !== botId ||
      observed.telegram.config.assignmentId !== telegramOwner(b).assignmentId ||
      !samePersistedValue(observed, state)) throw new TelegramError("conflict");
  return state;
}


function telegramNameNotify(b: SessionRuntime, run: TelegramRun, key: string, message: string) {
  if (!telegramLive(b, run)) return;
  run.nameWarned ??= new Set();
  if (run.nameWarned.has(key)) return;
  run.nameWarned.add(key);
  b.ctx.ui.notify(message, "warning");
}

function telegramNameRecord(b: SessionRuntime, run: TelegramRun, botId: string): NamingRecord | undefined {
  const accounts = b.coordinator.registry();
  const status = accounts.nameRecordStatus(botId);
  if (status === "malformed") {
    telegramNameNotify(b, run, "malformed", "Telegram display name settings are unreadable and naming is paused. Messaging is unaffected.");
    return undefined;
  }
  if (status === "absent") return undefined;
  try { return accounts.nameRecord(botId); }
  catch {
    telegramNameNotify(b, run, "malformed", "Telegram display name settings are unreadable and naming is paused. Messaging is unaffected.");
    return undefined;
  }
}

function telegramSessionName(b: SessionRuntime): string | undefined {
  try { return b.ctx.sessionManager.getSessionName(); } catch { return undefined; }
}

async function saveTelegramNameRecord(b: SessionRuntime, accounts: TelegramAccounts, botId: string, current: NamingRecord | undefined, next: NamingRecord, signal?: AbortSignal, assignmentId?: string): Promise<NamingRecord> {
  return accounts.saveNameRecord(botId, next.generation, current?.revision ?? "", next, signal, assignmentId);
}

type NameWriteResult = { kind: "confirmed" | "rejected" | "rate_limited" | "uncertain" | "stale"; retryAfterMs?: number };

async function withTelegramNameLock<T>(run: TelegramRun, work: () => Promise<T>): Promise<T> {
  const previous = run.nameLock ?? Promise.resolve();
  let release!: () => void;
  run.nameLock = previous.then(() => new Promise<void>(resolve => { release = resolve; }));
  await previous;
  try { return await work(); }
  finally { release(); }
}

type NameBasis = { revision: string; policyRevision: string; assignmentId: string };

function telegramNameBound(b: SessionRuntime, run: TelegramRun | undefined, assignmentId: string, policyRevision: string): boolean {
  return !!run?.operation && telegramLive(b, run) && b.state?.telegram?.config.assignmentId === assignmentId &&
    b.state.telegram.policyRevision === policyRevision;
}

function telegramNameStale(b: SessionRuntime, run: TelegramRun, accounts: TelegramAccounts, botId: string, basis: NameBasis): boolean {
  if (!telegramLive(b, run) || b.state?.telegram?.policyRevision !== basis.policyRevision ||
    b.state.telegram.config.assignmentId !== basis.assignmentId || run.nameSync?.dirty) return true;
  try { return accounts.nameRecord(botId)?.revision !== basis.revision; }
  catch { return true; }
}

async function attemptTelegramNameWrite(b: SessionRuntime, run: TelegramRun, operation: TelegramOperation, botId: string, desired: string, before: string, basis: NameBasis): Promise<NameWriteResult> {
  const accounts = b.coordinator.registry();
  const signal = run.controller.signal;
  const persist = async (transform: (record: NamingRecord, target: NameTargetState) => boolean): Promise<NamingRecord> => {
    const current = accounts.nameRecord(botId);
    if (!current) throw new TelegramError("conflict", true);
    const target: NameTargetState = { ...current.targets.default };
    transform(current, target);
    const next: NamingRecord = { ...current, revision: randomUUID(), targets: { default: target } };
    return saveTelegramNameRecord(b, accounts, botId, current, next, signal, basis.assignmentId);
  };
  if (telegramNameStale(b, run, accounts, botId, basis)) return { kind: "stale" };
  const operationId = randomUUID();
  let pendingRecord: NamingRecord;
  try {
    pendingRecord = await persist((_record, target) => {
      target.pending = { operationId, revision: basis.revision, before, desired, assignmentId: basis.assignmentId };
      if (target.rejected !== desired) delete target.rejected;
      delete target.cooldownUntil;
      return true;
    });
  } catch { return { kind: "stale" }; }
  if (telegramNameStale(b, run, accounts, botId, { ...basis, revision: pendingRecord.revision })) {
    if (telegramNameBound(b, run, basis.assignmentId, basis.policyRevision)) {
      try {
        const current = accounts.nameRecord(botId);
        if (current?.targets.default?.pending?.operationId === operationId) {
          const target: NameTargetState = { ...current.targets.default };
          delete target.pending;
          await saveTelegramNameRecord(b, accounts, botId, current,
            { ...current, revision: randomUUID(), targets: { default: target } }, signal, basis.assignmentId);
        }
      } catch { /* still provably unsent */ }
    }
    return { kind: "stale" };
  }
  try {
    await operation.client.setMyName(desired, signal);
  } catch (error) {
    if (error instanceof TelegramError && error.kind === "rate_limited") {
      const retryAfterMs = error.retryAfter !== undefined ? Math.max(1, Math.ceil(error.retryAfter * 1000)) : undefined;
      await persist((_record, target) => {
        if (target.pending?.operationId !== operationId) return false;
        delete target.pending;
        if (retryAfterMs !== undefined) target.cooldownUntil = Date.now() + retryAfterMs;
        return true;
      }).catch(() => undefined);
      return { kind: "rate_limited", retryAfterMs };
    }
    const definitive = error instanceof TelegramError && error.definitive;
    if (definitive) {
      await persist((_record, target) => { if (target.pending?.operationId === operationId) { delete target.pending; target.rejected = desired; return true; } return false; }).catch(() => undefined);
      return { kind: "rejected" };
    }
    return { kind: "uncertain" };
  }
  let applied = false;
  try {
    await persist((_record, target) => {
      if (target.pending?.operationId !== operationId) return false;
      applied = true;
      delete target.pending;
      delete target.rejected;
      if (before.trim()) target.previous = before;
      else delete target.previous;
      target.expected = desired;
      delete target.normalizedFrom;
      delete target.cooldownUntil;
      return true;
    });
  } catch { return { kind: "uncertain" }; }
  return applied ? { kind: "confirmed" } : { kind: "uncertain" };
}

async function reconcileTelegramDisplayName(b: SessionRuntime, run: TelegramRun, operation: TelegramOperation): Promise<number | undefined> {
  return withTelegramNameLock(run, () => reconcileTelegramDisplayNameLocked(b, run, operation));
}

async function reconcileTelegramDisplayNameLocked(b: SessionRuntime, run: TelegramRun, operation: TelegramOperation): Promise<number | undefined> {
  try {
    if (!telegramLive(b, run)) return undefined;
    const botId = operation.identity.botId;
    const assignmentId = telegramOwner(b).assignmentId;
    const accounts = b.coordinator.registry();
    let record = telegramNameRecord(b, run, botId);
    if (!record) return undefined;
    let basis: NameBasis = { revision: record.revision, policyRevision: b.state!.telegram!.policyRevision!, assignmentId };
    const saveTarget = async (expectedRevision: string, transform: (record: NamingRecord, target: NameTargetState) => void): Promise<NamingRecord | undefined> => {
      try {
        const current = accounts.nameRecord(botId);
        if (!current || current.revision !== expectedRevision) return undefined;
        if (b.state?.telegram?.policyRevision !== basis.policyRevision || b.state.telegram.config.assignmentId !== assignmentId) return undefined;
        const nextTarget: NameTargetState = { ...current.targets.default };
        transform(current, nextTarget);
        const next: NamingRecord = { ...current, revision: randomUUID(), targets: { default: nextTarget } };
        return await saveTelegramNameRecord(b, accounts, botId, current, next, run.controller.signal, basis.assignmentId);
      } catch { return undefined; }
    };
    const readObserved = async (): Promise<string | undefined> => {
      try { return await operation.client.getMyName(run.controller.signal); }
      catch (error) {
        if (error instanceof TelegramError && error.kind === "rate_limited" && error.retryAfter !== undefined) throw error;
        if (error instanceof TelegramError && error.definitive) telegramNameNotify(b, run, "read:" + basis.revision, "Telegram display name could not be read; it was left unchanged.");
        return undefined;
      }
    };
    let target = record.targets.default ?? {};
    if (!record.source && !target.pending) return undefined;
    let observed: string | undefined;
    if (target.pending) {
      if (target.pending.assignmentId !== assignmentId) {
        telegramNameNotify(b, run, "assignment:" + target.pending.operationId, "Telegram display name update from a previous session assignment is being reconciled in this session.");
      }
      try { observed = await readObserved(); }
      catch (error) { return (error as TelegramError).retryAfter! * 1000; }
      if (observed === undefined || !telegramLive(b, run)) return undefined;
      const decision = classifyPendingName(target.pending, observed);
      if (decision.kind === "unreadable") return undefined;
      if (decision.kind === "ambiguous_hold") {
        telegramNameNotify(b, run, "lag:" + basis.revision + ":" + target.pending.operationId, "Telegram display name update has not been confirmed yet. The name was left unchanged; edit the display name if it stays unchanged.");
        return undefined;
      }
      if (decision.kind === "external") {
        await saveTarget(basis.revision, (current, nextTarget) => {
          delete nextTarget.pending;
          delete nextTarget.pending;
          delete nextTarget.rejected;
          delete nextTarget.previous;
          delete nextTarget.normalizedFrom;
          delete nextTarget.cooldownUntil;
          nextTarget.expected = decision.observed;
          delete (current as { source?: string }).source;
        });
        telegramNameNotify(b, run, "external:" + basis.revision + ":" + String(decision.observed), "Telegram display name was changed outside Pi Bots. Automatic naming for this bot stopped; edit the display name to resume.");
        return undefined;
      }
      const before = target.pending.before;
      const saved = await saveTarget(basis.revision, (_record, nextTarget) => {
        delete nextTarget.pending;
        delete nextTarget.rejected;
        delete nextTarget.normalizedFrom;
        if (before !== null && before.trim() && before !== observed) nextTarget.previous = before;
        else delete nextTarget.previous;
        nextTarget.expected = observed;
        delete nextTarget.cooldownUntil;
      });
      if (!saved) return undefined;
      record = saved;
      basis = { ...basis, revision: saved.revision };
      target = record.targets.default ?? {};
      if (!record.source) return undefined;
    }
    let desired: string | undefined;
    if (record.source) {
      const parsed = parseDisplayName(record.source);
      if (!parsed.ok) {
        telegramNameNotify(b, run, "invalid:" + basis.revision, "Telegram display name template is invalid and was not applied.");
        return undefined;
      }
      const values = await resolveDisplayNameValues(new Set(referencedDisplayNameVariables(parsed.parts)), {
        provider: "telegram", botId, cwd: b.ctx.cwd, sessionName: telegramSessionName(b),
        generatedName: record.generatedName, signal: run.controller.signal,
      });
      if (telegramNameStale(b, run, accounts, botId, basis)) return undefined;
      const rendered = renderDisplayName(parsed.parts, values);
      if (!rendered.ok) {
        telegramNameNotify(b, run, "unresolved:" + basis.revision + ":" + rendered.missing.join(","), "Telegram display name could not be updated because " + rendered.missing.map(name => "{" + name + "}").join(", ") + " is unavailable.");
        return undefined;
      }
      if (rendered.value.length > displayNameLimits.telegram) {
        const fitted = fitDisplayName(rendered.value, displayNameLimits.telegram);
        if (fitted === undefined) {
          desired = undefined;
        } else {
          const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(fitted)].map(part => part.segment);
          while (segments.length && !segments[segments.length - 1].trim()) segments.pop();
          desired = segments.join("").trim() ? segments.join("") : undefined;
        }
      } else desired = rendered.value;
      if (desired === undefined) {
        telegramNameNotify(b, run, "unfittable:" + basis.revision, "Telegram display name could not be shortened to a valid name and was not changed.");
        return undefined;
      }
      if (desired !== rendered.value) telegramNameNotify(b, run, "shortened:" + basis.revision, "Telegram display name was shortened to fit the 64-character limit.");
    }
    if (target.cooldownUntil !== undefined && !target.pending) {
      const wait = target.cooldownUntil - Date.now();
      if (wait > 0) return wait;
    }
    if (observed === undefined) {
      try { observed = await readObserved(); }
      catch (error) { return (error as TelegramError).retryAfter! * 1000; }
      if (observed === undefined || !telegramLive(b, run)) return undefined;
    }
    if (telegramNameStale(b, run, accounts, botId, basis)) return undefined;
    if (!target.pending) {
      const decision = classifyObservedName(target, observed, desired);
      if (decision.kind === "unreadable") return undefined;
      if (decision.kind === "ambiguous_hold") {
        telegramNameNotify(b, run, "lag:" + basis.revision + ":previous", "Telegram display name update has not been confirmed yet. The name was left unchanged; edit the display name if it stays unchanged.");
        return undefined;
      }
      if (decision.kind === "external") {
        await saveTarget(basis.revision, (current, nextTarget) => {
          delete nextTarget.pending;
          delete nextTarget.rejected;
          delete nextTarget.previous;
          delete nextTarget.normalizedFrom;
          delete nextTarget.cooldownUntil;
          nextTarget.expected = decision.observed;
          delete (current as { source?: string }).source;
        });
        telegramNameNotify(b, run, "external:" + basis.revision + ":" + String(decision.observed), "Telegram display name was changed outside Pi Bots. Automatic naming for this bot stopped; edit the display name to resume.");
        return undefined;
      }
      if (decision.kind === "baseline") {
        const saved = await saveTarget(basis.revision, (_record, nextTarget) => { nextTarget.expected = decision.observed; });
        if (!saved || desired === undefined || desired === observed) return undefined;
        basis = { ...basis, revision: saved.revision };
        target = saved.targets.default ?? {};
      } else if (decision.kind === "already_desired") return undefined;
    }
    if (desired === undefined || desired === observed) return undefined;
    if (target.rejected === desired) {
      telegramNameNotify(b, run, "rejected:" + basis.revision, "Telegram rejected the display name update; it was left unchanged.");
      return undefined;
    }
    const result = await attemptTelegramNameWrite(b, run, operation, botId, desired, observed, basis);
    if (result.kind === "confirmed" || result.kind === "stale") return undefined;
    if (result.kind === "rate_limited") {
      if (result.retryAfterMs !== undefined) return result.retryAfterMs;
      telegramNameNotify(b, run, "rate:" + basis.revision, "Telegram display name update was rate limited and will retry on the next relevant change.");
      return undefined;
    }
    if (result.kind === "rejected") telegramNameNotify(b, run, "rejected:" + basis.revision, "Telegram rejected the display name update; it was left unchanged.");
    return undefined;
  } catch {
    return undefined;
  }
}

function ensureTelegramNameSync(b: SessionRuntime, run: TelegramRun, operation: TelegramOperation): DisplayNameCoalescer {
  run.nameSync ??= new DisplayNameCoalescer(
    () => reconcileTelegramDisplayName(b, run, operation),
    () => telegramLive(b, run) && run.operation === operation,
  );
  return run.nameSync;
}

export function requestTelegramDisplayName(b: SessionRuntime): Promise<void> {
  const run = b.telegram.run;
  if (!run?.operation || !telegramLive(b, run)) return Promise.resolve();
  const sync = ensureTelegramNameSync(b, run, run.operation);
  return trackTelegram(run, sync.request()).then(() => undefined, () => undefined);
}

export function displayNameTitleChanged(b: SessionRuntime): void {
  const run = b.telegram.run;
  if (!run?.operation || !telegramLive(b, run)) return;
  try {
    const accounts = b.coordinator.registry();
    const record = accounts.nameRecord(run.operation.identity.botId);
    if (!record?.source) return;
    const parsed = parseDisplayName(record.source);
    if (!parsed.ok || !referencedDisplayNameVariables(parsed.parts).includes("session_name")) return;
  } catch { return; }
  invalidateDisplayNameContext();
  void requestTelegramDisplayName(b);
}

export type TelegramDisplayNameBinding = { run: TelegramRun; assignmentId: string; policyRevision: string };

export async function telegramDisplayNameSnapshot(b: SessionRuntime, bound?: TelegramDisplayNameBinding): Promise<EditorSnapshot> {
  const run = bound?.run ?? b.telegram.run;
  const state = b.state?.telegram;
  if (!run?.operation || !state?.active || !telegramLive(b, run)) {
    throw new ConfigError("Connect this bot in this session before editing its display name.");
  }
  const assignmentId = bound?.assignmentId ?? state.config.assignmentId;
  const policyRevision = bound?.policyRevision ?? state.policyRevision!;
  if (!telegramNameBound(b, run, assignmentId, policyRevision)) {
    throw new ConfigError("Telegram bot or display name changed. Reopen the display name editor.");
  }
  const botId = run.operation.identity.botId;
  const accounts = b.coordinator.registry();
  const generation = accounts.nameGeneration(botId);
  if (accounts.nameRecordStatus(botId) === "malformed") throw new ConfigError("Telegram display name settings are unreadable. Repair the local registry before editing the name.");
  const record = accounts.nameRecord(botId);
  let name: string | null = null;
  let readable = false;
  try {
    name = await run.operation.client.getMyName(run.controller.signal);
    readable = true;
  } catch { /* unreadable targets stay unknown */ }
  if (!telegramNameBound(b, run, assignmentId, policyRevision)) {
    throw new ConfigError("Telegram bot or display name changed. Reopen the display name editor.");
  }
  const pending = record?.targets.default?.pending;
  const ambiguous = pending && readable && name === pending.before ? [pending.operationId] : [];
  return {
    generation, revision: record?.revision ?? "", targetIds: ["default"],
    observed: [{ id: "default", name: readable ? name : null, shown: name ?? "", readable }],
    ambiguousOperationIds: ambiguous,
  };
}

export async function commitTelegramDisplayName(b: SessionRuntime, edit: DisplayNameCommit, snapshot: EditorSnapshot, bound?: TelegramDisplayNameBinding): Promise<readonly TargetOutcome[]> {
  const run = bound?.run ?? b.telegram.run;
  const state = b.state?.telegram;
  if (!state) throw new ConfigError("Telegram bot is not connected in this session.");
  const botId = state.config.botId;
  const assignmentId = bound?.assignmentId ?? state.config.assignmentId;
  const policyRevision = bound?.policyRevision ?? state.policyRevision;
  const accounts = b.coordinator.registry();
  const work = async (): Promise<readonly TargetOutcome[] | NamingRecord> => {
    const generation = accounts.nameGeneration(botId);
    const current = accounts.nameRecord(botId);
    if (generation !== snapshot.generation || (current?.revision ?? "") !== snapshot.revision) {
      throw new ConfigError("Telegram bot or display name changed. Reopen the display name editor.");
    }
    if (b.state?.telegram?.config.assignmentId !== assignmentId || b.state.telegram.policyRevision !== policyRevision) {
      throw new ConfigError("Telegram bot or display name changed. Reopen the display name editor.");
    }
    const observedTarget = snapshot.observed.find(target => target.id === "default");
    if (!run || !telegramNameBound(b, run, assignmentId, policyRevision!)) {
      return [{ targetId: "default", kind: "uncertain" }];
    }
    let verified: string;
    try { verified = await run.operation!.client.getMyName(run.controller.signal); }
    catch { return [{ targetId: "default", kind: "uncertain" }]; }
    if (!telegramNameBound(b, run, assignmentId, policyRevision!) ||
      !observedTarget?.readable || verified !== observedTarget.name) {
      return [{ targetId: "default", kind: "uncertain" }];
    }
    const target: NameTargetState = { ...current?.targets.default };
    target.expected = observedTarget.name;
    delete target.previous;
    delete target.normalizedFrom;
    if (edit.kind === "literal" && target.pending && observedTarget?.readable && observedTarget.name === target.pending.before && !edit.replaceAmbiguous) {
      return [{ targetId: "default", kind: "uncertain" }];
    }
    if (edit.kind === "dynamic" && target.pending && observedTarget?.readable && observedTarget.name === target.pending.before &&
      !snapshot.ambiguousOperationIds.includes(target.pending.operationId)) {
      return [{ targetId: "default", kind: "uncertain" }];
    }
    delete target.pending;
    delete target.rejected;
    const next: NamingRecord = {
      v: 1, generation, revision: randomUUID(),
      ...(current?.generatedName ? { generatedName: current.generatedName } : {}),
      ...(edit.kind === "dynamic" ? { source: edit.source } : {}),
      targets: { default: target },
    };
    const saved = await saveTelegramNameRecord(b, accounts, botId, current, next, undefined, assignmentId);
    if (edit.kind === "dynamic") return saved;
    if (!run?.operation || !telegramLive(b, run)) return [{ targetId: "default", kind: "failed" }];
    let observed: string;
    try { observed = await run.operation.client.getMyName(run.controller.signal); }
    catch { return [{ targetId: "default", kind: "uncertain" }]; }
    if (!telegramNameBound(b, run, assignmentId, policyRevision!)) {
      return [{ targetId: "default", kind: "uncertain" }];
    }
    if (!observedTarget?.readable || observed !== observedTarget.name) return [{ targetId: "default", kind: "uncertain" }];
    if (observed === edit.value) {
      await saveTelegramNameRecord(b, accounts, botId, saved, { ...saved, revision: randomUUID(),
        targets: { default: { ...target, expected: observed } } }, undefined, assignmentId).catch(() => saved);
      return [{ targetId: "default", kind: "saved" }];
    }
    const basis: NameBasis = { revision: saved.revision, policyRevision: policyRevision!, assignmentId };
    const result = await attemptTelegramNameWrite(b, run, run.operation, botId, edit.value, observed, basis);
    return [{ targetId: "default", kind: result.kind === "confirmed" ? "saved" : result.kind === "uncertain" || result.kind === "stale" ? "uncertain" : "failed" }];
  };
  const locked = run?.operation ? await withTelegramNameLock(run, work) : await work();
  if (!Array.isArray(locked)) {
    const saved = locked;
    if (!run?.operation || !telegramLive(b, run)) return [{ targetId: "default", kind: "saved" }];
    await requestTelegramDisplayName(b);
    const after = accounts.nameRecord(botId);
    if (!after) return [{ targetId: "default", kind: "failed" }];
    void saved;
    const previewedValue = edit.kind === "dynamic" ? edit.previewedValue : undefined;
    if (edit.kind === "dynamic" && after.source !== edit.source) return [{ targetId: "default", kind: "failed" }];
    const target = after.targets.default ?? {};
    if (target.pending) return [{ targetId: "default", kind: "uncertain" }];
    if (target.rejected) return [{ targetId: "default", kind: "failed" }];
    if (target.cooldownUntil !== undefined && target.cooldownUntil > Date.now()) return [{ targetId: "default", kind: "failed" }];
    if (previewedValue !== undefined && (target.expected === previewedValue || target.normalizedFrom === previewedValue)) {
      return [{ targetId: "default", kind: "saved" }];
    }
    let observed: string;
    try { observed = await run.operation.client.getMyName(run.controller.signal); }
    catch { return [{ targetId: "default", kind: "uncertain" }]; }
    return [{ targetId: "default", kind: previewedValue !== undefined && observed === previewedValue ? "saved" : "failed" }];
  }
  return locked;
}

export function startTelegram(b: SessionRuntime) {
  const state = b.state;
  const botId = state?.telegram?.active ? state.telegram.config.botId : undefined;
  if (!botId || !state?.telegram?.policyRevision || b.telegram.policyApplying || b.telegram.run || !b.coordinator.bound(b) || b.blocked || observeTelegramMove(b)) return;
  const moving = b.telegram.movingAssignment === state?.telegram?.config.assignmentId;
  const run: TelegramRun = { controller: new AbortController(), writes: new Map() };
  b.telegram.run = run;
  (b.telegram as TelegramRuntime & { displayNameTitleChanged?: () => void }).displayNameTitleChanged = () => displayNameTitleChanged(b);
  const signal = run.controller.signal;
  b.telegram.verificationPending = true;
  b.coordinator.status(b);
  run.task = (async () => {
    try {
      const accounts = b.coordinator.registry();
      const reservation = accounts.reservation(botId);
      if (!matchesTelegramOwner(reservation, telegramOwner(b))) throw new TelegramOwnershipError("Telegram bot was moved or disconnected. Choose a bot in /bot-config.");
      if (b.file && reservation && !reservation.sessionFile) {
        const lock = await accounts.lockBinding(botId, telegramOwner(b), signal);
        try {
          await b.coordinator.serialized(async () => {
            await readOwnedTelegram(b, botId, () => {
              signal.throwIfAborted();
              if (!b.coordinator.bound(b) || !lock.fence()) throw new TelegramError("conflict");
            });
            accounts.reserve(botId, telegramOwner(b));
          });
        }
        finally { await lock.close(); }
      }
      let operation: TelegramOperation;
      for (let failures = 0;; failures++) {
        signal.throwIfAborted();
        try {
          const captured = telegramOwner(b);
          operation = await accounts.open(botId, captured, signal);
          run.ownerFile = captured.sessionFile;
          break;
        }
        catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof TelegramError) || !["unavailable", "rate_limited", "invalid_response"].includes(error.kind)) throw error;
          telegramError(b, error, "retrying");
          await waitTelegramRetry(signal, failures, error);
        }
      }
      run.operation = operation;
      const config = b.state?.telegram?.config;
      const fence = () => {
        if (!telegramOwns(b, run) || !b.state?.telegram?.active || b.state.telegram.config.botId !== botId ||
            b.state.telegram.config.assignmentId !== state?.telegram?.config.assignmentId) throw new TelegramError("conflict");
      };
      fence();
      await b.coordinator.serialized(() => accounts.withAuthority(operation, authority => {
        fence();
        if (!hasTelegram(b.state)) throw new TelegramError("conflict");
        appliedPolicy(b.state, authority);
      }, signal));
      fence();
      const { assignmentId } = telegramOwner(b);
      if (b.telegram.visibilityWarnings?.assignmentId !== assignmentId) b.telegram.visibilityWarnings = { assignmentId };
      const warnings = b.telegram.visibilityWarnings;
      if (operation.identity.canReadAllGroupMessages) warnings.group = false;
      run.groupVisibility = operation.identity.canReadAllGroupMessages ? "account setting verified" : "not verified";
      const groupContext = !!config?.operatorId || Object.keys(config?.chats ?? {}).some(id => id.startsWith("-"));
      if (operation.identity.canJoinGroups && !operation.identity.canReadAllGroupMessages && groupContext) {
        try {
          await accounts.setGroupReception(operation, signal);
          fence();
          warnings.group = false;
          run.groupVisibility = "account setting verified; re-add if needed";
        } catch {
          run.groupVisibility = "verification failed";
          fence();
          if (!warnings.group) b.ctx.ui.notify("Telegram full group visibility could not be verified. Private communication remains available; check BotFather and re-add the bot if needed.", "warning");
          warnings.group = true;
        }
      }
      fence();
      if (groupContext && operation.identity.canJoinGroups) {
        try {
          await accounts.enablePeerReception(operation, signal);
          fence();
          warnings.peer = false;
          run.peerVisibility = "requested; coverage unverified";
        } catch {
          run.peerVisibility = "enable request failed";
          fence();
          if (!warnings.peer) b.ctx.ui.notify("Telegram bot-to-bot visibility could not be enabled. Check BotFather; human communication remains available.", "warning");
          warnings.peer = true;
        }
      }
      fence();
      await b.coordinator.serialized(async () => {
        const latest = await readOwnedTelegram(b, botId, fence);
        if (!latest.telegram.active) throw new TelegramError("conflict");
        const config = latest.telegram.config;
        const { name, username, usernames } = operation.identity;
        const metadata = config.metadata ?? { senders: {}, chats: {} };
        const self = { ...metadata.self, name, username, usernames: [...usernames].sort() };
        if ((b.file && !latest.sessionFile || !metadata.self || !samePersistedValue(metadata.self, self)) &&
            !await b.coordinator.commit(b, { ...latest, telegram: { ...latest.telegram, config: { ...config, metadata: { ...metadata, self } } } })) return;
        run.ready = true;
        refreshTelegramProfile(b, run, operation);
        await b.coordinator.reconcile(b);
      });
      fence();
      b.telegram.verificationPending = false;
      b.telegram.problem = undefined;
      b.coordinator.status(b);
      b.coordinator.schedulePump(b);
      maybeStartTyping(b);
      initialAvatar(b, accounts, run, operation, fence);
      void requestTelegramDisplayName(b);
      await pollTelegram(operation.client, {
        signal, fence, retryInitialConflict: moving, allowedUpdates: ["message", "message_reaction", "my_chat_member", "callback_query"], handle: update => admitTelegram(b, operation, update, fence, signal),
        onContact: () => {
          b.telegram.contact = new Date().toISOString();
          if (moving && b.telegram.movingAssignment === state?.telegram?.config.assignmentId) {
            b.telegram.movingAssignment = undefined;
            b.ctx.ui.notify("Telegram: " + telegramBotLabel(operation.identity) + " connected.", "info");
          }
          if (b.telegram.problem?.kind === "retrying") { b.telegram.problem = undefined; b.coordinator.status(b); }
        },
        onError: error => {
          deferTyping(b, run, error);
          // Terminal poll failures propagate to the receiver catch below.
          if (!["credential", "conflict", "invalid_request", "rejected"].includes(error.kind)) telegramError(b, error, "retrying");
        },
      });
    } catch (error) {
      if (error instanceof TelegramLockCleanupError && signal.aborted) b.ctx.ui.notify(error.message, "warning");
      if (!signal.aborted && b.coordinator.bound(b)) telegramError(b, error);
    } finally {
      run.nameSync?.stop();
      run.controller.abort();
      await Promise.allSettled([...run.writes.keys(), run.typingTask]);
      await run.metadataRefresh;
      try { await run.operation?.close(); }
      catch (error) {
        const detail = error instanceof TelegramLockCleanupError ? error.message : new TelegramLockCleanupError().message;
        if (b.coordinator.bound(b)) { b.telegram.problem = { kind: "blocked", detail }; b.coordinator.status(b); }
        b.ctx.ui.notify(detail, "warning");
      }
      if (b.telegram.run === run) b.telegram.run = undefined;
      b.telegram.verificationPending = false;
      b.coordinator.status(b);
    }
  })();
}

type TelegramWrite = NonNullable<ReturnType<typeof telegramWrite>>;

async function prepareUpload({ b, ctx }: TelegramWrite, cwd: string, { path, presentation = "document" }: AttachmentInput): Promise<TelegramUpload> {
  const max = presentation === "photo" ? photoLimit : documentLimit;
  try { return { ...await prepareLocalFile(b, ctx, cwd, path, max), presentation }; }
  catch (error) {
    if (error instanceof RangeError) throw new TelegramError("invalid_request");
    throw error;
  }
}

export function publishTelegram(telegram: TelegramWrite, toolCallId: string,
  params: { destination: string; body: string; buttons?: string[][] }, { reject, reserve, submit }: ReplyTransaction, attachment?: AttachmentInput) {
  const { b, run, operation, signal, sameSession, assertLive } = telegram;
  const { destination, body, buttons } = params;
  const target = b.state && resolveTelegramDestination(b.state, destination);
  if (!target) return reject("destination_rejected");
  const { uploadsEnabled, ctx } = telegram;
  const cwd = ctx.cwd;
  if (attachment && uploadsEnabled !== true) return reject("not_authorized", "This session lacks permission to send local files to Telegram.");
  if (attachment && run.uploading) {
    // Let a duplicate see the earlier reservation without allocating a second buffer.
    if (run.uploading.id === toolCallId) return run.uploading.reserved.then(() => reject("verification_failed"));
    return reject("verification_failed");
  }
  let mode: ReturnType<typeof selectTelegramPublication> | undefined;
  try { if (!attachment) mode = selectTelegramPublication(body); }
  catch { return reject("invalid_request", "Telegram text must be nonblank valid Unicode up to 256 KiB in UTF-8."); }
  const prepFailure = (error: unknown) => error instanceof WritePreparationError ? error.reason : "verification_failed";
  const handleFailure = (error: TelegramError) => {
    deferTyping(b, run, error);
    if ((error.kind === "credential" || error.kind === "conflict") && telegramLive(b, run)) {
      telegramError(b, error);
      run.controller.abort();
    }
  };
  let reserved: (() => void) | undefined;
  if (attachment) run.uploading = { id: toolCallId, reserved: new Promise<void>(resolve => { reserved = resolve; }) };
  const work = (async () => {
    const group = !isMessageTarget(target) && target.chatId.startsWith("-");
    const groupType = () => b.state?.telegram?.config.metadata?.chats[target.chatId]?.type;
    const intendedType = group && groupType();
    const check = () => {
      assertLive(destination, target);
      if (attachment && (ctx.sessionManager.getSessionId() !== b.id || ctx.sessionManager.getSessionFile() !== b.file)) {
        throw new WritePreparationError("authority_changed");
      }
      // Resolution pins forum mode via the logical topic, but ordinary groups can change type.
      if (group && groupType() !== intendedType) throw new WritePreparationError("destination_rejected");
    };
    if (!isMessageTarget(target)) {
      try {
        check();
        if (group) {
          const chat = await operation.client.getGroupChat(target.chatId, signal);
          check();
          if (chat.type !== intendedType || !!chat.isForum !== (target.topicId !== undefined)) {
            return reject("destination_rejected", "The Telegram group type or topic mode no longer matches the destination.");
          }
        } else if (operation.identity.hasTopicsEnabled) {
          return reject("destination_rejected", "Standalone private messages are unavailable for Telegram bots with topics enabled.");
        }
      } catch (error) {
        if (error instanceof TelegramError) handleFailure(error);
        try { check(); }
        catch (changed) { return reject(prepFailure(changed)); }
        return reject(error instanceof TelegramError && error.kind === "rate_limited" ? "rate_limited" : prepFailure(error));
      }
    }
    const intent: TelegramReply = { provider: "telegram", id: toolCallId, target, bodyDigest: digest(body), bodyStored: true,
      ...(buttons && { keyboard: { assignmentId: telegram.assignmentId, rows: buttons } }),
      startedAt: new Date().toISOString(), status: "publishing" };
    let upload: TelegramUpload | undefined;
    if (attachment) {
      try {
        check();
        upload = await prepareUpload(telegram, cwd, attachment);
        check();
        validateTelegramUpload(body, upload);
        intent.attachment = { artifact: fileArtifact(upload.bytes, upload.fileName), presentation: upload.presentation };
      } catch (error) {
        if (b.blocked) return reject("storage_failed");
        try { check(); } catch (changed) { return reject(prepFailure(changed)); }
        if (error instanceof TelegramError) return reject("invalid_request", attachment.presentation === "photo"
          ? "Telegram photos must be JPEG or PNG up to 10 MB." : "Telegram documents must be nonempty and at most 50 MB.");
        return reject(prepFailure(error));
      }
    }
    const existing = await reserve(b, intent, check, prepFailure, body, upload?.bytes);
    reserved?.();
    if (existing) return existing;
    return submit(b, intent, sameSession, async () => {
      if (!upload) return;
      check();
      const ref = intent.attachment!.artifact;
      if (upload.bytes.length !== ref.size || hash(upload.bytes) !== ref.digest) throw new Error("Snapshot mismatch");
    }, () => {
      check();
      const general = isMessageTarget(target) && telegramGeneral(target, locator => knownTelegramMessage(b.state!, locator));
      return operation.client.publish(target, body, upload ?? mode!, signal, general, telegramKeyboardMarkup(intent));
    }, (error, submitting) => {
      if (error instanceof WritePreparationError || !submitting) return prepFailure(error);
      if (error instanceof TelegramError) {
        handleFailure(error);
        if (error.definitive) return "write_rejected";
      }
    }, result => ({ ...intent, status: "published", result, publishedAt: new Date().toISOString() }),
    (result, registered) => published(telegramReference(result), registered));
  })();
  return trackTelegram(run, attachment ? work.finally(() => {
    reserved?.();
    run.uploading = undefined;
  }) : work, toolCallId);
}

export async function queueTelegramFeedback(b: SessionRuntime, state: TelegramState, r: ProviderRecord): Promise<ProviderRecord> {
  if (!isTelegramRecord(r) || r.source.attachment?.status === "unavailable" || !state.telegram.config.writesEnabled || !r.dispatchedAt ||
      !matchesTelegramBinding(r.source, state.telegram)) return r;
  // Receipt reconciliation can precede Telegram verification at session startup.
  // Queue only the durable receipt intent; actual feedback still requires live
  // account ownership and full current addressing/username validation.
  try {
    const body = await b.inbox.readArtifact(r);
    for (const ref of telegramFiles(r.source)) await b.inbox.readFileArtifact(ref, ref.size);
    if (r.envelopeDigest === digest(envelope(r, "", body, b.inbox.exposedPath(r), await b.inbox.readReference(r),
      ref => b.inbox.exposedFilePath(ref), b.inbox.referencePath(r)))) {
      return { ...r, feedback: { status: "queued" } };
    }
  } catch { /* Receipt proof does not depend on continued artifact availability. */ }
  return r;
}

export function telegramFeedback(b: SessionRuntime): number | undefined {
  const run = b.telegram.run;
  const state = b.state;
  if (!telegramLive(b, run) || run!.feedback || !hasTelegram(state) || !state.telegram.config.writesEnabled) return;
  const operation = run!.operation!;
  const now = Date.now();
  const records = Object.values(state.messages).filter((r): r is TelegramRecord => isTelegramRecord(r) &&
    r.status === "delivered" && r.source.target.botId === state.telegram.config.botId && r.feedback !== undefined && r.feedback.status !== "applied");
  const cooldown = records.reduce((until, r) => r.feedback?.status === "attempted" && r.feedback.rateLimited
    ? Math.max(until, Date.parse(r.feedback.retryAt!)) : until, 0);
  const eligibleRecords = telegramFeedbackRecords(Object.values(state.messages)).filter(r => r.feedback?.status !== "applied" &&
    r.source.attachment?.status !== "unavailable" && matchesTelegramDelivery(r, state.telegram, operation.identity.usernames));
  const due = (r: TelegramRecord) => r.feedback?.status === "queued" ? now : telegramFeedbackRetryAt(r.feedback, now) ?? Infinity;
  const earliest = eligibleRecords.reduce((at, r) => Math.min(at, due(r)), Infinity);
  if (!Number.isFinite(earliest)) return;
  const next = Math.max(earliest, cooldown);
  if (next > now) return Math.min(60_000, next - now);
  const candidate = eligibleRecords.find(r => due(r) <= now);
  if (!candidate) return;
  const previous = candidate.feedback?.status === "attempted" ? candidate.feedback : undefined;
  const firstAttemptAt = previous?.firstAttemptAt ?? new Date(now).toISOString();
  const attempts = (previous?.attempts ?? 0) + 1;
  // ponytail: reserve a recovery deadline before the write; it covers interruption even without a response.
  const attempt = { ...candidate, feedback: { status: "attempted" as const, attempts, firstAttemptAt,
    retryAt: new Date(now + 30_000).toISOString() } };
  // Recording a known outcome is a local session write, not another remote operation.
  const sameAttempt = () => b.coordinator.bound(b) && !b.blocked && b.state?.messages[candidate.messageId] === attempt;
  run!.feedback = true;
  void trackTelegram(run!, (async () => {
    try {
      const eligible = () => {
        const telegram = b.state?.telegram;
        return telegramLive(b, run) && !!telegram?.config.writesEnabled && telegram.policyRevision === state.telegram.policyRevision &&
          matchesTelegramDelivery(candidate, telegram, operation.identity.usernames) && (!candidate.source.callback ||
            telegramFeedbackRecords(Object.values(b.state!.messages)).some(r => r.messageId === candidate.messageId));
      };
      const saved = await b.coordinator.serialized(async () => eligible() && b.state?.messages[candidate.messageId] === candidate && b.coordinator.patchRecord(b, attempt));
      if (!saved) return;
      for (const ref of telegramFiles(candidate.source)) await b.inbox.readFileArtifact(ref, ref.size);
      if (!sameAttempt() || !eligible() || Date.now() >= Date.parse(firstAttemptAt) + telegramFeedbackWindow) return;
      if (candidate.source.callback) {
        const reply = state.replies[candidate.source.callback.replyId];
        if (!reply || reply.provider !== "telegram" || reply.status !== "published" ||
          telegramReference(reply.result) !== telegramReference(candidate.source.target)) throw new TelegramError("invalid_request", true);
        const markup = telegramKeyboardMarkup(reply, candidate.source.callback);
        if (!markup) throw new TelegramError("invalid_request", true);
        await operation.client.editKeyboard(candidate.source.target, markup, run!.controller.signal);
      } else await operation.client.react(candidate.source.target, run!.controller.signal);
      await b.coordinator.serialized(async () => {
        if (sameAttempt() && await b.coordinator.patchRecord(b, { ...attempt, feedback: { status: "applied" } }) &&
            telegramLive(b, run)) {
          b.telegram.feedbackProblems?.delete(candidate.source.target.chatId);
          b.coordinator.status(b);
        }
      });
    } catch (error) {
      const kind = error instanceof TelegramError ? error.kind : undefined;
      // A cancelled, ambiguous request keeps its previously reserved recovery deadline.
      if (kind !== "cancelled" || telegramLive(b, run)) {
        const rateLimited = kind === "rate_limited";
        if (error instanceof TelegramError) deferTyping(b, run!, error);
        const rejected = kind === "rejected" || kind === "invalid_request";
        const retryDelay = rateLimited && error instanceof TelegramError ? (error.retryAfter ?? 60) * 1000 : 1000 * 2 ** (attempts - 1);
        const feedback = { ...attempt.feedback, retryAt: rejected ? undefined :
          new Date(Math.min(253402300799999, Date.now() + retryDelay)).toISOString(),
          ...(rateLimited ? { rateLimited: true as const } : {}) };
        await b.coordinator.serialized(async () => {
          if (sameAttempt()) await b.coordinator.patchRecord(b, { ...attempt, feedback });
        });
        if (telegramLive(b, run)) {
          (b.telegram.feedbackProblems ??= new Map()).set(candidate.source.target.chatId,
            telegramFeedbackRetryAt(feedback) !== undefined ? "Delivery feedback pending recovery." : "Delivery feedback unresolved; automatic recovery stopped.");
          b.coordinator.status(b);
          if (error instanceof TelegramError && (kind === "credential" || kind === "conflict")) {
            telegramError(b, error);
            run!.controller.abort();
          }
        }
      }
    } finally {
      run!.feedback = false;
      if (telegramLive(b, run)) b.coordinator.schedulePump(b);
    }
  })());
}

type BindingSnapshot = ReturnType<TelegramAccounts["bindingSnapshot"]>;

function appliedPolicy(state: BoundTelegramState, authority: PolicyAuthority) {
  const record = authority.read();
  const { config, policyRevision } = state.telegram;
  if (policyRevision !== record.revision || !sameTelegramAuthorization(config, projectTelegramConfig(record, config.assignmentId))) {
    throw new TelegramOwnershipError("Telegram settings changed. Reopen this session before continuing.");
  }
  return record;
}

// Only the session queue inside registry authority may advance a bot policy. Ordinary
// inbox/history commits (including results from a former assignment) never do.
async function commitTelegramPolicy(b: SessionRuntime, authority: PolicyAuthority, next: ProviderState,
  transform?: (current: TelegramBotPolicy) => TelegramBotPolicy, claim?: TelegramBotConfiguration) {
  const current = b.state;
  if (!b.coordinator.bound(b) || !b.writer || b.blocked) return false;
  b.telegram.policyApplying = true;
  try {
    const record = claim ?? (hasTelegram(current) && appliedPolicy(current, authority));
    const config = next.telegram?.config ?? current?.telegram?.config;
    if (!record || !config) throw new TelegramError("conflict");
    const { assignmentId, uploadsEnabled: _, ...fields } = config;
    if (fields.botId !== record.policy.botId || (!claim && current?.telegram?.config.assignmentId !== assignmentId)) throw new TelegramError("conflict");
    const policy = { ...fields, ...(record.policy.uploadGrant && { uploadGrant: record.policy.uploadGrant }) };
    const proposed = transform ? transform(policy) : policy;
    if (next === current && samePersistedValue(policy, proposed)) {
      b.telegram.policyApplying = false;
      return true;
    }
    if (proposed.botId !== fields.botId || !validTelegramBotConfiguration({ ...record, policy: proposed })) throw new TelegramError("conflict");
    if (next.telegram) {
      next = { ...next, telegram: { ...next.telegram, config: projectTelegramConfig({ ...record, policy: proposed }, assignmentId), policyRevision: record.revision } };
      validateTelegramBinding(next.telegram);
    }
    const saved = samePersistedValue(record.policy, proposed) ? record : authority.save(record.revision, proposed);
    if (next.telegram) next.telegram.policyRevision = saved.revision;
    // Explicit edits also cancel outstanding typing; every revision fences future refreshes.
    if (transform && saved.revision !== record.revision) b.telegram.activity?.controller.abort();
    if (!await b.coordinator.commit(b, next) || !b.coordinator.bound(b)) return false;
    b.telegram.policyApplying = false;
    return true;
  } finally {
    if (b.telegram.policyApplying) {
      stopTelegram(b);
      b.telegram.problem = { kind: "blocked", detail: "Telegram settings could not be applied. Check local storage and reopen this session." };
      if (b.coordinator.bound(b)) b.coordinator.status(b);
    }
  }
}

// Recovery runs under the same queue and registry authority as mutation. Never
// infer activation from saved access, including an interrupted first pairing.
async function applyRegisteredPolicy(b: SessionRuntime, state: BoundTelegramState, authority: PolicyAuthority) {
  if (!b.coordinator.bound(b) || b.blocked || b.state !== state) throw new TelegramError("conflict");
  const { config, policyRevision } = state.telegram;
  const record = authority.read();
  const effective = projectTelegramConfig(record, config.assignmentId);
  if (policyRevision !== record.revision || !sameTelegramAuthorization(config, effective)) {
    if (policyRevision === record.revision) b.ctx.ui.notify("Telegram session settings were inconsistent. Restoring the registered bot’s settings.", "warning");
    if (config.metadata) effective.metadata = pruneTelegramMetadata({ ...effective, metadata: config.metadata });
    state = { ...state, telegram: { ...state.telegram, config: effective, policyRevision: record.revision } };
    if (!await b.coordinator.commit(b, state) || !b.coordinator.bound(b)) throw new TelegramError("held");
  }
  b.telegram.policyApplying = false;
  return state;
}

export async function restoreTelegram(b: SessionRuntime, state: BoundTelegramState) {
  const accounts = b.coordinator.registry();
  const { botId } = state.telegram.config;
  await accounts.previewBinding(botId, b.life.signal);
  const lock = await accounts.lockBinding(botId, telegramOwner(b), b.life.signal);
  try {
    await accounts.withAuthority(lock, authority => applyRegisteredPolicy(b, state, authority), b.life.signal);
  } finally { await lock.close(); }
}

export function editTelegramPolicy(b: SessionRuntime, snapshot: BindingSnapshot, change: (policy: TelegramBotPolicy) => TelegramBotPolicy, signal: AbortSignal) {
  return editTelegram(b, state => state, signal, snapshot, change);
}

export function editTelegramBinding(b: SessionRuntime, change: (state: BoundTelegramState) => ProviderState, signal?: AbortSignal,
  expected?: BindingSnapshot) {
  return editTelegram(b, change, signal, expected);
}

async function editTelegram(b: SessionRuntime, change: (state: BoundTelegramState) => ProviderState, signal?: AbortSignal,
  expected?: BindingSnapshot, transform?: (current: TelegramBotPolicy) => TelegramBotPolicy) {
  const state = b.state;
  if (!hasTelegram(state)) return false;
  const accounts = b.coordinator.registry();
  // A native policy commit may temporarily suspend writes. Queue behind it, not a restart.
  const run = transform && state.telegram.active && b.telegram.run?.ready && !b.telegram.run.controller.signal.aborted
    ? b.telegram.run : undefined;
  const apply = (lock: { fence(): boolean }) => b.coordinator.serialized(() => accounts.withAuthority(lock, async authority => {
    const current = () => b.coordinator.bound(b) && !b.blocked && !signal?.aborted &&
      (run ? telegramLive(b, run) && b.state?.telegram?.active : lock.fence());
    if (!current()) return false;
    const observed = await b.inbox.peekState();
    if (!hasTelegram(observed) || observed.telegram.config.botId !== state.telegram.config.botId || observed.telegram.config.assignmentId !== state.telegram.config.assignmentId ||
      !current()) return false;
    if (!b.state || !samePersistedValue(observed, b.state)) return false;
    await b.coordinator.reconcile(b);
    if (!current() || !hasTelegram(b.state)) return false;
    if (expected) {
      const { botId } = b.state.telegram.config;
      const registration = accounts.removalSnapshot(botId);
      if (expected.configuration.policy.botId !== botId || expected.configuration.revision !== b.state.telegram.policyRevision ||
          registration.generation !== expected.generation || registration.role !== expected.role || !expected.reservation ||
          !registration.reservation || !samePersistedValue(registration.reservation, expected.reservation)) {
        throw new ConfigError("Telegram settings changed. Select the bot again.");
      }
    }
    const latest = expected ? b.state : await applyRegisteredPolicy(b, b.state, authority);
    if (!current()) return false;
    return commitTelegramPolicy(b, authority, change(latest), transform);
  }, signal));
  try {
    if (run) return await apply(run.operation!);
    await settleTelegram(b);
    if (!b.coordinator.bound(b) || b.blocked || signal?.aborted) return false;
    const lock = await accounts.lockBinding(state.telegram.config.botId, telegramOwner(b), signal);
    try { return await apply(lock); }
    finally { await lock.close(); }
  } finally {
    if (transform && b.coordinator.bound(b) && !b.blocked) {
      if (!run && !signal?.aborted && b.state?.telegram?.active &&
          state.telegram.config.assignmentId === b.state.telegram.config.assignmentId) startTelegram(b);
      b.coordinator.schedulePump(b);
    }
  }
}

export const telegramReady = (state: TelegramState | undefined) => !!state?.telegram.config.botId &&
  !!Object.keys(state.telegram.config.senders).length && !!Object.keys(state.telegram.config.chats).length;

export async function assignedTelegram(b: SessionRuntime, botId: string, assignment: TelegramOwner): Promise<BoundTelegramState | undefined> {
  const saved = await new Inbox(b.coordinator.agentDir(), assignment.sessionId, assignment.sessionFile).peekState();
  return hasTelegram(saved) && saved.telegram.config.botId === botId && saved.telegram.config.assignmentId === assignment.assignmentId ? saved : undefined;
}

export function freshTelegramScope(config: TelegramConfig, at: string): TelegramConfig {
  const floor = (value: string) => Date.parse(value) > Date.parse(at) ? value : at;
  const floors = (entries: Record<string, string>) => Object.fromEntries(Object.entries(entries).map(([id, value]) => [id, floor(value)]));
  const { conversationReception, peerReception } = config;
  // Preserve the last membership decision independently of the fresh message
  // cutoff. Older paired groups may have only the original chat grant.
  const membershipEvents = { ...config.membershipEvents };
  for (const [id, since] of Object.entries(config.chats)) {
    if (id.startsWith("-")) membershipEvents[id] ??= { at: since };
  }
  return { ...config, senders: floors(config.senders), chats: floors(config.chats),
    membershipEvents: Object.keys(membershipEvents).length ? membershipEvents : undefined,
    peerReception: peerReception && { since: peerReception.since && floor(peerReception.since), chats: peerReception.chats && Object.fromEntries(
      Object.entries(peerReception.chats).map(([id, value]) => [id, value === false ? false as const : floor(value)])) },
    conversationReception: conversationReception && Object.fromEntries(Object.entries(conversationReception).map(([id, policy]) => {
      const allSince = policy.allSince && floor(policy.allSince);
      const topics = floors(policy.topics);
      // Only exceptions strictly earlier than the all-topics cutoff are meaningful.
      if (allSince) for (const [topic, since] of Object.entries(topics)) {
        if (Date.parse(since) === Date.parse(allSince)) delete topics[topic];
      }
      // Only a continuous grant can be withdrawn by an older, queued command.
      // Keep its original authorization boundary across repeated assignments.
      const withdrawalSince = { ...policy.withdrawalSince };
      for (const [sender, since] of Object.entries(policy.senders ?? {})) {
        const grant = Math.max(Date.parse(since), Date.parse(config.chats[id]), Date.parse(config.senders[sender]));
        if (grant < Date.parse(at)) withdrawalSince[sender] ??= new Date(grant).toISOString();
      }
      return [id, { ...policy, allSince, topics, ...(policy.senders && { senders: floors(policy.senders) }),
        ...(Object.keys(withdrawalSince).length && { withdrawalSince }) }];
    })) };
}

export function interruptedTelegramSetup(b: SessionRuntime, accounts: TelegramAccounts) {
  const pending = accounts.reservations().find(r => r.reservation.sessionId === b.id);
  return pending && (!pending.reservation.sessionFile || pending.reservation.sessionFile === b.file) ?
    "Telegram assignment incomplete. Select bot " + pending.botId + " in /bot-config and choose Finish setup." :
    "Telegram connection unavailable. Check ownership and reconnect in /bot-config.";
}

export async function linkTelegram(b: SessionRuntime, account: TelegramAccount, signal: AbortSignal,
  intent: { prior?: ProviderState["telegram"]; file?: string; replace?: TelegramReplacement },
  snapshot: BindingSnapshot, setup?: ManagedTelegramSetup, upgradeUploads = false) {
  const accounts = b.coordinator.registry();
  const observed = snapshot.reservation;
  const botId = account.botId;
  const { prior, file, replace } = intent;
  if (botId !== snapshot.configuration.policy.botId) throw new ConfigError("Selected bot changed. Reopen settings.");
  if (replace) await accounts.preflight(botId, snapshot, signal);
  const validate = async () => {
    const stored = await b.inbox.peekState();
    signal.throwIfAborted();
    const current = b.state?.telegram;
    if (!b.coordinator.bound(b) || !b.writer || b.blocked || b.file !== file ||
        prior?.active !== current?.active || prior?.activatedAt !== current?.activatedAt ||
        prior?.policyRevision !== current?.policyRevision ||
        (prior && current && !sameTelegramAuthorization(prior.config, current.config)) ||
        (stored ? !b.state || !samePersistedValue(stored, b.state) : !!b.state)) {
      throw new ConfigError("Saved session changed; reopen it before assigning the bot.");
    }
  };
  let run: TelegramRun | undefined;
  let claim: Awaited<ReturnType<TelegramAccounts["claimBinding"]>>;
  const settlePrior = async () => {
    if (prior && b.telegram.run === run && b.state?.telegram?.config.assignmentId === prior.config.assignmentId) stopTelegram(b);
    await run?.task;
  };
  let saved = false;
  try {
    claim = await b.coordinator.serialized(async () => {
      signal.throwIfAborted();
      if (!b.coordinator.bound(b) || b.blocked || !await b.coordinator.claimWriter(b)) throw new ConfigError("Session changed.");
      return accounts.claimBinding(botId, { sessionId: b.id, sessionFile: file }, snapshot, signal, setup, {
        replace, validate: async () => { await validate(); run = b.telegram.run; },
      });
    });
  } catch (error) {
    // Deletion can succeed even when a subsequent registry write fails.
    if (replace && !matchesTelegramOwner(accounts.reservation(replace.botId), replace.owner)) {
      await settlePrior();
      if (b.coordinator.bound(b) && !b.blocked) {
        const problem = new TelegramOwnershipError(interruptedTelegramSetup(b, accounts));
        telegramError(b, problem);
        throw problem;
      }
    }
    throw error;
  }
  try {
    // The registry has fenced both prior owners. Never wait for receiver work
    // (including historical reply commits) inside either serialization boundary.
    await settlePrior();
    const record = claim.configuration;
    const retained = projectTelegramConfig(record, claim.owner.assignmentId);
    // Descriptions may be newer in the former inbox. They never supply authority.
    if (observed) {
      try {
        const source = await assignedTelegram(b, botId, observed);
        if (source?.sessionFile === observed.sessionFile && source?.telegram.policyRevision === record.revision && source.telegram.config.metadata &&
            sameTelegramAuthorization(source.telegram.config, projectTelegramConfig(record, observed.assignmentId))) {
          retained.metadata = pruneTelegramMetadata({ ...retained, metadata: source.telegram.config.metadata });
        }
      } catch { /* Moving a configured bot does not require the former session. */ }
    }
    await b.coordinator.serialized(() => accounts.withAuthority(claim, async authority => {
      signal.throwIfAborted();
      await validate();
      await b.coordinator.reconcile(b);
      if (!claim.fence() || signal.aborted || b.blocked || !b.coordinator.bound(b)) return;
      const at = new Date().toISOString();
      let config = freshTelegramScope(retained, at);
      if (setup) {
        config = authorizeTelegramChat(config, setup.creatorId, setup.creatorId, at);
        config.operatorId = setup.creatorId;
        config.activityChatId = setup.creatorId;
      }
      const next: BoundTelegramState = Object.keys(config.senders).length && Object.keys(config.chats).length
        ? { ...b.coordinator.sessionHistory(b), telegram: { config, active: true, activatedAt: at } }
        : { ...b.coordinator.sessionHistory(b), telegram: { config, active: false } };
      if (await commitTelegramPolicy(b, authority, next, upgradeUploads ? policy => ({ ...policy, uploadGrant: { scope: "profile" } }) : undefined, record)) {
        saved = true;
        b.coordinator.clearProviderDiagnostics(b, "telegram");
        if (observed) b.telegram.movingAssignment = claim.owner.assignmentId;
        b.coordinator.status(b);
      }
    }, signal));
  } finally {
    await claim.close();
    if (!saved && b.coordinator.bound(b) && !b.blocked) {
      telegramError(b, new TelegramOwnershipError(interruptedTelegramSetup(b, accounts)));
    }
  }
  if (saved && !signal.aborted && b.state?.telegram?.active && b.state.telegram.config.assignmentId === claim.owner.assignmentId) startTelegram(b);
  return saved;
}

function authorizeTelegramChat(config: TelegramConfig, senderId: string, chatId: string, at: string): TelegramConfig {
  return { ...config, senders: { ...config.senders, [senderId]: config.senders[senderId] ?? at },
    chats: { ...config.chats, [chatId]: config.chats[chatId] ?? at } };
}

export const telegramReceptionDisclosure = "Messages may start AI runs and incur costs, reach your model provider, remain in session and inbox history, and receive public replies or feedback. " +
  "You are responsible for providing privacy information, obtaining required consent for this conversation, honoring withdrawals and complying with Telegram’s terms and applicable laws.";
export const telegramDisclosure = "When you add the bot to a group, it can follow your ordinary messages and receive other bots’ messages. " +
  telegramReceptionDisclosure +
  "\n\nYour private chat shows typing when this Pi session is working, including work started elsewhere.";

export async function pairTelegram(b: SessionRuntime, account: TelegramAccount, kind: "private" | "group", commandSignal: AbortSignal) {
  const state = b.state;
  const manager = account.role === "manager";
  if (!manager && (!hasTelegram(state) || state.telegram.config.botId !== account.botId)) throw new ConfigError("Select and bind this Telegram account first.");
  if (!manager) await settleTelegram(b);
  const accounts = b.coordinator.registry();
  const signal = commandSignal;
  try {
    signal.throwIfAborted();
    const operation = await accounts.open(account.botId, manager ? undefined : telegramOwner(b), signal);
    try {
      const fence = () => {
        if (!b.coordinator.bound(b) || signal.aborted || !operation.fence() || (!manager &&
            (b.blocked || b.telegram.policyApplying || !hasTelegram(b.state) || b.state.telegram.config.botId !== account.botId ||
              b.state.telegram.config.assignmentId !== state?.telegram?.config.assignmentId ||
              (state?.telegram?.active && !b.state.telegram.active)))) {
          throw new TelegramError("conflict");
        }
      };
      const refreshed = manager ? undefined : await b.coordinator.serialized(() => accounts.withAuthority(operation, async authority => {
        const latest = await readOwnedTelegram(b, account.botId, fence);
        if (latest.telegram.policyRevision !== state?.telegram?.policyRevision) throw new TelegramError("conflict");
        return applyRegisteredPolicy(b, latest, authority);
      }, signal));
      if (refreshed && !refreshed.telegram.active && refreshed.telegram.activatedAt && telegramReady(refreshed)) {
        throw new ConfigError("Resume the paused listener with /bot before pairing, so its authorized backlog is preserved.");
      }
      const informedSetup = !manager && kind === "private" && !refreshed?.telegram.activatedAt;
      if (kind === "group") {
        if (!refreshed || !Object.keys(refreshed.telegram.config.senders).length) throw new ConfigError("Pair a private chat before enrolling a group.");
        if (!await b.ctx.ui.confirm("Recover Telegram group connection?",
          "Normally add the bot directly in Telegram. Use this link if an enrollment event was missed. " +
          "New groups follow the verified operator if they connect the group; existing reception restrictions are preserved. " +
          telegramReceptionDisclosure +
          " If needed, remove and re-add the bot after BotFather privacy changes.", { signal })) return;
        fence();
        if (!operation.identity.canReadAllGroupMessages) await accounts.setGroupReception(operation, signal);
      }
      // Normal updates during finite pairing can durably change authorization, even
      // after another commit has replaced the original state object.
      let expected = refreshed?.telegram.config;
      let revision = refreshed?.telegram.policyRevision;
      const pair = createTelegramPairing(operation, { kind, authorizedHumans: kind === "group" && refreshed ? Object.keys(refreshed.telegram.config.senders) : [] });
      let saved = false;
      const expired = await waitForTelegram(b.ctx, signal, "Waiting for Telegram pairing\n" + pair.url +
        (kind === "private" ? "\nOpen in Telegram and press Start." : "\nOpen in Telegram and select the group."), async (signal, cancel) => {
        const check = () => { signal.throwIfAborted(); fence(); };
        await pollTelegram(operation.client, { signal, fence: check,
          retryInitialConflict: !manager && b.telegram.movingAssignment === state?.telegram?.config.assignmentId, allowedUpdates: manager ? ["message"] : ["message", "message_reaction", "my_chat_member", "callback_query"],
          shouldStop: () => saved,
          handle: update => pair.handle(update, async ({ senderId, chatId, context, triggeredAt }, pairingFence) => {
            const initial = !manager && !refreshed?.telegram.activatedAt && kind === "private";
            if (!await b.ctx.ui.confirm(initial ? "Connect " + telegramBotLabel(operation.identity, true) + "?" : manager ? "Connect creation account?" : "Connect Telegram chat?", (informedSetup ? "Your Telegram user: " : "Telegram user: ") + peerLabel(context?.sender, senderId, "Sender") +
              (kind === "group" ? "\nChat: " + peerLabel(context?.chat, chatId, "Chat") : "") +
              (informedSetup ? "\n\n" + telegramDisclosure : ""), { signal })) {
              cancel();
              throw new ConfigError("Pairing was not confirmed.");
            }
            await b.coordinator.serialized(async () => {
              check();
              if (!pairingFence()) throw new TelegramError("conflict");
              if (manager) accounts.setManagerCreator(operation, senderId);
              else await accounts.withAuthority(operation, async authority => {
                const latest = await readOwnedTelegram(b, account.botId, check);
                if (!pairingFence() || !refreshed || latest.telegram.active !== refreshed.telegram.active || latest.telegram.activatedAt !== refreshed.telegram.activatedAt ||
                    latest.telegram.policyRevision !== revision || !expected || !sameTelegramAuthorization(latest.telegram.config, expected) || (kind === "group" && !Object.hasOwn(latest.telegram.config.senders, senderId))) {
                  throw new TelegramError("conflict");
                }
                const at = new Date().toISOString();
                let config = authorizeTelegramChat(latest.telegram.config, senderId, chatId, at);
                if (kind === "group" && !Object.hasOwn(latest.telegram.config.chats, chatId)) {
                  const prior = config.membershipEvents?.[chatId];
                  if (!prior || Date.parse(at) > Date.parse(prior.at)) config.membershipEvents = { ...config.membershipEvents, [chatId]: { at } };
                  config.conversationReception = { ...config.conversationReception, [chatId]: { allSince: at, topics: {},
                    ...(senderId === config.operatorId && { senders: { [senderId]: at } }) } };
                }
                if (informedSetup) {
                  config.operatorId = senderId;
                  config.activityChatId = senderId;
                }
                const configured = { ...latest, telegram: { ...latest.telegram, config: context ? observeTelegram(config, {
                  chatId, senderId, context, triggeredAt: triggeredAt ?? at,
                }) : config } };
                // First private pairing explicitly authorizes listening. Save
                // authorization and activation together before ACK; an existing
                // intentionally paused binding does not acquire a new activation.
                const next = !latest.telegram.activatedAt && kind === "private"
                  ? { ...configured, telegram: { ...configured.telegram, active: true as const, activatedAt: at } } : configured;
                if (!await commitTelegramPolicy(b, authority, next)) throw new TelegramError("held");
              }, signal);
              saved = true;
            });
          }, update => manager ? undefined : admitTelegram(b, operation, update, check, signal, config => {
            expected = config;
            revision = b.state?.telegram?.policyRevision;
          })),
        });
      });
      if (saved && b.coordinator.bound(b)) b.ctx.ui.notify(manager ? "Bot creation account connected." :
        "Telegram chat connected." + (b.state?.telegram?.active ? " Listening starts after verification." : " This bot remains paused."), "info");
      else if (expired && b.coordinator.bound(b)) {
        if (manager) throw new ConfigError("Creation account verification expired.");
        b.ctx.ui.notify("Telegram pairing expired. Open the bot to try again.", "warning");
      }
      return saved;
    } finally { await operation.close(); }
  } finally { if (!manager && !commandSignal.aborted && b.state?.telegram?.active) startTelegram(b); }
}

export async function registerManaged(b: SessionRuntime, manager: TelegramAccount, commandSignal: AbortSignal) {
  const accounts = b.coordinator.registry();
  const signal = commandSignal;
  const operation = await accounts.open(manager.botId, undefined, signal);
  try {
    const fence = () => { if (!b.coordinator.bound(b) || signal.aborted || !operation.fence()) throw new TelegramError("conflict"); };
    fence();
    if (!operation.identity.canManageBots) {
      if (!await b.ctx.ui.confirm("Allow bot creation?", "This creation account can retrieve tokens for the bots it manages.", { signal })) return;
      fence();
      await accounts.setManagementEnabled(operation, signal);
    }
    const suggestion = suggestBotName();
    const creationObserved = suggestion.displayName;
    const creationSnapshot: EditorSnapshot = { generation: "", revision: "", targetIds: ["default"],
      observed: [{ id: "default", name: creationObserved, shown: creationObserved, readable: true }], ambiguousOperationIds: [] };
    let creationEdit: DisplayNameCommit | undefined;
    const edited = await editDisplayName(b.ctx, signal, {
      provider: "telegram", limit: displayNameLimits.telegram,
      scopeLine: "Telegram default display name — shown in every chat except dedicated language names.",
      audienceLine: "Visible to everyone who can see this bot in Telegram.",
      prefill: { kind: "source", value: "{bot_name} · Pi Bots" },
      initial: creationSnapshot, creation: true,
      resolve: needed => {
        invalidateDisplayNameContext();
        return resolveDisplayNameValues(needed, { provider: "telegram", botId: "", cwd: b.ctx.cwd,
          sessionName: telegramSessionName(b), generatedName: suggestion.nickname, signal });
      },
      disclosures: ["The rendered name and suggested handle are sent to Telegram when the creation link opens. Telegram creates the bot with that public name."],
      snapshot: async () => creationSnapshot,
      commit: async edit => { creationEdit = edit; return [{ targetId: "default", kind: "saved" }]; },
    });
    fence();
    if (!Array.isArray(edited) || !creationEdit) return;
    const renderedName = creationEdit.kind === "dynamic" ? creationEdit.previewedValue : creationEdit.value;
    const url = accounts.managedBotLink(operation, undefined, renderedName, suggestion.nickname);
    let registered: RegisteredTelegramAccount | undefined;
    const expired = await waitForTelegram(b.ctx, signal, "Waiting for Telegram bot registration\n\n" + url +
      "\n\nSuggested public display name: " + renderedName +
      "\nFinish registration in Telegram or recover an existing registration.", async signal => {
      const check = () => { signal.throwIfAborted(); fence(); };
      await pollTelegram(operation.client, { signal, fence: check, allowedUpdates: ["managed_bot"], shouldStop: () => !!registered,
        handle: async update => {
          check();
          const account = await accounts.registerManaged(operation, update, signal);
          if (!account) return;
          registered = account;
          b.ctx.ui.notify("Telegram bot " + telegramBotLabel(account) + (account.needsAttention ? " needs token revalidation." : " registered locally."), "info");
        },
      });
    });
    if (!registered && expired && b.coordinator.bound(b)) throw new ConfigError("Telegram registration expired. If you already created a bot, import its token.");
    if (registered?.fresh && registered.managedSetup && !registered.needsAttention) {
      fence();
      const setup = registered.managedSetup;
      const shown = (value: string) => value.length > 80 ? value.slice(0, 80) + "…" : value;
      let observed: string | undefined;
      try { observed = await accounts.observedDisplayName(setup.botId, setup.generation, signal); }
      catch {
        b.ctx.ui.notify("Telegram display name for @" + registered.username + " (" + setup.botId + ") could not be verified; no name settings were attached.", "warning");
      }
      fence();
      if (observed !== undefined && observed !== renderedName) {
        b.ctx.ui.notify("Telegram name for @" + registered.username + " (" + setup.botId + ") shows \"" + shown(observed) + "\", not the suggested name. It was left unchanged and no automatic naming was attached; use the Display name field to edit it.", "warning");
      } else if (observed !== undefined && creationEdit.kind === "dynamic") {
        const automated = await b.ctx.ui.confirm("Automatically update this bot's display name?",
          "Bot @" + registered.username + " (" + setup.botId + ") currently shows \"" + shown(observed) + "\". " +
          "Pi Bots can automatically set its Telegram default display name to \"" + shown(renderedName) + "\" (source: " + creationEdit.source + ") and update it when this session's context changes. " +
          "The name is public. Declining leaves the current name unchanged.", { signal });
        fence();
        try {
          await accounts.attachCreatedDisplayName(setup, suggestion.nickname, automated ? creationEdit.source : undefined, observed, signal);
        } catch {
          b.ctx.ui.notify("Telegram display-name settings for @" + registered.username + " could not be saved; use the Display name field to edit it.", "warning");
        }
      } else if (observed !== undefined) {
        try { await accounts.attachCreatedDisplayName(setup, suggestion.nickname, undefined, observed, signal); }
        catch { b.ctx.ui.notify("Telegram display-name settings for @" + registered.username + " could not be saved; use the Display name field to edit it.", "warning"); }
      }
    }
    return registered;
  } finally { await operation.close(); }
}

export async function unbindTelegram(b: SessionRuntime, signal: AbortSignal, expected?: BindingSnapshot) {
  const state = b.state;
  if (!hasTelegram(state)) return false;
  const accounts = b.coordinator.registry();
  const former = telegramOwner(b);
  const disconnected = (state: ProviderState) => ({ ...state, telegram: undefined });
  let saved: boolean;
  if (matchesTelegramOwner(accounts.reservation(state.telegram.config.botId), former)) {
    saved = await editTelegramBinding(b, disconnected, signal, expected);
    if (saved) accounts.unreserve(state.telegram.config.botId, former);
  } else {
    await settleTelegram(b);
    saved = await b.coordinator.serialized(() => accounts.detachMoved(state.telegram.config.botId, former, async () => {
      if (!b.coordinator.bound(b) || b.blocked || signal.aborted) return false;
      const observed = await b.inbox.peekState();
      if (!hasTelegram(observed) || !b.state || !samePersistedValue(observed, b.state) ||
          !sameTelegramAuthorization(observed.telegram.config, state.telegram.config)) throw new ConfigError("Saved session changed; reopen it.");
      if (signal.aborted || !b.coordinator.bound(b)) return false;
      return b.coordinator.commit(b, disconnected(observed));
    }, signal));
  }
  if (saved) b.coordinator.clearProviderDiagnostics(b, "telegram");
  b.coordinator.status(b);
  return saved;
}

export async function removeTelegram(b: SessionRuntime, botId: string, observed: ReturnType<TelegramAccounts["removalSnapshot"]>, signal: AbortSignal) {
  const accounts = b.coordinator.registry();
  const local = hasTelegram(b.state) && b.state.telegram.config.botId === botId ? b.state : undefined;
  if (local) await settleTelegram(b);
  let detached = false;
  try {
    return await b.coordinator.serialized(() => accounts.removeRegistration(botId, observed, async () => {
      if (!b.coordinator.bound(b) || b.blocked || signal.aborted) return false;
      if (!local) {
        // A reservation for this session without a matching binding is interrupted setup.
        if (observed.reservation?.sessionId === b.id && await assignedTelegram(b, botId, observed.reservation)) {
          throw new ConfigError("Saved session changed; reopen it before removing this bot.");
        }
        return b.coordinator.bound(b) && !signal.aborted;
      }
      const snapshot = await b.inbox.peekState();
      if (!hasTelegram(snapshot) || snapshot.telegram.config.botId !== botId ||
          snapshot.telegram.config.assignmentId !== local.telegram.config.assignmentId || !b.coordinator.bound(b) || signal.aborted) {
        throw new ConfigError("Saved session changed; reopen it before removing this bot.");
      }
      if (accounts.reservations().some(r => r.botId !== botId && r.reservation.sessionId === b.id)) {
        throw new ConfigError("Session assignment changed. Reopen the session or repair its incomplete assignment.");
      }
      if (!b.state || !samePersistedValue(snapshot, b.state)) return false;
      await b.coordinator.reconcile(b);
      if (!b.coordinator.bound(b) || b.blocked || signal.aborted) return false;
      detached = await b.coordinator.commit(b, { ...b.state!, telegram: undefined });
      if (detached) {
        b.coordinator.clearProviderDiagnostics(b, "telegram");
        b.coordinator.status(b);
      }
      return detached;
    }, signal));
  } catch (error) {
    if (detached) throw new ConfigError("Session disconnected; registry cleanup failed. Select the bot again to finish removal.");
    if (local && b.coordinator.bound(b) && !b.blocked) {
      b.telegram.problem = { kind: "blocked", detail: "Removal did not complete; check the assignment and retry." };
      b.coordinator.status(b);
    }
    throw error;
  }
}

export async function activateTelegram(b: SessionRuntime, signal: AbortSignal) {
  if (observeTelegramMove(b)) { b.coordinator.status(b); return; }
  if (!hasTelegram(b.state) || !Object.keys(b.state.telegram.config.senders).length || !Object.keys(b.state.telegram.config.chats).length) {
    throw new ConfigError("Select an account and connect a chat before starting.");
  }
  if (telegramLive(b, b.telegram.run) && b.state.telegram.active) return;
  if (await editTelegramBinding(b, state => {
    if (!Object.keys(state.telegram.config.senders).length || !Object.keys(state.telegram.config.chats).length) {
      throw new ConfigError("Connect a chat before starting.");
    }
    if (state.telegram.activatedAt) return { ...state, telegram: { ...state.telegram, active: true, activatedAt: state.telegram.activatedAt } };
    const at = new Date().toISOString();
    return { ...state, telegram: { ...state.telegram, active: true, activatedAt: at, config: freshTelegramScope(state.telegram.config, at) } };
  }, signal)) startTelegram(b);
}
