import { resolve } from "node:path";
import timers from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Inbox, envelope } from "../core/inbox.ts";
import {
  digest, fileArtifact, hash, isTelegramRecord, samePersistedValue, hasTelegram, type BoundTelegramState, type ProviderRecord,
  type ProviderState, type TelegramState, ConfigError,
} from "../core/model.ts";
import {
  projectTelegramConfig, validTelegramBotConfiguration, validateTelegramBinding, pruneTelegramMetadata, type TelegramBotPolicy, type TelegramBotConfiguration,
  eligibleActivityChat, applyTelegramMembership, migrateTelegramChat, updateConversationSenders,
  telegramFiles, telegramFencedAssignment, telegramPeerSince, telegramReceptionExclusion, telegramConversationSnapshot, type TelegramConfig,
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
  decodeTelegramUpdate, pollTelegram, selectTelegramPublication, waitTelegramRetry, type TelegramUpdate,
} from "./telegram.ts";
import { waitForTelegram } from "../settings.ts";
import { generateAvatar } from "./avatar.ts";
import { shuffleAvatar } from "../core/avatar.ts";
import type { SessionRuntime, SessionCoordinator } from "../core/session.ts";
import { prepareLocalFile, published, WritePreparationError, type AttachmentInput, type ReplyTransaction } from "../core/publication.ts";
import { peerLabel, telegramChatLabel, telegramBotLabel } from "../presentation.ts";

import { TelegramMailbox } from "./mailbox.ts";
import { drainTelegramMailbox, runSharedReceiver, subscribeTelegramBinding, waitingTelegramTopics } from "./receiver.ts";
import { TopicBudget, TopicDeferred, TopicPreflightError, TopicOutput, TopicRenamer, topicColor, topicTitle } from "./topic-output.ts";
import { topicScope, type TopicAssignment, type TopicLink, type TopicProvisioner, type TopicScope, type TopicSnapshot } from "./topics.ts";

export type TelegramRuntime = {
  run?: TelegramRun;
  policyApplying?: boolean;
  changingMode?: boolean;
  activity?: Activity;
  typingCooldown?: { botId: string; assignmentId: string; until: number };
  contact?: { botId: string; assignmentId: string; at: string; observed: number; ownsReceiver: () => boolean };
  feedbackProblems?: Map<string, string>;
  unsupported?: Map<string, number>;
  epoch?: number;
  verificationPending?: boolean;
  movedAssignment?: string;
  removing?: { assignmentId: string; done: Promise<boolean> };
  registryWatch?: { botId: string; root: string; close(): void };
  movingAssignment?: string;
  problem?: { kind: "retrying" | "blocked"; detail: string; label?: string };
  visibilityWarnings?: { assignmentId: string; group?: boolean; peer?: boolean };
};

type TelegramRun = {
  controller: AbortController;
  operation?: TelegramOperation;
  topic?: { scope: TopicScope; output: TopicOutput };
  rename?: TopicRenamer;
  nameChanged?: boolean;
  ownerFile?: string;
  task?: Promise<void>;
  typingTask?: Promise<void>;
  ready?: boolean;
  feedback?: boolean;
  feedbackDeferredUntil?: number;
  metadataRefresh?: Promise<void>;
  avatarTask?: Promise<void>;
  metadataDue?: Map<string, number>;
  metadataCooldown?: number;
  groupVisibility?: string;
  peerVisibility?: string;
  peerObservation?: Map<string, string>;
  uploading?: { id: string; reserved: Promise<void> };
  writes: Map<Promise<unknown>, string | undefined>;
};

function observeTelegramContact(b: SessionRuntime, ownsReceiver: () => boolean) {
  const config = b.state?.telegram?.config;
  if (config?.assignmentId) b.telegram.contact = { botId: config.botId, assignmentId: config.assignmentId,
    at: new Date().toISOString(), observed: performance.now(), ownsReceiver };
}

/** Read on explicit inspection, never from a render callback. */
function telegramReceptionEvidence(b: SessionRuntime, botId: string, assignmentId: string | undefined, claimed: boolean) {
  const contact = b.telegram.contact;
  const local = contact?.botId === botId && contact.assignmentId === assignmentId ? contact : undefined;
  let recent = false;
  try {
    // Successful polls normally complete within 30 seconds; a stale sample is not liveness.
    recent = !!local && performance.now() - local.observed < 60_000 && local.ownsReceiver() && !b.telegram.problem;
  } catch { /* Lost or unverifiable authority. */ }
  return { recent, claimed, contact: local?.at };
}

export async function inspectTelegramStatus(b: SessionRuntime, signal: AbortSignal) {
  const binding = b.state?.telegram;
  if (!binding) return;
  const { botId, assignmentId, privateTopicId } = binding.config;
  const accounts = b.coordinator.registry();
  let claimed = false;
  let waiting: number | "unavailable" | undefined = privateTopicId ? "unavailable" : undefined;
  let owned = false;
  try {
    claimed = accounts.receiverClaimed(botId);
    owned = b.coordinator.ownsTelegram(b, accounts, botId);
    if (privateTopicId && owned) {
      const scope = b.coordinator.topicScope(b);
      const snapshot = accounts.topics.snapshot(botId);
      const link = snapshot.links.find(item => item.topicId === scope.topicId);
      if (link && samePersistedValue(topicScope(snapshot, link), scope)) {
        waiting = await waitingTelegramTopics(accounts, new TelegramMailbox(b.coordinator.agentDir()), snapshot, link, signal);
        owned = b.coordinator.ownsTelegram(b, accounts, botId);
      }
    }
  } catch { /* Unavailable, never assume an empty mailbox or verified receiver. */ }
  if (signal.aborted || b.state?.telegram !== binding) return;
  return { ...telegramReceptionEvidence(b, botId, owned ? assignmentId : undefined, claimed), waiting: owned ? waiting : privateTopicId ? "unavailable" as const : undefined };
}

export const telegramOwner = (b: SessionRuntime): TelegramOwner => {
  if (!b.state?.telegram) throw new TelegramError("conflict");
  return { sessionId: b.id, sessionFile: b.file, assignmentId: b.state.telegram.config.assignmentId };
};

function sameTelegramAuthorization(a: TelegramState["telegram"]["config"], b: TelegramState["telegram"]["config"]) {
  // Shared capability revisions have their own operation fences; neither
  // changing typing nor revoking files should invalidate ordinary text.
  const authority = (config: typeof a) => ({ ...config, metadata: undefined,
    ...(config.privateTopicId && { activityChatId: undefined, uploadsEnabled: undefined }) });
  return samePersistedValue(authority(a), authority(b));
}

const telegramOwns = (b: SessionRuntime, run: TelegramRun | undefined) => Boolean(run && b.telegram.run === run && b.coordinator.bound(b) &&
  !b.blocked && !run.controller.signal.aborted && run.operation?.fence());
export const telegramLive = (b: SessionRuntime, run: TelegramRun | undefined) => !!run?.ready && !b.telegram.policyApplying && !!b.state?.telegram?.policyRevision && telegramOwns(b, run);

type Activity = {
  run: TelegramRun;
  operation: TelegramOperation;
  controller: AbortController;
  botId: string;
  assignmentId: string;
  activatedAt: string;
  policyRevision: string;
  chatId: string;
  senderSince: string;
  chatSince: string;
  topic?: TelegramRun["topic"];
  writer?: SessionRuntime["writer"];
};

// Output permission and verified routing do not depend on reception health or current work.
function typingBinding(b: SessionRuntime, run: TelegramRun | undefined) {
  const binding = b.state?.telegram;
  if (!binding?.active || !binding.policyRevision || !binding.config.writesEnabled ||
      !run?.operation || !telegramLive(b, run)) return;
  const { config } = binding;
  const chatId = config.activityChatId;
  const { topic, operation } = run;
  if (config.privateTopicId !== undefined || topic) {
    if (!topic || !operation.identity.hasTopicsEnabled || !chatId) return;
    const { scope } = topic;
    if (scope.topicId !== config.privateTopicId || scope.botId !== config.botId || scope.botId !== operation.identity.botId ||
        scope.chatId !== config.operatorId || scope.chatId !== chatId || scope.assignmentId !== config.assignmentId ||
        scope.revision !== binding.policyRevision || !b.topicAuthority || !samePersistedValue(scope, b.topicAuthority) ||
        !topic.output.fence("typing")) return;
    let revision;
    try { revision = b.coordinator.registry().topics.consent(scope, "typing"); } catch { return; }
    if (!revision) return;
    return { ...binding, policyRevision: revision, chatId, topic };
  }
  if (operation.identity.hasTopicsEnabled || !chatId || !eligibleActivityChat(config, chatId)) return;
  const chat = config.metadata?.chats[chatId];
  if (chat?.isForum || Object.keys(chat?.topics ?? {}).length) return;
  return { ...binding, policyRevision: binding.policyRevision, chatId, topic: undefined };
}

export function telegramTopicTypingAvailable(b: SessionRuntime, scope?: TopicScope): boolean {
  const topic = typingBinding(b, b.telegram.run)?.topic;
  return !!topic && (!scope || samePersistedValue(scope, topic.scope));
}

function activityCurrent(b: SessionRuntime, a: Activity) {
  if (!b.working || b.telegram.activity !== a || a.controller.signal.aborted || a.run.operation !== a.operation ||
      (a.topic && a.writer !== b.writer)) return false;
  const binding = typingBinding(b, a.run);
  return !!binding && binding.topic === a.topic && binding.activatedAt === a.activatedAt && binding.policyRevision === a.policyRevision &&
    binding.config.botId === a.botId && binding.config.assignmentId === a.assignmentId && binding.chatId === a.chatId &&
    binding.config.senders[a.chatId] === a.senderSince && binding.config.chats[a.chatId] === a.chatSince;
}

function stopTyping(b: SessionRuntime) {
  b.telegram.activity?.controller.abort();
  b.telegram.activity = undefined;
}

export function reconcileTelegramActivity(b: SessionRuntime) {
  if (b.telegram.activity && activityCurrent(b, b.telegram.activity)) return;
  stopTyping(b);
  const run = b.telegram.run;
  const binding = b.working && typingBinding(b, run);
  if (!binding || !run?.operation) return;
  const { activatedAt, policyRevision, config, chatId, topic } = binding;
  const a: Activity = { run, operation: run.operation, controller: new AbortController(), activatedAt, policyRevision, chatId, topic,
    writer: topic ? b.writer : undefined, botId: config.botId, assignmentId: config.assignmentId, senderSince: config.senders[chatId], chatSince: config.chats[chatId] };
  b.telegram.activity = a;
  const first = performance.now() + 1_000;
  // Cancel the previous generation immediately, but don't overlap its request.
  const task = (run.typingTask ?? Promise.resolve()).then(() => refreshTyping(b, a, first)).catch(() => {}).finally(() => {
    if (run.typingTask === task) run.typingTask = undefined;
    if (b.telegram.activity === a) stopTyping(b);
  });
  run.typingTask = task;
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

async function refreshTyping(b: SessionRuntime, a: Activity, next: number) {
  const { run, operation, botId, assignmentId, chatId, topic } = a;
  const signal = AbortSignal.any([a.controller.signal, run.controller.signal]);
  while (activityCurrent(b, a)) {
    const limit = b.telegram.typingCooldown;
    const until = limit?.botId === botId && limit.assignmentId === assignmentId ? limit.until : 0;
    const wait = Math.max(next - performance.now(), until - performance.now(), (run.metadataCooldown ?? 0) - Date.now());
    if (wait > 0) {
      await timers.setTimeout(Math.min(Math.ceil(wait), 2_000_000_000), undefined, { signal, ref: false });
      continue;
    }
    next = performance.now() + 4_000;
    try {
      if (topic) await topic.output.typing(() => activityCurrent(b, a), signal);
      else await operation.client.typing({ botId, chatId }, signal);
    } catch (error) {
      if (!activityCurrent(b, a) || !(error instanceof TelegramError)) return;
      if (topic) {
        if (error.kind === "rate_limited") {
          // Shared flood evidence is recorded at output, even for a cancelled pulse.
          // Also defer this task if the remote deadline could not be persisted.
          next = Math.max(next, performance.now() + (error.retryAfter ?? 60) * 1000);
        } else if (error.kind === "cancelled" || error.kind === "topic_unavailable" || error.kind === "private_chat" ||
            error.kind === "invalid_response" || (error instanceof TopicPreflightError && error.kind === "conflict")) return;
      } else if (error.kind === "rate_limited") deferTyping(b, run, error);
      if (error.kind === "credential" || error.kind === "conflict") {
        telegramError(b, error);
        run.controller.abort();
        return;
      }
      if (error.kind === "rejected" || error.kind === "invalid_request") return;
    }
    next = Math.max(next, performance.now() + (topic ? 4_000 : 500));
  }
}

export function telegramWrite(coordinator: SessionCoordinator, ctx: ExtensionContext, cancellation?: AbortSignal) {
  const b = coordinator.current;
  if (!b?.file || b.file !== ctx.sessionManager.getSessionFile() || b.id !== ctx.sessionManager.getSessionId() ||
      !b.state?.telegram?.active || !b.state.telegram.config.writesEnabled || !telegramLive(b, b.telegram.run)) return;
  const run = b.telegram.run!;
  if (run.topic && !run.topic.output.fence("send")) return;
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
  return { b, run, operation, signal, sameSession, assertLive, ctx, assignmentId: config.assignmentId,
    fencedAssignment: telegramFencedAssignment(config), uploadsEnabled: config.uploadsEnabled };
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

async function updateAvatar(lock: Pick<TelegramOperation, "fence" | "close">,
  budget: TopicBudget, signal: AbortSignal, shuffle: boolean,
  prepare: (check: () => void) => Promise<{ client: Pick<TelegramOperation["client"], "setProfilePhoto">; handle: string } | undefined>,
  sessionFence?: () => void) {
  let uncertain = false;
  const fence = () => {
    signal.throwIfAborted();
    if (!lock.fence()) throw new TelegramError("conflict", true);
    sessionFence?.();
    budget.check();
  };
  try {
    fence();
    const target = await prepare(fence);
    if (!target) return;
    let bytes: Buffer;
    try { bytes = shuffle ? shuffleAvatar() : generateAvatar(target.handle); }
    catch { throw new ConfigError("Telegram avatar generation failed. Install Pi Bots dependencies (npm ci in a checkout)."); }
    fence();
    // Only a possible submission should retain the exact-nonce lock.
    try { await target.client.setProfilePhoto(bytes, signal); }
    catch (error) {
      if (error instanceof TelegramError && error.definitive) throw error;
      uncertain = true;
      throw new ConfigError("Telegram avatar update unconfirmed. Check the profile before recovering the avatar lock.", { cause: error });
    }
    fence();
  } catch (error) {
    await budget.observe(uncertain && error instanceof ConfigError ? error.cause : error);
    throw error;
  } finally {
    if (!uncertain) await lock.close();
  }
}

/** Capture the registration before any confirmation, not a session or receiver claim. */
export function telegramProfileActions(b: SessionRuntime, botId: string) {
  const { coordinator } = b;
  const live = () => b.ctx.hasUI && coordinator.bound(b) && !b.blocked && !b.life.signal.aborted;
  const profile = coordinator.registry().profile(botId, live);
  const budget = new TopicBudget(coordinator.agentDir(), botId);
  const cancel = (signal: AbortSignal) => AbortSignal.any([signal, b.life.signal]);
  return {
    identity: profile.identity,
    async refresh(signal: AbortSignal) {
      const stop = cancel(signal);
      const fence = () => {
        stop.throwIfAborted();
        if (!profile.fence()) throw new TelegramError("conflict", true);
      };
      budget.check();
      const identity = await profile.client.getMe(stop).catch(async error => {
        await budget.observe(error);
        throw error;
      });
      fence();
      // Never claim a writer or project settings for a sibling.
      const assignmentId = b.state?.telegram?.config.assignmentId;
      const owns = () => !!assignmentId && b.state?.telegram?.config.botId === botId &&
        b.state.telegram.config.assignmentId === assignmentId && !!b.writer?.fence() && coordinator.ownsTelegram(b, coordinator.registry(), botId);
      if (!owns()) return;
      const project = () => {
        if (stop.aborted || !profile.fence() || !owns()) throw new ConfigError("Telegram profile changed. Reopen settings.");
      };
      const run = b.telegram.run;
      await coordinator.serialized(() => projectTelegramIdentity(b, botId,
        !run?.topic && run?.operation?.identity.botId === botId && telegramLive(b, run) ? run.operation.identity : identity, project));
      coordinator.status(b);
      if (run?.operation?.identity.botId === botId && !run.metadataRefresh) {
        // The details menu need not wait for optional reads.
        refreshTelegramProfile(b, run, { client: profile.client, identity }, stop);
      }
    },
    async avatar(signal: AbortSignal, shuffle: boolean) {
      const stop = cancel(signal);
      budget.check();
      const lock = await profile.claimAvatar(stop);
      if (!lock) return;
      await updateAvatar(lock, budget, stop, shuffle, async () =>
        ({ client: lock.client, handle: (await lock.client.getMe()).username }));
    },
  };
}

export function initialTopicAvatar(b: SessionRuntime) {
  const run = b.telegram.run;
  const writer = b.writer;
  if (!run?.topic || !run.ready || run.avatarTask || !writer) return;
  const { signal } = run.controller;
  const { scope } = run.topic;
  const live = () => {
    try {
      return !b.life.signal.aborted && !b.telegram.changingMode && !b.telegram.policyApplying &&
        b.writer === writer && writer.fence() && telegramLive(b, run) && samePersistedValue(scope, b.coordinator.topicScope(b));
    } catch { return false; }
  };
  void trackAvatar(run, (async () => {
    const accounts = b.coordinator.registry();
    const { botId, generation } = scope;
    const { registrationId } = accounts.topics.snapshot(botId);
    const lock = await accounts.claimSharedAvatar(scope, registrationId, live, signal);
    if (!lock) return;
    await updateAvatar(lock, new TopicBudget(b.coordinator.agentDir(), botId), signal, false, async check => {
      const client = accounts.sharedClient(botId, generation, lock.fence);
      const identity = await verifyTopicClient(client, botId, signal);
      check();
      if (!await client.hasProfilePhoto(signal)) return { client, handle: identity.username };
    });
  })()).catch(error => {
    if (telegramLive(b, run)) b.ctx.ui?.notify(error instanceof ConfigError ? error.message :
      "Telegram avatar setup skipped. Check the profile before updating manually.", "warning");
  });
}

function initialAvatar(b: SessionRuntime, accounts: TelegramAccounts, run: TelegramRun, operation: TelegramOperation, fence: () => void) {
  const signal = run.controller.signal;
  void trackAvatar(run, (async () => {
    fence();
    const lock = await accounts.claimDedicatedAvatarSetup(operation, signal);
    if (!lock) return;
    await updateAvatar(lock, new TopicBudget(b.coordinator.agentDir(), operation.identity.botId), signal, false, async () => {
      if (!await operation.client.hasProfilePhoto(signal)) return { client: operation.client, handle: operation.identity.username };
    }, fence);
  })()).catch(error => {
    if (!signal.aborted && b.coordinator.bound(b) && operation.fence()) {
      b.ctx.ui.notify(error instanceof ConfigError ? error.message :
        "Telegram avatar setup skipped. Check the profile before updating manually.", "warning");
    }
  });
}


export function stopTelegram(b: SessionRuntime) {
  b.telegram.epoch = (b.telegram.epoch ?? 0) + 1;
  stopTyping(b);
  b.telegram.run?.controller.abort();
}

export async function settleTelegram(b: SessionRuntime) {
  const run = b.telegram.run;
  stopTelegram(b);
  await run?.task;
}

/** Refresh only this writer’s projection, never a sibling inbox. */
export async function refreshTopicPolicy(b: SessionRuntime) {
  const scope = b.topicAuthority;
  if (!scope || !b.writer || b.blocked || !b.coordinator.bound(b)) return;
  await b.coordinator.serialized(async () => {
    if (b.topicAuthority !== scope || !b.coordinator.bound(b) || b.blocked ||
        b.state?.telegram?.config.assignmentId !== scope.assignmentId) return;
    await b.coordinator.projectTopic(b, scope);
    reconcileTelegramActivity(b);
  });
}

/** Status subscribes before observing authority, including for paused owners. */
export function watchTelegramBinding(b: SessionRuntime) {
  const botId = !b.blocked && b.coordinator.bound(b) ? b.state?.telegram?.config.botId : undefined;
  const root = botId ? resolve(new TelegramMailbox(b.coordinator.agentDir()).root) : undefined;
  const previous = b.telegram.registryWatch;
  if (previous && previous.botId === botId && previous.root === root) return;
  previous?.close();
  if (!botId || !root) return;

  const unsubscribe = subscribeTelegramBinding(root, botId, () => {
    const activity = b.telegram.activity;
    if (activity?.topic && !activityCurrent(b, activity)) stopTyping(b);
    if (!b.blocked && b.coordinator.bound(b)) {
      b.coordinator.status(b);
      void refreshTopicPolicy(b).catch(() => undefined);
    }
    else close();
  });
  const close = () => {
    unsubscribe();
    b.telegram.registryWatch = undefined;
    b.life.signal.removeEventListener("abort", close);
  };
  b.telegram.registryWatch = { botId, root, close };
  b.life.signal.addEventListener("abort", close, { once: true });
}

/** An observed replacement assignment is normal detachment, not a receiver failure. */
export function observeTelegramMove(b: SessionRuntime, { projection = false } = {}): boolean {
  const state = b.state?.telegram;
  if (!state || (b.blocked && !projection) || !b.coordinator.bound(b)) return false;
  const { botId, assignmentId, metadata } = state.config;
  try {
    const accounts = b.coordinator.registry();
    if (accounts.credentialChanging(botId)) {
      if (b.telegram.run && !b.telegram.run.controller.signal.aborted) stopTelegram(b);
      return true;
    }
    if (removedProjection(accounts, state.config) || sharedTokenTarget(b, state.config)) {
      // Hide obsolete authority from this turn even while submitted work settles.
      b.telegram.movedAssignment = assignmentId;
      if (!b.blocked && b.writer && b.telegram.removing?.assignmentId !== assignmentId) {
        void reconcileRemovedTelegram(b).catch(() => false).then(ok => {
          if (!ok && b.coordinator.bound(b)) b.ctx.ui.notify("Reopen this session to reconcile the changed Telegram connection.", "warning");
        });
      }
      return true;
    }
    if (state.config.privateTopicId) return false;
    if (b.telegram.movedAssignment === assignmentId) return true;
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
function refreshTelegramProfile(b: SessionRuntime, run: TelegramRun, operation: { client: Pick<TelegramOperation["client"], "getProfileDescriptions">; identity: TelegramOperation["identity"] },
  signal = run.controller.signal) {
  const stop = AbortSignal.any([signal, run.controller.signal]);
  const work = (async () => {
    try {
      const budget = new TopicBudget(b.coordinator.agentDir(), operation.identity.botId);
      if ((run.metadataCooldown ?? 0) > Date.now()) return;
      budget.check();
      const { retryAfter, ...descriptions } = await operation.client.getProfileDescriptions(stop);
      if (retryAfter !== undefined) {
        run.metadataCooldown = Math.max(run.metadataCooldown ?? 0, Date.now() + retryAfter * 1000);
        await budget.observe(new TelegramError("rate_limited", true, retryAfter));
      }
      if (!Object.keys(descriptions).length) return;
      await b.coordinator.serialized(async () => {
        const latest = b.state;
        if (stop.aborted || !telegramLive(b, run) || !hasTelegram(latest) || latest.telegram.config.botId !== operation.identity.botId) return;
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
        const identity = operation.identity;
        const snapshot = telegramConversationSnapshot(latest, chatId, identity.usernames, identity.username);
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

function admissionAuthority<T>(b: SessionRuntime, operation: TelegramOperation, action: (authority?: PolicyAuthority) => Promise<T>, signal: AbortSignal) {
  const accounts = b.coordinator.registry();
  const run = b.telegram.run;
  if (run?.operation === operation && run.topic) {
    return accounts.topics.withAuthority(run.topic.scope, () => action(), signal);
  }
  return accounts.withAuthority(operation, action, signal);
}

async function admitTelegram(b: SessionRuntime, operation: TelegramOperation, update: TelegramUpdate, fence: () => void, signal: AbortSignal,
  authorizationSaved?: (config: TelegramConfig) => void) {
  if (update.kind === "ignored" || update.kind === "managed_bot" || isTelegramPairingControl(update)) return;
  let callback: TelegramCallbackInput | undefined;
  if (update.kind === "callback") {
    if (!update.candidate) return;
    const { candidate, queryId, updateId, observedAt } = update;
    callback = { ...candidate, queryId, updateId, observedAt };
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
  const admit = (outcome?: TelegramAcquisition) => b.coordinator.serialized(() => admissionAuthority(b, operation, async authority => {
    fence();
    const state = b.state;
    const identity = operation.identity;
    if (!hasTelegram(state) || state.telegram.config.botId !== identity.botId) throw new TelegramError("conflict");
    const saveAuthorization = async (config: TelegramConfig) => {
      if (!authority || !await commitTelegramPolicy(b, authority, { ...state, telegram: { ...state.telegram, config } })) throw new TelegramError("held");
      fence();
      authorizationSaved?.(config);
    };
    if (!authority && (!state.telegram.active || !state.telegram.config.privateTopicId ||
        !["message", "callback", "unsupported"].includes(update.kind))) throw new TelegramError("held");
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
      const source = telegramMessageSource(identity, update.message);
      observePeer(source, "unsupported publication");
      if (source && source.addressing.kind !== "unaddressed" && matchesTelegramReception(source, state.telegram, identity.usernames)) {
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
    if (!authority && callback && resolveTelegramCallback(state, callback) === "pending") throw new TelegramError("held");
    // A lifecycle fence can throw inside Inbox between local writes. Only
    // actual storage failures should stop the independent GitHub binding.
    let fenced = false;
    const current = () => {
      try { fence(); return true; }
      catch (error) { fenced = true; throw error; }
    };
    try {
      if (update.kind === "callback") {
        const input = { ...callback!, context: { ...callback!.context, botUsername: identity.username } };
        if (await b.inbox.acceptTelegramCallback(state, input, identity.usernames, current) === "accepted") {
          b.coordinator.schedulePump(b);
        }
        return;
      }
      if (update.kind === "reaction") {
        if (await b.inbox.acceptTelegramReaction(state, identity.botId, {
          ...update, context: { ...update.context, botUsername: identity.username },
        }, identity.usernames) === "accepted") b.coordinator.schedulePump(b);
        return;
      }
      const legacy = telegramLegacyConversationControl(identity, update.message);
      if (legacy !== undefined) {
        const source = telegramMessageSource(identity, update.message);
        // Retired opt-ins never grant access or start inference. Keep the existing
        // withdrawal promise: a verified, current withdrawal only narrows reception.
        if (source && !Object.hasOwn(state.messages, telegramEventId(source.target))) {
          if (!legacy && matchesTelegramBinding(source, state.telegram)) {
            const { chatId } = source.target;
            const policy = state.telegram.config.conversationReception?.[chatId];
            const since = policy?.senders?.[source.senderId];
            const continuous = policy?.withdrawalSince?.[source.senderId];
            if (policy && since && Date.parse(source.triggeredAt) >= Date.parse(continuous ?? since) &&
                (continuous || matchesTelegramReception(source, state.telegram, identity.usernames))) {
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
      const message = normalizeTelegramMessage(identity, update.message);
      if (message) {
        const result = message.attachment && !outcome
          ? await b.inbox.preflightTelegram(state, message, identity.usernames)
          : await b.inbox.acceptTelegram(state, message, identity.usernames, update.message.topic, outcome, current);
        if (result === "eligible") return message;
        observePeer(message, result === "irrelevant" ?
          telegramReceptionExclusion(message, state.telegram, identity.usernames) ?? result : result);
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

export async function readOwnedTelegram(b: SessionRuntime, botId: string, fence: () => void) {
  fence();
  const state = b.state;
  const observed = await b.inbox.peekState();
  fence();
  if (!hasTelegram(state) || !hasTelegram(observed) || observed.telegram.config.botId !== botId ||
      observed.telegram.config.assignmentId !== telegramOwner(b).assignmentId ||
      !samePersistedValue(observed, state)) throw new TelegramError("conflict");
  return state;
}

async function verifyTelegramRun<T>(b: SessionRuntime, signal: AbortSignal, open: () => Promise<T>) {
  for (let failures = 0;; failures++) {
    signal.throwIfAborted();
    try { return await open(); }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TelegramError) || !["unavailable", "rate_limited", "invalid_response"].includes(error.kind)) throw error;
      telegramError(b, error, "retrying");
      await waitTelegramRetry(signal, failures, error);
    }
  }
}

async function verifyTopicClient(client: TelegramOperation["client"], botId: string, signal: AbortSignal) {
  const identity = await client.getMe(signal);
  if (identity.botId !== botId || !identity.hasTopicsEnabled) throw new TelegramOwnershipError("Verify the bot identity and enable Threaded Mode in BotFather.");
  if ((await client.getWebhookInfo(signal)).active) throw new TelegramOwnershipError("Telegram webhook is active; polling was not started.");
  return identity;
}

async function projectTelegramIdentity(b: SessionRuntime, botId: string, identity: TelegramOperation["identity"], fence: () => void) {
  const latest = await readOwnedTelegram(b, botId, fence);
  const config = latest.telegram.config;
  const { name, username, usernames } = identity;
  const metadata = config.metadata ?? { senders: {}, chats: {} };
  const self = { ...metadata.self, name, username, usernames: [...usernames].sort() };
  const publishFence = () => {
    try { fence(); }
    catch (error) {
      // A receiver stopped between preparing and publishing this projection
      // lost authority, but the inbox is still usable by the pause command.
      if (error instanceof TelegramError && error.kind === "conflict") throw new ConfigError(error.message, { cause: error });
      throw error;
    }
  };
  if ((b.file && !latest.sessionFile || !metadata.self || !samePersistedValue(metadata.self, self)) &&
      !await b.coordinator.commit(b, { ...latest, telegram: { ...latest.telegram, config: { ...config, metadata: { ...metadata, self } } } }, publishFence)) throw new TelegramError("conflict");
  fence();
}

async function participateInTopic(b: SessionRuntime, run: TelegramRun, accounts: TelegramAccounts) {
  const scope = b.coordinator.topicScope(b);
  const { signal } = run.controller;
  const { botId, generation } = scope;
  const live = () => {
    try {
      const assignment = accounts.topics.current(scope);
      return !signal.aborted && b.telegram.run === run && b.coordinator.topicInput(b, assignment) &&
        !!b.state?.telegram?.active && b.state.telegram.policyRevision === scope.revision &&
        b.state.telegram.config.assignmentId === scope.assignmentId && !assignment.paused;
    } catch { return false; }
  };
  const fence = () => { if (!live()) throw new TelegramError("conflict"); };
  const client = accounts.sharedClient(botId, generation, live);
  const identity = await verifyTelegramRun(b, signal, () => verifyTopicClient(client, botId, signal));
  fence();
  // This operation owns no bot-wide lock. Its lifetime ends with this participant.
  const operation = { identity, client, fence: live, close: async () => run.controller.abort() };
  run.operation = operation;
  run.ownerFile = scope.sessionFile;
  run.topic = { scope, output: new TopicOutput(b.coordinator.agentDir(), accounts, scope,
    () => live() && b.coordinator.persisted(b) && !accounts.topics.current(scope).provisional) };
  await b.coordinator.serialized(async () => {
    await projectTelegramIdentity(b, botId, identity, fence);
    run.ready = true;
    await b.coordinator.reconcile(b);
  });
  fence();
  b.telegram.verificationPending = false;
  b.telegram.problem = undefined;
  b.coordinator.status(b);
  b.coordinator.schedulePump(b);
  reconcileTelegramActivity(b);
  reconcileTelegramName(b);

  const mailbox = new TelegramMailbox(b.coordinator.agentDir());
  const participant = { accounts, mailbox, signal, fence: live, onError(error: unknown) {
    if (live()) telegramError(b, error, "retrying");
  } };
  const receiver = runSharedReceiver({ ...participant, botId, generation, onContact(ownsReceiver) {
    observeTelegramContact(b, ownsReceiver);
    if (b.telegram.problem?.kind === "retrying") { b.telegram.problem = undefined; b.coordinator.status(b); }
  } });
  const worker = drainTelegramMailbox({ ...participant, scope, writer: b.writer, async admit(_stage, update) {
    fence();
    await admitTelegram(b, operation, update, fence, signal);
    fence();
    return "retire";
  } });
  initialTopicAvatar(b);
  // Stop and settle both paths before freeing the writer or changing assignment.
  try {
    await Promise.race([receiver, worker]);
    if (!signal.aborted) throw new TelegramError("conflict");
  } catch (error) {
    if (!signal.aborted && b.coordinator.bound(b)) telegramError(b, error);
  } finally {
    run.controller.abort();
    const [poll] = await Promise.allSettled([receiver, worker]);
    if (poll.status === "rejected" && poll.reason instanceof TelegramLockCleanupError) b.ctx.ui.notify(poll.reason.message, "warning");
  }
}

export function startTelegram(b: SessionRuntime) {
  const state = b.state;
  const botId = state?.telegram?.active ? state.telegram.config.botId : undefined;
  if (!botId || !state?.telegram?.policyRevision || b.telegram.policyApplying || b.telegram.changingMode || b.telegram.run || !b.coordinator.bound(b) || b.blocked || observeTelegramMove(b)) return;
  const moving = b.telegram.movingAssignment === state?.telegram?.config.assignmentId;
  const run: TelegramRun = { controller: new AbortController(), writes: new Map() };
  b.telegram.run = run;
  const signal = run.controller.signal;
  b.telegram.verificationPending = true;
  b.coordinator.status(b);
  run.task = (async () => {
    try {
      const accounts = b.coordinator.registry();
      if (state.telegram?.config.privateTopicId) return await participateInTopic(b, run, accounts);
      const reservation = accounts.reservation(botId);
      if (!matchesTelegramOwner(reservation, telegramOwner(b))) throw new TelegramOwnershipError("Telegram bot was moved or disconnected. Choose a bot in /bot.");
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
      const operation = await verifyTelegramRun(b, signal, async () => {
        const captured = telegramOwner(b);
        const opened = await accounts.open(botId, captured, signal);
        run.ownerFile = captured.sessionFile;
        return opened;
      });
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
      // Converted private access is not permission to change bot-wide group or peer visibility.
      const groupContext = (!!config?.operatorId && !config.assignmentFenced) ||
        Object.keys(config?.chats ?? {}).some(id => id.startsWith("-"));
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
        await projectTelegramIdentity(b, botId, operation.identity, fence);
        run.ready = true;
        refreshTelegramProfile(b, run, operation);
        await b.coordinator.reconcile(b);
      });
      fence();
      b.telegram.verificationPending = false;
      b.telegram.problem = undefined;
      b.coordinator.status(b);
      b.coordinator.schedulePump(b);
      reconcileTelegramActivity(b);
      initialAvatar(b, accounts, run, operation, fence);
      await pollTelegram(operation.client, {
        signal, fence, retryInitialConflict: moving, allowedUpdates: ["message", "message_reaction", "my_chat_member", "callback_query"], handle: update => admitTelegram(b, operation, update, fence, signal),
        onContact: () => {
          observeTelegramContact(b, () => !signal.aborted && operation.fence());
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
      run.controller.abort();
      run.rename?.cancel();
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

async function prepareUpload({ b, ctx }: TelegramWrite, cwd: string, { path, presentation = "document" }: AttachmentInput, check: () => void): Promise<TelegramUpload> {
  const max = presentation === "photo" ? photoLimit : documentLimit;
  try { return { ...await prepareLocalFile(b, ctx, cwd, path, max, check), presentation }; }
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
  const grant = () => {
    try { return run.topic && b.coordinator.registry().topics.consent(run.topic.scope, "files"); }
    catch { return; }
  };
  const pinned = attachment && grant();
  if (attachment && run.topic && !pinned) return reject("not_authorized");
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
  const retryDetail = (error: TelegramError) => error.retryAfter === undefined ? undefined :
    `Telegram output is rate limited. Wait at least ${error.retryAfter} seconds before trying again.`;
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
      if (attachment && run.topic && pinned !== grant()) throw new WritePreparationError("authority_changed");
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
        } else if (!run.topic && operation.identity.hasTopicsEnabled) {
          return reject("destination_rejected", "Standalone private messages are unavailable for Telegram bots with topics enabled.");
        }
      } catch (error) {
        if (error instanceof TelegramError) handleFailure(error);
        try { check(); }
        catch (changed) { return reject(prepFailure(changed)); }
        return error instanceof TelegramError && error.kind === "rate_limited"
          ? reject("rate_limited", retryDetail(error)) : reject(prepFailure(error));
      }
    }
    const intent: TelegramReply = { provider: "telegram", id: toolCallId, target, bodyDigest: digest(body), bodyStored: true,
      ...(telegram.fencedAssignment && { assignmentId: telegram.fencedAssignment }),
      ...(buttons && { keyboard: { assignmentId: telegram.assignmentId, rows: buttons } }),
      startedAt: new Date().toISOString(), status: "publishing" };
    let upload: TelegramUpload | undefined;
    if (attachment) {
      try {
        check();
        upload = await prepareUpload(telegram, cwd, attachment, check);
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
    let invalidRoute = false;
    const outcome = await submit(b, intent, sameSession, async () => {
      if (!upload) return;
      check();
      const ref = intent.attachment!.artifact;
      if (upload.bytes.length !== ref.size || hash(upload.bytes) !== ref.digest) throw new Error("Snapshot mismatch");
    }, () => {
      check();
      const general = isMessageTarget(target) && telegramGeneral(target, locator => knownTelegramMessage(b.state!, locator));
      const publish = (client: TelegramOperation["client"]) => {
        check();
        return client.publish(target, body, upload ?? mode!, signal, general, telegramKeyboardMarkup(intent), run.topic?.scope.topicId);
      };
      return run.topic ? run.topic.output.run(upload ? "upload" : "send", publish, signal) : publish(operation.client);
    }, (error, submitting) => {
      if (error instanceof WritePreparationError || !submitting) return prepFailure(error);
      if (error instanceof TelegramError) {
        handleFailure(error);
        if (error.definitive && error.kind === "rate_limited") {
          const detail = retryDetail(error);
          return detail ? { reason: "rate_limited" as const, detail } : "rate_limited";
        }
        if (error instanceof TopicPreflightError) return "verification_failed";
        if (error.definitive && error.kind === "cancelled") return "cancelled";
        if (error.definitive && error.kind === "invalid_request") return "invalid_request";
        if (run.topic && error.kind === "invalid_response") {
          invalidRoute = true;
          run.controller.abort();
        }
        if (error.definitive) return "write_rejected";
      }
    }, result => ({ ...intent, status: "published", result, publishedAt: new Date().toISOString() }),
    (result, registered) => published(telegramReference(result), registered));
    if (invalidRoute && run.topic) await pauseUnverifiedTopic(b, run.topic.scope);
    return outcome;
  })();
  return trackTelegram(run, attachment ? work.finally(() => {
    reserved?.();
    run.uploading = undefined;
  }) : work, toolCallId);
}

// The transaction has recorded its uncertain outcome. Do not await settlement
// here: this publication is itself among the operations settlement awaits.
async function pauseUnverifiedTopic(b: SessionRuntime, scope: TopicScope) {
  const { coordinator } = b;
  let paused = false;
  try {
    await coordinator.serialized(async () => {
      const current = () => coordinator.persisted(b) && samePersistedValue(scope, coordinator.topicScope(b));
      const next = await coordinator.registry().topics.update(scope, { paused: true }, current);
      await coordinator.projectTopic(b, next);
      paused = true;
    });
  } catch { /* A revoked assignment must never pause its replacement. */ }
  if (coordinator.bound(b) && b.state?.telegram?.config.assignmentId === scope.assignmentId) {
    const detail = "Telegram destination unverified. " + (paused ? "" : "Could not confirm pause. Check the assignment. ") +
      "Inspect the topic and message before resuming; do not repost automatically.";
    telegramError(b, new TelegramOwnershipError(detail));
    b.ctx.ui.notify(detail, "warning");
  }
}

export async function queueTelegramFeedback(b: SessionRuntime, state: TelegramState, r: ProviderRecord): Promise<ProviderRecord> {
  if (!isTelegramRecord(r) || r.source.attachment?.status === "unavailable" || !state.telegram.config.writesEnabled || !r.dispatchedAt ||
      !matchesTelegramBinding(r.source, state.telegram)) return r;
  if (telegramFencedAssignment(state.telegram.config)) {
    // Defer live username verification until submission, including for converted groups.
    const { addressing } = r.source;
    if (!matchesTelegramDelivery(r, state.telegram, addressing.kind === "username" ? [addressing.username] : [])) return r;
  }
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
  if (!telegramLive(b, run) || run!.feedback || (run?.topic && !run.topic.output.fence("feedback")) || !hasTelegram(state) || !state.telegram.config.writesEnabled) return;
  const operation = run!.operation!;
  const now = Date.now();
  const records = Object.values(state.messages).filter((r): r is TelegramRecord => isTelegramRecord(r) &&
    r.status === "delivered" && r.source.target.botId === state.telegram.config.botId && r.feedback !== undefined && r.feedback.status !== "applied");
  const cooldown = records.reduce((until, r) => r.feedback?.status === "attempted" && r.feedback.rateLimited
    ? Math.max(until, Date.parse(r.feedback.retryAt!)) : until, 0);
  const { usernames } = operation.identity;
  const eligibleRecords = telegramFeedbackRecords(Object.values(state.messages)).filter(r => r.feedback?.status !== "applied" &&
    r.source.attachment?.status !== "unavailable" && matchesTelegramDelivery(r, state.telegram, usernames));
  const due = (r: TelegramRecord) => r.feedback?.status === "queued" ? now : telegramFeedbackRetryAt(r.feedback, now) ?? Infinity;
  const earliest = eligibleRecords.reduce((at, r) => Math.min(at, due(r)), Infinity);
  if (!Number.isFinite(earliest)) return;
  const next = Math.max(earliest, cooldown, run!.feedbackDeferredUntil ?? 0);
  if (next > now) return Math.min(60_000, next - now);
  const candidate = eligibleRecords.find(r => due(r) <= now);
  if (!candidate) return;
  try { run!.topic?.output.checkBudget(); }
  catch (error) {
    return error instanceof TopicDeferred ? Math.min(60, error.retryAfter ?? 60) * 1000 : 30_000;
  }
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
      const feedback = (send: (client: TelegramOperation["client"]) => Promise<unknown>) => {
        const submit = (client: TelegramOperation["client"]) => {
          if (!eligible() || !sameAttempt() || Date.now() >= Date.parse(firstAttemptAt) + telegramFeedbackWindow) throw new TelegramError("cancelled");
          return send(client);
        };
        return run!.topic ? run!.topic.output.run("feedback", submit, run!.controller.signal) : submit(operation.client);
      };
      if (candidate.source.callback) {
        const reply = knownTelegramMessage(state, candidate.source.target);
        if (!reply || "source" in reply || reply.id !== candidate.source.callback.replyId ||
          telegramReference(reply.result) !== telegramReference(candidate.source.target)) throw new TelegramError("invalid_request", true);
        const markup = telegramKeyboardMarkup(reply, candidate.source.callback);
        if (!markup) throw new TelegramError("invalid_request", true);
        await feedback(client => client.editKeyboard(candidate.source.target, markup, run!.controller.signal));
      } else await feedback(client => client.react(candidate.source.target, run!.controller.signal));
      await b.coordinator.serialized(async () => {
        if (sameAttempt() && await b.coordinator.patchRecord(b, { ...attempt, feedback: { status: "applied" } }) &&
            telegramLive(b, run)) {
          b.telegram.feedbackProblems?.delete(candidate.source.target.chatId);
          b.coordinator.status(b);
        }
      });
    } catch (error) {
      const kind = error instanceof TelegramError ? error.kind : undefined;
      if (error instanceof TopicDeferred) {
        // A sibling took the budget after our check. Only undo our own reservation,
        // preserving any earlier remote attempt and its original recovery window.
        run!.feedbackDeferredUntil = Date.now() + (error.retryAfter ?? 60) * 1000;
        await b.coordinator.serialized(async () => {
          if (sameAttempt()) await b.coordinator.patchRecord(b, candidate);
        });
        return;
      }
      // A cancelled, ambiguous request keeps its previously reserved recovery deadline.
      if (kind !== "cancelled" || telegramLive(b, run)) {
        const rateLimited = kind === "rate_limited";
        if (error instanceof TelegramError) deferTyping(b, run!, error);
        const invalidRoute = run!.topic && !(error instanceof TopicPreflightError) && kind === "invalid_response";
        const rejected = invalidRoute || kind === "rejected" || kind === "invalid_request";
        const retryDelay = rateLimited && error instanceof TelegramError ? (error.retryAfter ?? 60) * 1000 : 1000 * 2 ** (attempts - 1);
        const feedback = { ...attempt.feedback, retryAt: rejected ? undefined :
          new Date(Math.min(253402300799999, Date.now() + retryDelay)).toISOString(),
          ...(rateLimited ? { rateLimited: true as const } : {}) };
        await b.coordinator.serialized(async () => {
          if (sameAttempt()) await b.coordinator.patchRecord(b, { ...attempt, feedback });
        });
        if (invalidRoute && run!.topic) {
          run!.controller.abort();
          await pauseUnverifiedTopic(b, run!.topic.scope);
        }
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
    if (saved.revision !== record.revision) stopTyping(b);
    if (!await b.coordinator.commit(b, next) || !b.coordinator.bound(b)) return false;
    b.telegram.policyApplying = false;
    reconcileTelegramActivity(b);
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

export function suggestedTitle(b: SessionRuntime, snapshot: Pick<TopicSnapshot, "links">) {
  return topicTitle(b.ctx.cwd, b.ctx.sessionManager.getSessionName(),
    snapshot.links.filter(l => l.sessionId !== b.id).map(l => l.title));
}

export function telegramTopicTitle(b: SessionRuntime, snapshot: Pick<TopicSnapshot, "links">) {
  return snapshot.links.find(l => l.sessionId === b.id && l.sessionFile === b.file)?.title ?? suggestedTitle(b, snapshot);
}

function topicCreationFailure(error: unknown, submitted: boolean, username?: string) {
  if (error instanceof TelegramError) {
    if (error.kind === "rate_limited") {
      const reason = submitted ? "Telegram rate limit reached." : "Topic creation not sent during cooldown.";
      return `${reason} Wait ${error.retryAfter ?? 60} seconds before retrying.`;
    }
    if (submitted && error.kind === "private_chat" && username) {
      return `Check private chat access. With the paired account, open https://t.me/${username}, press Start or unblock the bot if needed, then retry.`;
    }
    if (submitted && error.kind === "credential") return "Telegram rejected the credential. Verify the bot token before retrying.";
    if (submitted && error.kind === "conflict") return "Check bot ownership and webhook or receiver conflicts before retrying topic creation.";
    if (submitted && error.kind === "rejected") return "Telegram rejected topic creation. Check Threaded Mode in BotFather and paired chat access before retrying.";
  }
  return "Topic creation was not sent. Check local bot ownership and storage, then reopen settings and retry.";
}

export function connectTelegramTopic(b: SessionRuntime, snapshot: TopicSnapshot, signal: AbortSignal, source?: TopicScope,
  permissions?: { automatic?: import("./topics.ts").TopicTransition["automatic"]; resume?: import("./topics.ts").TopicTransition["resume"]; readOnly?: boolean; expectedWrites?: boolean; allowHistory?: boolean }, predecessor?: TopicLink) {
  const accounts = b.coordinator.registry();
  const { botId, generation } = snapshot;
  const transport = topicProvisioner(b, botId, signal, fence => accounts.sharedClient(botId, generation, fence));
  return b.coordinator.connectTopic(b, snapshot, predecessor && !predecessor.managed ? predecessor.title : undefined,
    transport, signal, source, predecessor && { old: predecessor }, permissions);
}

export function replaceTelegramTopic(b: SessionRuntime, snapshot: TopicSnapshot, old: TopicLink, signal: AbortSignal,
  resumeAttemptId?: string) {
  const { botId, generation } = snapshot;
  const accounts = b.coordinator.registry();
  const transport = topicProvisioner(b, botId, signal, fence => accounts.sharedClient(botId, generation, fence));
  return b.coordinator.connectTopic(b, snapshot, old.title, transport, signal, undefined, { old, resumeAttemptId });
}

export function topicProvisioner(b: SessionRuntime, botId: string, signal: AbortSignal,
  open: (fence: () => boolean) => TelegramOperation["client"]): TopicProvisioner {
  const budget = new TopicBudget(b.coordinator.agentDir(), botId);
  let username: string | undefined;
  return {
    async verify(fence) {
      try { budget.check(); } catch (error) {
        if (error instanceof TelegramError && error.kind === "rate_limited") throw new TelegramOwnershipError(topicCreationFailure(error, false));
        throw error;
      }
      username = (await verifyTopicClient(open(fence), botId, signal)).username;
    },
    async create(chatId, name, fence) {
      let submitted = false;
      try {
        const client = open(fence);
        await budget.reserve("send", fence, signal);
        submitted = true;
        return { topicId: await client.createForumTopic(chatId, name, topicColor(b.id), signal) };
      } catch (error) {
        if (error instanceof TelegramError && error.kind === "rate_limited" && submitted) await budget.limited(error.retryAfter ?? 60);
        if (!submitted || (error instanceof TelegramError && error.definitive)) {
          return { rejected: topicCreationFailure(error, submitted, username) };
        }
        throw error;
      }
    },
  };
}

export async function renameTelegramTopic(b: SessionRuntime, scope: TopicScope, title: string, signal: AbortSignal) {
  const run = b.telegram.run;
  if (!run?.topic || !samePersistedValue(scope, run.topic.scope) || !telegramLive(b, run)) throw new TelegramError("conflict");
  const link = b.coordinator.registry().topics.snapshot(scope.botId).links.find(l => l.topicId === scope.topicId);
  if (!link) throw new TelegramError("conflict");
  run.rename?.cancel();
  if (title !== link.title && !await trackTelegram(run, run.topic.output.rename(link.title, title, false,
      AbortSignal.any([signal, run.controller.signal])))) throw new ConfigError("Review the current topic name in Telegram.");
}

export async function reclaimTelegramTopicTitle(b: SessionRuntime, scope: TopicScope, expected: TopicLink, title: string, signal: AbortSignal) {
  const { coordinator } = b;
  const topics = coordinator.registry().topics;
  const current = () => !signal.aborted && coordinator.bound(b) && !b.blocked &&
    samePersistedValue(scope, coordinator.topicScope(b));
  if (!current()) throw new TelegramError("conflict");
  if (title === expected.title) {
    b.telegram.run?.rename?.cancel();
    await topics.reclaimTitle(scope, expected, current);
    return;
  }
  const run = b.telegram.run;
  if (!run?.topic || !samePersistedValue(scope, run.topic.scope) || !telegramLive(b, run)) throw new TelegramError("conflict");
  run.rename?.cancel();
  if (!await trackTelegram(run, run.topic.output.rename(expected.title, title, true,
      AbortSignal.any([signal, run.controller.signal]), expected))) throw new ConfigError("Review the current topic name in Telegram.");
}

export function telegramNameChanged(b: SessionRuntime) {
  const run = b.telegram.run;
  if (!run || run.controller.signal.aborted) return;
  run.nameChanged = true;
  reconcileTelegramName(b);
}

export function reconcileTelegramName(b: SessionRuntime) {
  const run = b.telegram.run;
  if (!run?.nameChanged || !run.topic || !run.ready || (b.fresh && !run.topic.output.fence("rename"))) return;
  run.nameChanged = false;
  const { scope, output } = run.topic;
  if (!telegramLive(b, run) || !output.fence("rename")) return;
  (run.rename ??= new TopicRenamer()).schedule(async current => {
    if (!telegramLive(b, run) || !output.fence("rename")) return;
    const snapshot = b.coordinator.registry().topics.snapshot(scope.botId);
    const link = snapshot.links.find(l => l.topicId === scope.topicId);
    if (!link?.managed || link.unavailable) return;
    const title = suggestedTitle(b, snapshot);
    if (title !== link.title) await trackTelegram(run, output.rename(link.title, title, true, run.controller.signal, undefined, current));
  }, () => {
    if (telegramLive(b, run)) b.ctx.ui.notify("Telegram topic name not confirmed. Check it in /bot.", "warning");
  });
}

type TopicChanges = Partial<Pick<TopicAssignment, "paused" | "writesEnabled" | "uploadsEnabled" | "typingEnabled">>;

export async function deleteTelegramTopic(b: SessionRuntime, target: TopicSnapshot, link: TopicLink, signal: AbortSignal,
  current = () => b.coordinator.bound(b) && !b.blocked, savedQuit = false) {
  const accounts = b.coordinator.registry();
  const { topics } = accounts;
  const budget = new TopicBudget(b.coordinator.agentDir(), target.botId);
  let intent: TopicLink | undefined;
  let submitted = false;
  const fence = () => !signal.aborted && current() && (!intent || topics.deleting(target, intent));
  try {
    budget.check();
    const client = accounts.sharedClient(target.botId, target.generation, () => {
      budget.check();
      return fence();
    });
    await verifyTopicClient(client, target.botId, signal);
    await budget.reserve("send", fence, signal);
    intent = await topics.beginDelete(target, link, fence, savedQuit);
    if (!fence()) throw new TelegramError("conflict", true);
    submitted = true;
    await client.deleteForumTopic(target.operator!.chatId, link.topicId, signal);
  } catch (error) {
    if (intent) await topics.finishDelete(target, intent,
      !submitted || (error instanceof TelegramError && error.definitive) ? "rejected" : "uncertain");
    await budget.observe(error);
    throw error;
  }
  await topics.finishDelete(target, intent, "deleted");
}

export function topicCleanupSettled(b: SessionRuntime, state: ProviderState, savedQuit = false) {
  return b.writer?.fence() && !b.working && !b.stopFailures?.size &&
    Object.values(state.messages).every(m => {
      if (m.status !== "delivered" && m.status !== "discarded") return false;
      if (!m.feedback || (!savedQuit && !isTelegramRecord(m))) return true;
      return "eyes" in m.feedback ? m.feedback.eyes.status === "applied" && (!m.feedback.label || m.feedback.label.status === "applied")
        : m.feedback.status === "applied";
    }) && Object.values(state.replies).every(r => r.status === "published" || r.status === "failed");
}

async function changeTelegramTopic(b: SessionRuntime, scope: TopicScope, changes: TopicChanges | undefined, signal: AbortSignal, cleanup?: string) {
  const { coordinator } = b;
  const { topics } = coordinator.registry();
  const current = () => !signal.aborted && samePersistedValue(scope, coordinator.topicScope(b));
  if (!current()) throw new ConfigError("Telegram topic changed. Reopen settings.");
  await settleTelegram(b);
  let candidate: Awaited<ReturnType<typeof topics.disconnect>>;
  try {
    const changed = await coordinator.serialized(async () => {
      if (!current()) return false;
      const state = await readOwnedTelegram(b, scope.botId, () => {
        if (!current()) throw new TelegramError("conflict");
      });
      if (changes) {
        const { paused, writesEnabled, uploadsEnabled, typingEnabled } = changes;
        const next = await topics.update(scope, { paused, writesEnabled, uploadsEnabled, typingEnabled }, () =>
          current() && (typingEnabled !== true || !topics.current(scope).provisional));
        await coordinator.projectTopic(b, next);
      } else {
        const settled = topicCleanupSettled(b, state);
        candidate = await topics.disconnect(scope, current, false, settled ? cleanup : undefined);
        if (!await coordinator.commit(b, { ...state, telegram: undefined })) return false;
      }
      coordinator.clearProviderDiagnostics(b, "telegram");
      coordinator.status(b);
      return true;
    });
    if (changed && cleanup) {
      if (candidate) {
        try { await deleteTelegramTopic(b, candidate.snapshot, candidate.link, signal); }
        catch { b.ctx.ui.notify("Disconnected. Check deletion in Sessions and Telegram; no automatic retry.", "warning"); }
      } else b.ctx.ui.notify("Disconnected. Topic preserved; review in Sessions.", "info");
    }
    return changed;
  } finally {
    if (b.state?.telegram?.active && coordinator.bound(b)) startTelegram(b);
  }
}

export function editTelegramTopic(b: SessionRuntime, scope: TopicScope, changes: TopicChanges, signal: AbortSignal) {
  return changeTelegramTopic(b, scope, changes, signal);
}

export function disconnectTelegramTopic(b: SessionRuntime, scope: TopicScope, signal: AbortSignal, cleanup?: string) {
  return changeTelegramTopic(b, scope, undefined, signal, cleanup);
}

// Credential verification may be blocked precisely because these local claims
// remain. Never acquire a client or use a live topic projection for revocation.
async function localTopicRecovery(b: SessionRuntime, botId: string, signal: AbortSignal) {
  const { coordinator, file } = b;
  if (!file || signal.aborted || b.blocked || !coordinator.bound(b) || !await coordinator.claimWriter(b)) {
    throw new ConfigError("Reopen the saved session before changing Telegram ownership.");
  }
  const accounts = coordinator.registry();
  const session = { sessionId: b.id, sessionFile: file };
  const writer = b.writer;
  const ownsSession = () => b.writer === writer && b.id === session.sessionId && b.file === file && coordinator.persisted(b);
  const fence = () => !signal.aborted && ownsSession() &&
    accounts.list().some(a => a.botId === botId && a.mode === "shared" && a.needsAttention);
  const stored = await b.inbox.peekState();
  if (!fence() || !samePersistedValue({ stored }, { stored: b.state })) throw new ConfigError("Session or Telegram registration changed.");
  return { topics: accounts.topics, session, fence, ownsSession };
}

export async function disconnectLocalTelegramTopic(b: SessionRuntime, scope: TopicScope, signal: AbortSignal) {
  const { coordinator } = b;
  const matches = () => {
    const config = b.state?.telegram?.config;
    return config?.botId === scope.botId && config.assignmentId === scope.assignmentId &&
      config.privateTopicId === scope.topicId && config.operatorId === scope.chatId;
  };
  if (matches() && !signal.aborted && coordinator.persisted(b) && b.id === scope.sessionId && b.file === scope.sessionFile &&
      coordinator.registry().list().some(a => a.botId === scope.botId && a.needsAttention) &&
      samePersistedValue({ scope }, { scope: coordinator.registry().topics.forSession(scope, { localOnly: true }) })) {
    await settleTelegram(b);
  }
  return coordinator.serialized(async () => {
    const { topics, session, fence, ownsSession } = await localTopicRecovery(b, scope.botId, signal);
    const current = () => fence() && samePersistedValue({ scope }, { scope: topics.forSession(session, { localOnly: true }) });
    await topics.disconnect(scope, current);
    if (!matches() || !b.state) return true;
    if (!await coordinator.commit(b, { ...b.state, telegram: undefined }, () => {
      if (!ownsSession() || !matches() || topics.forSession(session, { localOnly: true })) {
        throw new ConfigError("Reopen to finish Telegram disconnect.");
      }
    })) return false;
    b.topicAuthority = undefined;
    coordinator.clearProviderDiagnostics(b, "telegram");
    coordinator.status(b);
    return true;
  });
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
  if (hasTelegram(b.state) && b.state.telegram.config.privateTopicId) {
    const next = change(b.state).telegram;
    const scope = b.coordinator.topicScope(b);
    return next ? editTelegramTopic(b, scope, { paused: !next.active }, signal ?? b.life.signal)
      : disconnectTelegramTopic(b, scope, signal ?? b.life.signal);
  }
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
    "Telegram assignment incomplete. Select bot " + pending.botId + " in /bot and choose Finish setup." :
    "Telegram connection unavailable. Check ownership and reconnect in /bot.";
}

export async function linkTelegram(b: SessionRuntime, account: TelegramAccount, signal: AbortSignal,
  intent: { prior?: ProviderState["telegram"]; file?: string; replace?: TelegramReplacement; replaceTopic?: TopicScope },
  snapshot: BindingSnapshot, setup?: ManagedTelegramSetup, upgradeUploads = false) {
  const accounts = b.coordinator.registry();
  const observed = snapshot.reservation;
  const botId = account.botId;
  const { prior, file, replace, replaceTopic } = intent;
  if (botId !== snapshot.configuration.policy.botId) throw new ConfigError("Selected bot changed. Reopen settings.");
  if (prior?.config.privateTopicId && (!replaceTopic || !samePersistedValue(replaceTopic, b.coordinator.topicScope(b)))) {
    throw new ConfigError("Telegram topic changed. Review the connection again.");
  }
  if (replace || replaceTopic) await accounts.preflight(botId, snapshot, signal);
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
        replace, replaceTopic, validate: async () => { await validate(); run = b.telegram.run; },
      });
    });
  } catch (error) {
    // Deletion can succeed even when a subsequent registry write fails.
    let topicReleased = false;
    if (replaceTopic) {
      try { accounts.topics.current(replaceTopic); } catch { topicReleased = true; }
    }
    if (topicReleased || (replace && !matchesTelegramOwner(accounts.reservation(replace.botId), replace.owner))) {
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

/** Pairing is the sole poller only before an operator (and therefore any routable topic) exists. */
export async function setupTelegramTopic(b: SessionRuntime, account: RegisteredTelegramAccount, signal: AbortSignal,
  expected?: TopicSnapshot) {
  const accounts = b.coordinator.registry();
  const { botId } = account;
  const snapshot = accounts.topics.snapshot(botId);
  if (expected && (expected.generation !== snapshot.generation || expected.registrationId !== snapshot.registrationId ||
      expected.accessRevision !== snapshot.accessRevision || expected.operator?.revision !== snapshot.operator?.revision)) throw new ConfigError("Bot access changed. Reopen its settings.");
  if (snapshot.operator) return snapshot;
  const managedSetup = snapshot.accessRevision ? undefined : account.managedSetup;
  const live = () => !signal.aborted && b.coordinator.bound(b) && !b.blocked;
  if (!snapshot.accessRevision) {
    const client = accounts.sharedClient(botId, snapshot.generation, () => {
      const current = accounts.topics.snapshot(botId);
      return live() && current.accessRevision === snapshot.accessRevision && !current.operator;
    });
    if ((await client.getMe(signal)).botId !== botId || (await client.getWebhookInfo(signal)).active) throw new TelegramError("conflict");
    try { await client.setPrivateTopicSettings(!!managedSetup, signal); }
    catch (error) {
      if (!(error instanceof TelegramError) || !["invalid_request", "rejected"].includes(error.kind)) throw error;
      b.ctx.ui.notify("Check Threaded Mode, sidebar and message-bearing callbacks in BotFather. Automatic settings were unavailable.", "warning");
    }
    await verifyTopicClient(client, botId, signal);
  }
  if (managedSetup) {
    await accounts.pairManagedTopic(managedSetup, live);
  } else {
    const operation = await accounts.openReceiver(botId, snapshot.generation, signal, snapshot).catch(error => {
      if (error instanceof Error && error.message === "Bot account or operation is already claimed.") {
        throw new ConfigError("Telegram receiver is still stopping or is in use. Access remains unpaired. Retry pairing after it settles.");
      }
      throw error;
    });
    try {
      const pair = createTelegramPairing(operation, { kind: "private" });
      let saved = false;
      const expired = await waitForTelegram(b.ctx, signal, "Pair one private Telegram account\n" + pair.url +
        "\nOpen in Telegram and press Start.", async (signal, cancel) => {
        const current = () => live() && !signal.aborted && operation.fence();
        await inspectTelegramPairingPrefix(operation, signal,
          () => current() && !accounts.topics.snapshot(botId).operator, () => saved,
          update => pair.handle(update, async ({ senderId, context }, fence) => {
            if (!await b.ctx.ui.confirm("Pair this Telegram account?", peerLabel(context?.sender, senderId, "Sender") +
                "\n\nOnly this private account can communicate across the shared bot’s session topics.", { signal })) {
              cancel();
              return;
            }
            await accounts.topics.pair(snapshot, senderId, () => current() && fence());
            saved = true;
          }, () => {}), snapshot.accessRevision
            ? "Pairing is behind waiting Telegram updates. The bot is still unpaired. Pi did not discard updates; retry after Telegram’s pending updates expire."
            : undefined);
      });
      if (expired && !saved) throw new ConfigError("Telegram pairing expired. Open the bot to try again.");
      if (!saved) return;
    } finally { await operation.close(); }
  }
  return accounts.topics.snapshot(botId);
}

/** Pair without acknowledging any prefix; its current mode owns reception. */
export async function inspectTelegramPairingPrefix(operation: TelegramOperation, waiting: AbortSignal,
  live: () => boolean, done: () => boolean, handle: (update: TelegramUpdate) => Promise<unknown>,
  backlog = "Pairing is behind waiting Telegram updates. Process them with the current mode’s listener before retrying. Pi did not discard updates.") {
  while (!waiting.aborted && !done()) {
    if (!live() || !operation.fence()) throw new TelegramError("conflict");
    const batch = await operation.client.getUpdates(["message", "message_reaction", "my_chat_member", "callback_query"], undefined, waiting)
      .catch(error => { waiting.throwIfAborted(); throw error; });
    for (const raw of batch) {
      if (waiting.aborted || done()) break;
      if (!live() || !operation.fence()) throw new TelegramError("conflict");
      await handle(decodeTelegramUpdate(raw.value));
    }
    if (!done() && batch.length === 20) throw new ConfigError(backlog);
    if (!done() && batch.length) await waitTelegramRetry(waiting, 2);
  }
}

export async function registerManaged(b: SessionRuntime, manager: TelegramAccount, commandSignal: AbortSignal, mode: "dedicated" | "shared" = "dedicated") {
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
    const url = accounts.managedBotLink(operation);
    let registered: RegisteredTelegramAccount | undefined;
    const expired = await waitForTelegram(b.ctx, signal, "Waiting for Telegram bot registration\n\n" + url +
      "\n\nFinish registration in Telegram or recover an existing registration.", async signal => {
      const check = () => { signal.throwIfAborted(); fence(); };
      await pollTelegram(operation.client, { signal, fence: check, allowedUpdates: ["managed_bot"], shouldStop: () => !!registered,
        handle: async update => {
          check();
          const account = await accounts.registerManaged(operation, update, signal, mode);
          if (!account) return;
          registered = account;
          b.ctx.ui.notify("Telegram bot " + telegramBotLabel(account) + (account.needsAttention ? " needs token revalidation." : " registered locally."), "info");
        },
      });
    });
    if (!registered && expired && b.coordinator.bound(b)) throw new ConfigError("Telegram registration expired. If you already created a bot, import its token.");
    return registered;
  } finally { await operation.close(); }
}

export async function unbindTelegram(b: SessionRuntime, signal: AbortSignal, expected?: BindingSnapshot) {
  const state = b.state;
  if (!hasTelegram(state)) return false;
  const accounts = b.coordinator.registry();
  if (state.telegram.config.privateTopicId) return disconnectTelegramTopic(b, b.coordinator.topicScope(b), signal);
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

function removedProjection(accounts: TelegramAccounts, config: TelegramConfig) {
  // A move may have replaced the old dedicated reservation before removal.
  // Reimports never issue an unfenced dedicated assignment.
  return accounts.retired(config.botId, config.assignmentId) ||
    (!telegramFencedAssignment(config) && accounts.wasRemoved(config.botId) &&
      accounts.reservation(config.botId, { readOnly: true })?.assignmentId !== config.assignmentId);
}

/** Match only the recorded pre-rotation projection of the exact saved owner. */
function dedicatedTokenTarget(b: SessionRuntime, config: TelegramConfig) {
  if (config.privateTopicId) return;
  const accounts = b.coordinator.registry();
  // A retired owner without a current reservation is an ordinary detach.
  const owner = accounts.reservation(config.botId, { readOnly: true });
  if (!owner || owner.sessionId !== b.id || owner.sessionFile !== b.file || owner.assignmentId === config.assignmentId) return;
  const target = accounts.bindingSnapshot(config.botId);
  const activation = target.tokenActivation;
  if (!activation || activation.source.sessionId !== b.id || activation.source.sessionFile !== b.file ||
      (activation.projectionAssignmentId ?? activation.source.assignmentId) !== config.assignmentId ||
      !samePersistedValue({ owner }, { owner: target.reservation })) return;
  return { owner, generation: target.generation, activation, config: projectTelegramConfig(target.configuration, owner.assignmentId),
    revision: target.configuration.revision };
}

function sharedTokenTarget(b: SessionRuntime, config: TelegramConfig) {
  const prior = b.topicAuthority;
  if (!b.file || !config.privateTopicId || !prior || prior.assignmentId !== config.assignmentId) return;
  const { topics } = b.coordinator.registry();
  try { topics.current(prior); return; } catch { /* Re-read exact durable scope. */ }
  const scope = topics.forSession({ sessionId: b.id, sessionFile: b.file });
  if (!scope || scope.botId !== prior.botId || scope.generation === prior.generation ||
      scope.topicId !== prior.topicId || scope.chatId !== prior.chatId || scope.operatorRevision !== prior.operatorRevision) return;
  const snapshot = topics.snapshot(scope.botId);
  const link = snapshot.links.find(link => link.topicId === scope.topicId && link.assignment?.assignmentId === scope.assignmentId);
  if (link?.assignment && !link.assignment.provisional && link.retired.includes(config.assignmentId)) return scope;
}

/** Under session serialization, including cold restore before switch decisions. */
async function projectTokenReplacement(b: SessionRuntime, state: BoundTelegramState): Promise<boolean> {
  const { coordinator } = b;
  const { config } = state.telegram;
  if (config.privateTopicId) {
    const scope = sharedTokenTarget(b, config);
    if (!scope) return false;
    await readOwnedTelegram(b, config.botId, () => {
      if (!coordinator.persisted(b)) throw new ConfigError("Telegram session changed.");
    });
    await coordinator.projectTopic(b, scope);
    return true;
  }
  const target = dedicatedTokenTarget(b, config);
  if (!target) return false;
  const check = () => {
    if (!coordinator.persisted(b) || b.state !== state ||
        !samePersistedValue({ target }, { target: dedicatedTokenTarget(b, config) })) {
      throw new ConfigError("Telegram token replacement changed.");
    }
  };
  const accounts = coordinator.registry();
  const lock = await accounts.lockBinding(config.botId, target.owner, b.life.signal);
  try {
    await accounts.withAuthority(lock, async () => {
      await readOwnedTelegram(b, config.botId, check);
      // The rotation cutoff fences older work; it does not prove first activation.
      // Also preserve the exact source's unfinished state with older journals.
      const activatedAt = !target.activation.setupIncomplete && state.telegram.activatedAt ? target.activation.since : undefined;
      const telegram = { config: target.config, policyRevision: target.revision,
        ...(activatedAt ? { active: !target.activation.paused, activatedAt } : { active: false as const }) };
      if (!await coordinator.commit(b, { ...state, telegram }, check)) throw new ConfigError("Reopen to finish Telegram token replacement.");
    }, b.life.signal);
  } finally { await lock.close(); }
  return true;
}

/** Under session serialization: continue an exact replacement before considering detachment. */
export async function detachRemovedTelegram(b: SessionRuntime, expected = b.state?.telegram?.config) {
  const state = b.state;
  if (!hasTelegram(state)) return true;
  const { config } = state.telegram;
  const accounts = b.coordinator.registry();
  if (config.botId !== expected?.botId || config.assignmentId !== expected.assignmentId ||
      accounts.credentialChanging(config.botId) ||
      (!removedProjection(accounts, config) && !sharedTokenTarget(b, config))) return true;
  const { coordinator, writer } = b;
  const current = () => writer && writer === b.writer && coordinator.bound(b) && !b.blocked && b.state === state;
  if (!current() || !samePersistedValue(state, await b.inbox.peekState() ?? {})) return false;
  if (await projectTokenReplacement(b, state)) {
    coordinator.clearProviderDiagnostics(b, "telegram");
    return true;
  }
  if (!await coordinator.commit(b, { ...state, telegram: undefined }, () => {
    if (!current() || accounts.credentialChanging(config.botId) || !removedProjection(accounts, config) ||
        dedicatedTokenTarget(b, config)) {
      throw new ConfigError("Telegram session changed.");
    }
  })) return false;
  b.topicAuthority = undefined;
  coordinator.clearProviderDiagnostics(b, "telegram");
  coordinator.status(b);
  return true;
}

/** Never await receiver shutdown under session serialization or the registry lock. */
export async function reconcileRemovedTelegram(b: SessionRuntime): Promise<boolean> {
  const config = b.state?.telegram?.config;
  if (!config) return true;
  const accounts = b.coordinator.registry();
  if (accounts.credentialChanging(config.botId) ||
      (!removedProjection(accounts, config) && !sharedTokenTarget(b, config))) return true;
  if (b.telegram.removing?.assignmentId === config.assignmentId) return b.telegram.removing.done;
  if (!b.writer || !b.coordinator.bound(b) || b.blocked) return false;
  const done = settleTelegram(b).then(async () => {
    const { ok, replacement } = await b.coordinator.serialized(async () => {
      const current = b.state?.telegram?.config;
      if (current?.assignmentId !== config.assignmentId || current.botId !== config.botId) return { ok: true };
      const ok = await detachRemovedTelegram(b, config);
      const next = b.state?.telegram?.config;
      return { ok, replacement: next?.assignmentId !== config.assignmentId ? next : undefined };
    });
    if (ok && replacement && replacement === b.state?.telegram?.config) {
      b.coordinator.status(b);
      startTelegram(b);
    }
    return ok;
  });
  b.telegram.removing = { assignmentId: config.assignmentId, done };
  try { return await done; }
  finally { if (b.telegram.removing?.done === done) b.telegram.removing = undefined; }
}

/** The administrator never claims or writes the target's inbox. */
export async function disconnectTelegramSession(b: SessionRuntime, botId: string,
  expected: TopicScope | NonNullable<ReturnType<TelegramAccounts["dedicatedSession"]>>, signal: AbortSignal) {
  const accounts = b.coordinator.registry();
  const current = () => !signal.aborted && b.coordinator.bound(b) && !b.blocked;
  const id = "topicId" in expected ? expected.assignmentId : expected.owner.assignmentId;
  if ("topicId" in expected) await accounts.topics.disconnect(expected, current, true);
  else await accounts.disconnectDedicated(botId, expected, current, AbortSignal.any([signal, b.life.signal]));
  if (b.state?.telegram?.config.botId === botId && b.state.telegram.config.assignmentId === id &&
      !await reconcileRemovedTelegram(b)) throw new ConfigError("Disconnected. Reopen this session to clear its old connection.");
}

export async function revokeTelegramAccess(b: SessionRuntime, snapshot: TopicSnapshot, signal: AbortSignal) {
  const current = () => !signal.aborted && b.coordinator.bound(b) && !b.blocked;
  const accounts = b.coordinator.registry();
  const unpaired = await accounts.topics.revokeAccess(snapshot, current, AbortSignal.any([signal, b.life.signal])).catch(error => {
    if (b.state?.telegram?.config.botId === snapshot.botId) observeTelegramMove(b);
    throw error;
  });
  if (b.state?.telegram?.config.botId === snapshot.botId && !await reconcileRemovedTelegram(b)) {
    throw new ConfigError("Access revoked. Reopen this session to clear its old connection.");
  }
  return unpaired;
}

export async function removeTelegram(b: SessionRuntime, botId: string, observed: ReturnType<TelegramAccounts["removalSnapshot"]>, signal: AbortSignal) {
  if (!b.coordinator.bound(b) || b.blocked || signal.aborted) return false;
  try {
    await b.coordinator.registry().retireRegistration(botId, observed, AbortSignal.any([signal, b.life.signal]));
  } catch (error) {
    // Cleanup can fail after durable revocation. Honor that fence without claiming success.
    if (b.state?.telegram?.config.botId === botId) observeTelegramMove(b);
    throw error;
  }
  if (b.state?.telegram?.config.botId === botId && !await reconcileRemovedTelegram(b)) {
    throw new ConfigError("Bot removed. Reopen this session to finish disconnecting it.");
  }
  return true;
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
