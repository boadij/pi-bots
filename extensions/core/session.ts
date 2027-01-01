import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { BotRegistry, matchesBotOwner, sameAssignment, type BotOwner } from "./bot-ownership.ts";
import { fingerprint, publishSwitchTicket, type SwitchTicket } from "./session-switch.ts";
import { DiscordAccounts, discordConfig, type DiscordSnapshot } from "../discord/accounts.ts";
import { DiscordRuntime } from "../discord/runtime.ts";
import { SlackRuntime } from "../slack/runtime.ts";
import { SlackAccounts, slackConfig, type SlackSnapshot } from "../slack/accounts.ts";
import { isSlackAccountKey, slackAccountKey } from "../slack/model.ts";
import type { Github } from "../github/github.ts";
import { GitHubAccounts } from "../github/accounts.ts";
import { Inbox, sessionTranscript, UnsupportedInboxVersion, SessionWriterBusy, type SessionWriter } from "./inbox.ts";
import { ConfigError, samePersistedValue, type ProviderId, hasSlack, hasDiscord, hasGitHub, hasTelegram, type ProviderRecord, type ProviderState } from "./model.ts";
import { TelegramAccounts, matchesTelegramOwner } from "../telegram/accounts.ts";
import { type GitHubRuntime, githubRuntime, settleGitHubReservations, stopPoll, startPoll } from "../github/runtime.ts";
import {
  type TelegramRuntime, refreshTelegramGroup, telegramOwner, telegramLive, telegramTopicTypingAvailable, stopTelegram, settleTelegram, telegramError,
  reconcileTelegramName, telegramNameChanged, reconcileTelegramActivity, topicCleanupSettled, deleteTelegramTopic, connectTelegramTopic, initialTopicAvatar, startTelegram, editTelegramBinding, observeTelegramMove, watchTelegramBinding, detachRemovedTelegram, restoreTelegram, interruptedTelegramSetup, freshTelegramScope,
} from "../telegram/runtime.ts";
import { topicTitle } from "../telegram/topic-output.ts";
import { effectiveTopic, topicScope, type TopicAssignment, type TopicLink, type TopicScope, type TopicSnapshot, type TopicProvisioner, type TopicTransition } from "../telegram/topics.ts";
import { projectTelegramConfig, type TelegramBinding } from "../telegram/model.ts";
import { canonicalRepositoryIds, githubPolicy, newContextGrant, receptionWindow, type GitHubMoveMarker } from "../github/model.ts";
import { patchRecord, reconcile, schedulePump } from "./delivery.ts";
import { renderStatus } from "../presentation.ts";

type SlackReceiver = Pick<SlackRuntime, "deliveryAccess" | "status" | "live" | "start" | "stop" | "wakeFeedback" | "publish">;
type SlackConstructor = new (b: SessionRuntime, options: { accounts: SlackAccounts; wakeDelivery(): void; changed(): void }) => SlackReceiver;

export type BotOperation = "menu" | "status" | "stop";
export type SessionRuntime = {
  ctx: ExtensionContext;
  id: string;
  file?: string;
  inbox: Inbox;
  readonly coordinator: SessionCoordinator;
  github: GitHubRuntime;
  telegram: TelegramRuntime;
  startupTopic?: { controller: AbortController; done: Promise<void> };
  topicParent?: TopicScope;
  topicConnecting?: boolean;
  topicAuthority?: TopicScope;
  fresh?: { current(): boolean; transcript: ReturnType<typeof sessionTranscript>; writer?: SessionWriter };
  slack?: SlackReceiver;
  slackDeliveryDenied?: Set<string>;
  slackOpening?: Promise<void>;
  slackStopping?: Promise<void>;
  discord?: DiscordRuntime;
  working: boolean;
  discordOpening?: Promise<void>;
  state?: ProviderState;
  writer?: SessionWriter;
  writerBusy?: SessionWriterBusy;
  unsupportedInbox?: boolean;
  life: AbortController;
  pumpTimer?: ReturnType<typeof setTimeout>;
  lastStatus?: string | null;
  command?: AbortController & { settled: Promise<void>; operation: BotOperation; provider?: ProviderId };
  blocked: boolean;
  problem?: string;
  holds: Map<string, string>;
  switchNotice?: string;
  switchHold?: string;
  stopFailures?: Set<ProviderId>;
};

// Pi allocates a prospective file name on /new. Only the on-disk
// session header establishes that the destination is actually resumable.
function savedSession(file: string, id: string): boolean {
  return sessionTranscript(file, id) === "saved";
}

// Reload replaces extension modules, not the native manager. Carry only a veto,
// never writer authority, across that boundary. Explicit --session paths are arbitrary.
const observedSlot = Symbol.for("pi-bots.observed-transcripts.v1");
const notFresh = (globalThis as typeof globalThis & { [observedSlot]?: WeakSet<object> })[observedSlot] ??= new WeakSet<object>();

function prospective(ctx: ExtensionContext, id: string, file: string) {
  const manager = ctx.sessionManager;
  if (sessionTranscript(file, id) !== "missing") notFresh.add(manager);
  if (notFresh.has(manager)) return;
  const header = manager.getHeader?.();
  if (header?.type !== "session" || header.id !== id || header.cwd !== manager.getCwd() ||
      header.cwd !== ctx.cwd || !header.timestamp || hasConversation(ctx)) {
    notFresh.add(manager);
    return;
  }
  const { timestamp, cwd } = header;
  return { transcript: "missing" as const, current() {
    const native = manager.getHeader();
    return ctx.sessionManager === manager && manager.getSessionId() === id && manager.getSessionFile() === file &&
      native?.type === "session" && native.id === id && native.timestamp === timestamp && native.cwd === cwd &&
      manager.getCwd() === cwd && ctx.cwd === cwd;
  } };
}

function hasConversation(ctx: ExtensionContext) {
  // Scan all branches, not just the current leaf. Setup metadata doesn't imply a conversation.
  return ctx.sessionManager.getEntries().some(e => (e.type === "message" && e.message.role !== "system") || e.type === "compaction" ||
    e.type === "branch_summary" || e.type === "usage");
}

function observeTranscript(b: SessionRuntime) {
  const { fresh, file } = b;
  if (!fresh || !file || fresh.transcript === "invalid") return "invalid";
  const observed = sessionTranscript(file, b.id);
  if (!fresh.current() || (observed === "missing" && (fresh.transcript === "saved" || hasConversation(b.ctx)))) {
    fresh.transcript = "invalid";
  } else fresh.transcript = observed;
  if (fresh.transcript !== "missing") notFresh.add(b.ctx.sessionManager);
  return fresh.transcript;
}

function bindingAuthority(binding?: TelegramBinding) {
  return binding && { ...binding, config: { ...binding.config, metadata: undefined } };
}

function topicBinding(scope: TopicScope, assignment: TopicAssignment): TelegramBinding {
  const { botId, assignmentId, topicId, chatId, revision } = scope;
  if (assignment.assignmentId !== assignmentId || assignment.revision !== revision) throw new ConfigError("Telegram topic changed.");
  const { since, paused, writesEnabled, uploadsEnabled, typingEnabled } = assignment;
  return { active: !paused, activatedAt: since, policyRevision: revision, config: {
    botId, assignmentId, privateTopicId: topicId, operatorId: chatId, writesEnabled,
    chats: { [chatId]: since }, senders: { [chatId]: since },
    ...(uploadsEnabled && { uploadsEnabled: true }), ...(typingEnabled && { activityChatId: chatId }),
  } };
}

export class SessionCoordinator {
  current?: SessionRuntime;
  private tail = Promise.resolve();

  readonly pi: ExtensionAPI;
  readonly agentDir: () => string;
  private readonly createGithub: (cwd: string) => Github;
  private readonly telegramFetch?: typeof fetch;

  private readonly Slack: SlackConstructor;

  constructor(pi: ExtensionAPI, agentDir: () => string, createGithub: (cwd: string) => Github, telegramFetch?: typeof fetch,
    Slack: SlackConstructor = SlackRuntime) {
    this.Slack = Slack;
    this.pi = pi;
    this.agentDir = agentDir;
    this.createGithub = createGithub;
    this.telegramFetch = telegramFetch;
  }

  registry() {
    return new TelegramAccounts(this.agentDir(), this.telegramFetch);
  }

  ownsTelegram(b: SessionRuntime, accounts: TelegramAccounts, botId: string) {
    if (b.state?.telegram?.config.privateTopicId) {
      try { return this.topicScope(b).botId === botId; } catch { return false; }
    }
    return matchesTelegramOwner(accounts.reservation(botId), telegramOwner(b));
  }

  patchRecord(b: SessionRuntime, record: ProviderRecord, fence?: () => void) {
    return patchRecord(b, record, fence);
  }

  telegramLive(b: SessionRuntime) {
    return telegramLive(b, b.telegram.run);
  }

  telegramTopicTypingAvailable(b: SessionRuntime, scope?: TopicScope) {
    return telegramTopicTypingAvailable(b, scope);
  }

  refreshTelegramGroup(b: SessionRuntime, chatId: string) {
    refreshTelegramGroup(b, chatId);
  }

  status(b: SessionRuntime) {
    watchTelegramBinding(b);
    observeTelegramMove(b);
    renderStatus(b);
  }

  schedulePump(b: SessionRuntime) {
    schedulePump(b);
  }

  reconcile(b: SessionRuntime, restoring = false) {
    return reconcile(b, restoring);
  }

  // Outbound writes use only short local checks and durable commits in this queue.
  serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  bound(b: SessionRuntime) {
    return this.current === b && !b.life.signal.aborted &&
      b.id === b.ctx.sessionManager.getSessionId() && (!b.file || b.file === b.ctx.sessionManager.getSessionFile()) &&
      (!b.writer || b.writer.fence());
  }

  persisted(b: SessionRuntime) {
    return !!b.writer && !b.blocked && this.bound(b) && !!b.file &&
      (b.fresh ? observeTranscript(b) === "saved" : savedSession(b.file, b.id));
  }

  private freshWriter(b: SessionRuntime) {
    return !!b.file && !!b.writer && b.fresh?.writer === b.writer && b.writer.fence() &&
      observeTranscript(b) !== "invalid";
  }

  topicInput(b: SessionRuntime, assignment: TopicAssignment) {
    if (!assignment.provisional) return this.persisted(b);
    return this.bound(b) && !b.blocked && this.freshWriter(b) &&
      samePersistedValue(assignment.provisional, b.writer!.proof) && (!assignment.savedObserved || b.fresh?.transcript === "saved");
  }

  async promoteTopic(b: SessionRuntime) {
    if (!b.fresh?.writer || !b.topicAuthority || !this.persisted(b)) return;
    await this.serialized(async () => {
      const scope = b.topicAuthority;
      if (!scope || !b.state?.telegram?.config.privateTopicId || !this.persisted(b)) return;
      const topics = this.registry().topics;
      const assignment = topics.current(scope);
      if (!assignment.provisional || !this.topicInput(b, assignment)) return;
      await topics.promote(scope, b.writer!.proof, () => this.persisted(b) && this.freshWriter(b));
      b.fresh = undefined;
      reconcileTelegramName(b);
      reconcileTelegramActivity(b);
      this.schedulePump(b);
      initialTopicAvatar(b);
    });
  }

  private projectedTopic(state: ProviderState) {
    const binding = state.telegram;
    if (binding?.config.privateTopicId && state.sessionFile) {
      const snapshot = this.registry().topics.snapshot(binding.config.botId);
      const link = snapshot.links.find(item => item.sessionId === state.sessionId && item.sessionFile === state.sessionFile);
      if (link?.assignment) {
        const scope = topicScope(snapshot, link);
        if (samePersistedValue(topicBinding(scope, effectiveTopic(snapshot, link.assignment)), bindingAuthority(binding)!)) return scope;
      }
    }
    throw new ConfigError("Telegram topic assignment changed. Reopen this session.");
  }

  topicScope(b: SessionRuntime) {
    if (!b.state || b.state.sessionFile !== b.file) throw new ConfigError("Check the session file.");
    const scope = this.projectedTopic(b.state);
    if (!b.topicAuthority || !samePersistedValue(scope, b.topicAuthority)) throw new ConfigError("Reopen to verify the Telegram credential.");
    if (!this.topicInput(b, this.registry().topics.current(scope))) throw new ConfigError("Check the session file and writer.");
    return scope;
  }

  private async topicTransition(b: SessionRuntime, signal: AbortSignal, prior: TelegramBinding | undefined, source?: TopicScope, automatic = false): Promise<TopicTransition> {
    const accounts = this.registry();
    const file = b.file;
    if (automatic && (prior || source || b.topicParent || b.working || b.telegram.problem || b.state || signal.aborted))
      throw new ConfigError("Fresh startup changed.");
    if (!source && !automatic) b.topicParent = undefined;
    if (!file || !await this.claimWriter(b) || b.blocked) throw new ConfigError("Use a disk-backed Pi session to connect a topic.");
    const writer = b.writer!;
    const provisional = !source && !this.persisted(b) && this.freshWriter(b)
      ? writer.enableProof(() => this.bound(b) && !b.blocked && this.freshWriter(b)) : undefined;
    if (!provisional && !this.persisted(b)) throw new ConfigError("Check the Pi transcript or start a new disk-backed session.");
    const stored = await b.inbox.peekState();
    if (!samePersistedValue({ stored }, { stored: b.state })) throw new ConfigError("Session changed. Reopen it before connecting.");
    if (provisional && (stored && (Object.keys(stored.messages).length || Object.keys(stored.replies).length ||
        Object.keys(stored.reactionTargets).length || Object.keys(stored.slackStages ?? {}).length) || await b.inbox.hasOtherSessionAtFile())) {
      throw new ConfigError("Check the Pi transcript or start a new disk-backed session.");
    }
    const session = { sessionId: b.id, sessionFile: file };
    let replace: TopicTransition["replace"];
    if (prior) {
      if (source) throw new ConfigError("This session already has Telegram.");
      if (prior.config.privateTopicId) replace = this.topicScope(b);
      else {
        const { botId } = prior.config;
        const { reservation, generation, configuration } = accounts.bindingSnapshot(botId);
        if (reservation?.sessionId === b.id) {
          if (reservation.sessionFile !== file || reservation.assignmentId !== prior.config.assignmentId ||
              configuration.revision !== prior.policyRevision) throw new ConfigError("Check the existing Telegram assignment.");
          replace = { botId, owner: reservation, generation, revision: configuration.revision };
        }
      }
    }
    const fence = () => {
      if (signal.aborted || !this.bound(b) || b.blocked || b.writer !== writer || b.file !== file ||
          !(provisional ? this.freshWriter(b) : this.persisted(b)) ||
          !samePersistedValue({ prior: bindingAuthority(prior) }, { prior: bindingAuthority(b.state?.telegram) })) return false;
      if (!source) return true;
      try {
        const parent = accounts.topics.current(source);
        return source.sessionId !== b.id && source.sessionFile !== file && savedSession(source.sessionFile, source.sessionId) &&
          !parent.paused && !parent.provisional;
      } catch { return false; }
    };
    if (!fence()) throw new ConfigError("Session changed. Check Telegram settings.");
    return { session, replace, fence, provisional, parent: source };
  }

  private async replacementTransition(b: SessionRuntime, snapshot: TopicSnapshot, old: TopicLink,
    signal: AbortSignal, resumeAttemptId?: string): Promise<TopicTransition> {
    if (!b.ctx.hasUI || old.sessionId !== b.id || old.sessionFile !== b.file || !await this.claimWriter(b)) {
      throw new ConfigError("Open the saved owning session to replace this topic.");
    }
    const writer = b.writer;
    const prior = bindingAuthority(b.state?.telegram);
    const scope = old.assignment && topicScope(snapshot, old);
    const fence = () => {
      if (!b.ctx.hasUI || signal.aborted || b.telegram.changingMode || b.telegram.policyApplying ||
          writer !== b.writer || !this.persisted(b) || !samePersistedValue({ prior }, { prior: bindingAuthority(b.state?.telegram) })) return false;
      if (scope && !samePersistedValue(scope, this.topicScope(b))) return false;
      if (!scope && prior?.config.botId === snapshot.botId) return false;
      // A stale Finish action must never turn into a new native creation.
      return resumeAttemptId === undefined || this.registry().topics.snapshot(snapshot.botId).attempts.some(a =>
        a.attemptId === resumeAttemptId && a.status === "pending" && a.replaceAttemptId === old.attemptId);
    };
    if (!fence() || !samePersistedValue({ stored: await b.inbox.peekState() }, { stored: b.state })) {
      throw new ConfigError("Telegram connection changed. Reopen the session.");
    }
    return { session: { sessionId: b.id, sessionFile: old.sessionFile }, replaceLink: old, fence };
  }

  recoverTopic(b: SessionRuntime, snapshot: TopicSnapshot, attemptId: string,
    decision: "replace" | "challenge" | { code: string; topicId: number }, signal: AbortSignal, old?: TopicLink) {
    const prior = b.state?.telegram;
    return this.serialized(async () => this.registry().topics.recover(snapshot, old
      ? await this.replacementTransition(b, snapshot, old, signal, attemptId)
      : await this.topicTransition(b, signal, prior), attemptId, decision));
  }

  telegramHistoryNeedsConsent(b: SessionRuntime, accessRevision?: string) {
    return !!accessRevision && hasConversation(b.ctx);
  }

  async connectTopic(b: SessionRuntime, snapshot: TopicSnapshot, title: string | undefined, transport: TopicProvisioner,
    signal: AbortSignal, source?: TopicScope, replacement?: { old: TopicLink; resumeAttemptId?: string },
    permissions?: Pick<TopicTransition, "readOnly" | "expectedWrites" | "automatic" | "resume"> & { allowHistory?: boolean }) {
    const checkHistory = () => {
      if (!replacement && !permissions?.allowHistory && this.telegramHistoryNeedsConsent(b, snapshot.accessRevision)) {
        throw new ConfigError("Connect this history-bearing session explicitly in Telegram settings before sharing it with the operator.");
      }
    };
    checkHistory();
    const topics = this.registry().topics;
    if (source && source.botId !== snapshot.botId) throw new ConfigError("Telegram parent changed.");
    const prior = b.state?.telegram;
    const transition = { ...await this.serialized(() => replacement
      ? this.replacementTransition(b, snapshot, replacement.old, signal, replacement.resumeAttemptId)
      : this.topicTransition(b, signal, prior, source, !!permissions?.automatic)), ...permissions };
    if (permissions?.automatic && (!transition.provisional || b.state || b.topicParent || b.working || hasConversation(b.ctx))) return;
    if (permissions?.resume) {
      const current = transition.fence;
      transition.fence = () => current() && this.canResumeTopic(b);
    }
    // Only a new reservation samples metadata. Reuse and recovery keep the recorded title.
    let sampled: { name?: string } | undefined;
    const prepared = await topics.prepare(snapshot, transition, title ?? (used => {
      sampled = { name: b.ctx.sessionManager.getSessionName() };
      return topicTitle(b.ctx.cwd, sampled.name, used);
    }), transport);
    if (replacement && !replacement.old.assignment && !permissions?.resume) {
      return this.serialized(() => topics.activateDormant(snapshot, transition, prepared));
    }
    // A provisional create stays pending until activation; saved owners have
    // an inactive link. Keep the existing inbox binding intact until the registry
    // commits so an interrupted preflight never erases a dedicated connection.
    const scope = await this.serialized(async () => {
      checkHistory();
      if (!transition.fence()) throw new ConfigError("Telegram connection changed.");
      const activated = await topics.activate(snapshot, transition, prepared);
      stopTelegram(b);
      return activated;
    });
    await settleTelegram(b);
    await this.serialized(async () => {
      await this.projectTopic(b, scope);
      this.clearProviderDiagnostics(b, "telegram");
      startTelegram(b);
      if (sampled && sampled.name !== b.ctx.sessionManager.getSessionName()) telegramNameChanged(b);
    });
    await this.promoteTopic(b);
  }

  // Caller holds the session queue, not registry.lock.
  async projectTopic(b: SessionRuntime, scope: TopicScope) {
    const topics = this.registry().topics;
    await topics.withAuthority(scope, async assignment => {
      const telegram = topicBinding(scope, assignment);
      const old = b.state?.telegram?.config;
      if (old?.metadata && old.assignmentId === scope.assignmentId && old.botId === scope.botId &&
          old.privateTopicId === scope.topicId && old.operatorId === scope.chatId) telegram.config.metadata = old.metadata;
      const check = () => {
        if (!this.topicInput(b, assignment) || scope.sessionId !== b.id || scope.sessionFile !== b.file) throw new ConfigError("Telegram session changed.");
      };
      check();
      if (!b.state?.telegram || !samePersistedValue(b.state.telegram, telegram)) {
        if (!await this.commit(b, { ...this.sessionHistory(b), telegram }, check)) throw new ConfigError("Reopen to finish Telegram setup.");
      }
      b.topicAuthority = scope;
    });
  }

  async claimWriter(b: SessionRuntime) {
    if (!b.writer) {
      const writer = await b.inbox.claimWriter();
      if (!this.bound(b)) { await writer.close(); return false; }
      b.writer = writer;
      if (b.fresh) b.fresh.writer ??= writer;
    }
    return this.bound(b);
  }

  private stopSlack(b: SessionRuntime) {
    if (b.slackStopping) return b.slackStopping;
    const runtime = b.slack;
    // stop() fences new work synchronously. Keep the retiring operation attached
    // for confirmed receipts until both startup and stop settle.
    return b.slackStopping = Promise.allSettled([runtime?.stop(), b.slackOpening]).then(results => {
      if (b.slack === runtime) b.slack = undefined;
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
  }

  slackControls(b: SessionRuntime, signal: AbortSignal) {
    const dir = this.agentDir();
    const accounts = new SlackAccounts(dir);
    const guard = () => {
      signal.throwIfAborted();
      if (!this.bound(b) || b.blocked) throw new ConfigError("Session changed. Reopen /bot.");
    };
    const owns = (snapshot: SlackSnapshot, assignmentId: string) => matchesBotOwner(snapshot.reservation,
      { sessionId: b.id, sessionFile: b.file, assignmentId });
    const apply = async (snapshot: SlackSnapshot, active: boolean) => {
      guard();
      snapshot = structuredClone(snapshot);
      const config = slackConfig(snapshot);
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Slack bot moved. Reopen /bot.");
      await this.stopSlack(b);
      await this.serialized(() => accounts.withAuthority(snapshot, async () => {
        guard();
        const next = { ...this.sessionHistory(b), slack: { active, config } };
        if (!samePersistedValue(b.state?.slack?.config ?? {}, config)) delete next.slackStages;
        if (!await this.commit(b, next)) {
          throw new ConfigError("Could not apply Slack settings. Check the saved assignment before reconnecting.");
        }
      }, signal));
      guard();
      this.clearProviderDiagnostics(b, "slack");
      if (active) this.startSlack(b);
      this.status(b);
    };
    const resume = async () => {
      guard();
      const config = b.state?.slack?.config;
      if (!config) throw new ConfigError("Configure a Slack bot first.");
      const snapshot = accounts.bindingSnapshot(slackAccountKey(config));
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Slack bot moved. Reopen /bot.");
      if (b.state?.slack?.active && b.slack?.live() && samePersistedValue(config, slackConfig(snapshot))) return;
      await apply(snapshot, true);
    };
    const disconnect = async (snapshot: SlackSnapshot | undefined) => {
      guard();
      snapshot = structuredClone(snapshot);
      const config = b.state?.slack?.config;
      if (!config || (snapshot && slackAccountKey(config) !== slackAccountKey(snapshot))) throw new ConfigError("Slack binding changed. Reopen /bot.");
      const key = slackAccountKey(config);
      const verifyAbsent = () => {
        if (accounts.reservation(key) || accounts.list().some(bot => slackAccountKey(bot) === key)) {
          throw new ConfigError("Slack registration or assignment exists. Reopen /bot.");
        }
      };
      if (!snapshot) verifyAbsent();
      await this.stopSlack(b);
      const detach = async () => {
        guard();
        if (!b.writer?.fence() || !hasSlack(b.state) || !samePersistedValue(b.state.slack.config, config)) throw new ConfigError("Slack binding changed.");
        // Forgetting a displaced session's projection must never release the new owner's bot.
        if (!snapshot) verifyAbsent();
        else if (owns(snapshot, config.assignmentId)) await accounts.release(snapshot, signal);
        const { slack: _removed, slackStages: _stages, ...state } = b.state;
        if (!await this.commit(b, state)) throw new ConfigError("Could not remove the Slack binding. Check /bot-status.");
      };
      // Keep removal and re-registration from racing the final absence check and local commit.
      await this.serialized(() => snapshot ? detach() : new BotRegistry(dir, "slack", isSlackAccountKey).mutateRuntime(detach, signal));
      this.clearProviderDiagnostics(b, "slack");
      this.status(b);
    };
    return { apply, disconnect, resume };
  }

  private async stopDiscord(b: SessionRuntime) {
    // Fence immediately, then wait for the retired receiver as well if a
    // first-transcript rebind was draining it when this stop arrived.
    const stopped = b.discord?.stop();
    await Promise.all([stopped, b.discordOpening]);
  }

  discordControls(b: SessionRuntime, signal: AbortSignal) {
    const accounts = new DiscordAccounts(this.agentDir());
    const guard = () => {
      signal.throwIfAborted();
      if (!this.bound(b) || b.blocked) throw new ConfigError("Session changed. Reopen /bot.");
    };
    const owns = (snapshot: DiscordSnapshot, assignmentId: string) => matchesBotOwner(snapshot.reservation,
      { sessionId: b.id, sessionFile: b.file, assignmentId });
    const apply = async (snapshot: DiscordSnapshot, active: boolean) => {
      guard();
      const config = discordConfig(snapshot);
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Discord bot moved. Reopen /bot.");
      await this.stopDiscord(b);
      await this.serialized(() => accounts.withAuthority(snapshot, async () => {
        guard();
        if (!await this.commit(b, { ...this.sessionHistory(b), discord: { active, config } })) {
          throw new ConfigError("Could not apply Discord settings. Check the saved assignment before reconnecting.");
        }
      }, signal));
      guard();
      this.clearProviderDiagnostics(b, "discord");
      if (active) this.startDiscord(b);
      this.status(b);
    };
    const resume = async () => {
      guard();
      const config = b.state?.discord?.config;
      if (!config) throw new ConfigError("Configure a Discord bot first.");
      const snapshot = accounts.bindingSnapshot(config.botId);
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Discord bot moved. Reopen /bot.");
      if (b.state?.discord?.active && b.discord?.live() && samePersistedValue(config, discordConfig(snapshot))) return;
      await apply(snapshot, true);
    };
    const disconnect = async (snapshot: DiscordSnapshot) => {
      guard();
      const config = b.state?.discord?.config;
      if (!config || config.botId !== snapshot.botId) throw new ConfigError("Discord binding changed. Reopen /bot.");
      await this.stopDiscord(b);
      await this.serialized(async () => {
        guard();
        if (!hasDiscord(b.state) || !samePersistedValue(b.state.discord.config, config)) throw new ConfigError("Discord binding changed.");
        // Forgetting a displaced session's projection must never release the new owner's bot.
        if (owns(snapshot, config.assignmentId)) await accounts.release(snapshot, signal);
        const { discord: _removed, ...state } = b.state;
        if (!await this.commit(b, state)) throw new ConfigError("Could not remove the Discord binding. Check /bot-status.");
        b.discord = undefined;
        this.clearProviderDiagnostics(b, "discord");
        this.status(b);
      });
    };
    return { apply, disconnect, resume };
  }

  private startDiscord(b: SessionRuntime) {
    if (!this.bound(b) || b.blocked || !b.state?.discord?.active) return;
    const stopped = this.stopDiscord(b);
    const accounts = new DiscordAccounts(this.agentDir());
    const runtime = new DiscordRuntime(b, {
      accounts,
      wakeDelivery: () => this.schedulePump(b),
      changed: () => {
        if (!this.bound(b) || b.discord !== runtime) return;
        this.status(b);
        if (runtime.status().ready) this.schedulePump(b);
      },
    });
    b.discord = runtime;
    b.discordOpening = this.openReceiver(b, "discord", runtime, stopped,
      config => accounts.bindingSnapshot(config.botId), discordConfig, accounts);
  }

  private startSlack(b: SessionRuntime) {
    if (!this.bound(b) || b.blocked || !b.state?.slack?.active || b.slack) return;
    b.slackStopping = undefined;
    if (!b.file) return;
    const accounts = new SlackAccounts(this.agentDir());
    const runtime = new this.Slack(b, {
      accounts,
      wakeDelivery: () => { if (b.slack === runtime) this.schedulePump(b); },
      changed: () => {
        if (!this.bound(b) || b.slack !== runtime) return;
        this.status(b);
        if (runtime.status().ready) this.schedulePump(b);
      },
    });
    b.slackDeliveryDenied = undefined;
    b.slack = runtime;
    b.slackOpening = this.openReceiver(b, "slack", runtime, undefined,
      config => accounts.bindingSnapshot(slackAccountKey(config)), slackConfig, accounts);
  }

  private async openReceiver<P extends "discord" | "slack", S extends { reservation?: BotOwner }>(
    b: SessionRuntime, provider: P, runtime: DiscordRuntime | SlackReceiver, stopped: Promise<void> | undefined,
    snapshotFor: (config: NonNullable<ProviderState[P]>["config"]) => S, configFor: (snapshot: S) => object,
    accounts: { bindSessionFile(snapshot: S, owner: BotOwner & { sessionFile: string }, signal: AbortSignal): Promise<S> },
  ) {
    const current = () => this.bound(b) && !!b.writer?.fence() && b[provider] === runtime &&
      (provider !== "slack" || !b.slackStopping) && !b.blocked && b.state?.[provider]?.active;
    // Old admissions may await the serializer. Drain and open outside it.
    try {
      await stopped;
      if (!current()) return;
      if (b.file) await this.serialized(async () => {
        const config = b.state?.[provider]?.config;
        if (!current() || !b.file || !config) return;
        const snapshot = snapshotFor(config);
        if (snapshot.reservation?.sessionFile) return;
        const durable = await b.inbox.peekState();
        const binding = durable?.[provider];
        if (!current() || durable?.sessionFile !== b.file || !binding?.active ||
          !samePersistedValue(config, binding.config) || !samePersistedValue(config, configFor(snapshot))) {
          throw new ConfigError("Bot binding changed.");
        }
        const bound = await accounts.bindSessionFile(snapshot,
          { sessionId: b.id, sessionFile: b.file, assignmentId: config.assignmentId }, b.life.signal);
        if (bound.reservation?.sessionFile !== b.file || !samePersistedValue(config, configFor(bound))) {
          throw new ConfigError("Bot owner changed.");
        }
      });
      if (!current()) return;
      await runtime.start();
    } catch {
      const name = provider === "discord" ? "Discord" : "Slack";
      if (current()) b.ctx.ui.notify(name + " could not start. Check the saved assignment and registration in /bot.", "error");
    }
  }

  githubAccounts() {
    return new GitHubAccounts(this.agentDir());
  }

  githubSnapshot(b: SessionRuntime, binding = b.state?.github) {
    if (!binding?.botId || !binding.assignmentId || b.state?.githubAdoption) throw new ConfigError("GitHub assignment is not finalized.");
    const accounts = this.githubAccounts();
    if (accounts.registryLock()) throw new ConfigError("GitHub registry is locked.");
    const snapshot = accounts.bindingSnapshot(binding.botId);
    if (!matchesBotOwner(snapshot.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: binding.assignmentId }) ||
      snapshot.registration.revision !== binding.policyRevision ||
      !samePersistedValue(snapshot.registration.account, binding.account) ||
      snapshot.registration.accountLogin !== binding.accountLogin ||
      !samePersistedValue(snapshot.registration.policy, githubPolicy(binding.config))) {
      throw new ConfigError("GitHub assignment or registration does not match this session.");
    }
    return snapshot;
  }

  private async adoptGitHub(b: SessionRuntime, legacyContinuity: boolean) {
    const state = b.state;
    const binding = state?.github;
    if (!state || !binding || state.githubMove || b.blocked || !this.bound(b)) return;
    try {
      if (binding.botId) { this.githubSnapshot(b); return; }
      const accounts = this.githubAccounts();
      const intent = state.githubAdoption ?? {
        botId: randomUUID(), assignmentId: randomUUID(), policyRevision: randomUUID(), bindingDigest: fingerprint(binding),
        legacyHistorySince: legacyContinuity ? binding.priorScopes?.[0]?.cutoff ?? binding.activatedAt : undefined,
      };
      if (!state.githubAdoption && !await this.commit(b, { ...state, githubAdoption: intent })) return;
      const fence = () => {
        if (!this.bound(b) || !b.writer?.fence() || b.blocked ||
          !b.state?.githubAdoption || !samePersistedValue(b.state.githubAdoption, intent) || fingerprint(b.state?.github ?? null) !== intent.bindingDigest) {
          throw new ConfigError("GitHub adoption evidence changed.");
        }
      };
      const registration = { botId: intent.botId, revision: intent.policyRevision, displayName: binding.config.handle,
        account: binding.account, accountLogin: binding.accountLogin, policy: githubPolicy(binding.config) };
      const owner = { sessionId: b.id, sessionFile: b.file, assignmentId: intent.assignmentId };
      await accounts.adopt(registration, owner, fence, b.life.signal);
      fence();
      const prove = () => {
        fence();
        try {
          const current = accounts.bindingSnapshot(intent.botId);
          if (!accounts.registryLock() && samePersistedValue(current.registration, registration) &&
            sameAssignment(current.reservation, owner) && !current.lock) return;
        } catch { /* Missing or damaged registry never finalizes adoption. */ }
        throw new ConfigError("GitHub adoption proof changed.");
      };
      if (!await this.commit(b, { ...b.state!, githubAdoption: undefined, github: { ...binding, botId: intent.botId,
        assignmentId: intent.assignmentId, policyRevision: intent.policyRevision, legacyHistorySince: intent.legacyHistorySince } }, prove)) {
        throw new ConfigError("GitHub adoption was not finalized.");
      }
    } catch {
      if (this.bound(b)) b.github.problem = { kind: "blocked", label: "registry hold",
        detail: "GitHub assignment is held. Inspect /bot → GitHub; if the registry lock was stranded, release it only after verifying all profile writers are stopped, then reopen this session." };
    }
  }

  async resolveGitHubSetup(b: SessionRuntime, restart = true): Promise<"ready" | "finish" | "held"> {
    if (!b.state?.githubSetup) return "ready";
    const accounts = this.githubAccounts();
    const prepared = b.state.githubSetup;
    const previous = b.state.github;
    const classify = () => {
      if (!this.bound(b) || !b.writer?.fence() || b.blocked ||
        b.state?.githubSetup !== prepared || b.state.github !== previous || accounts.registryLock()) return "held";
      const assignments = accounts.setupReservations().filter(({ reservation }) => reservation.sessionId === b.id);
      if (assignments.length > 1) return "held";
      const [entry] = assignments;
      if (!entry) {
        // Empty first connect or the release-before-claim gap. Clear only
        // the preparation; a displaced old projection is never resumed.
        return "discard";
      }
      if (entry.botId === prepared.botId &&
        matchesBotOwner(entry.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: prepared.assignmentId! })) {
        const target = accounts.bindingSnapshot(entry.botId);
        return target.registration.revision === prepared.policyRevision &&
          sameAssignment(target.reservation, entry.reservation) ? "finish" : "held";
      }
      if (entry.botId === previous?.botId && previous?.assignmentId) {
        const current = this.githubSnapshot(b);
        return sameAssignment(current.reservation, entry.reservation) ? "discard" : "held";
      }
      return "held";
    };
    const resolve = async () => {
      try {
        const result = classify();
        if (result !== "discard") return result;
        if (!await this.commit(b, { ...b.state!, githubSetup: undefined }, () => {
          try { if (classify() === "discard") return; } catch { /* Loss of registry proof. */ }
          throw new ConfigError("GitHub setup evidence changed before discard.");
        })) return "held";
        if (restart && previous?.active && !b.github.poll) {
          try {
            this.githubSnapshot(b);
            b.github.problem = undefined;
            void startPoll(b);
          } catch { /* A revoked projection stays non-runnable. */ }
        }
        return "ready";
      } catch { return "held"; }
    };
    return restart ? this.serialized(resolve) : resolve();
  }

  async finishGitHubSetup(b: SessionRuntime, signal: AbortSignal) {
    const prepared = b.state?.githubSetup;
    if (!prepared?.botId || !prepared.assignmentId) return false;
    const accounts = this.githubAccounts();
    const owner = { sessionId: b.id, sessionFile: b.file, assignmentId: prepared.assignmentId };
    const prove = () => {
      if (!this.bound(b) || !b.writer?.fence() || b.blocked || signal.aborted ||
        !b.state?.githubSetup || !samePersistedValue(b.state.githubSetup, prepared) || accounts.registryLock()) {
        throw new ConfigError("GitHub setup is not ready to finish.");
      }
      const current = accounts.bindingSnapshot(prepared.botId!);
      if (current.lock || !matchesBotOwner(current.reservation, owner) || current.registration.revision !== prepared.policyRevision ||
        !samePersistedValue(current.registration.account, prepared.account) ||
        current.registration.accountLogin !== prepared.accountLogin ||
        !samePersistedValue(current.registration.policy, githubPolicy(prepared.config))) {
        throw new ConfigError("GitHub setup lacks exact ownership proof. Select the saved bot to retry or inspect /bot-status.");
      }
    };
    prove();
    const gh = await b.github.gh.pin(signal, prepared.accountLogin);
    if ((await gh.account(signal)).id !== prepared.account.id) throw new ConfigError("Saved GitHub credential changed; setup remains held.");
    for (const repository of prepared.config.repositories) {
      prove();
      if ((await gh.repository(repository.nameWithOwner, signal)).id !== repository.id) {
        throw new ConfigError("Saved GitHub repository identity changed; setup remains held.");
      }
    }
    if (await gh.recheck(prepared.account, signal, prove) !== "same") throw new ConfigError("Saved GitHub credential changed; setup remains held.");
    return this.serialized(async () => {
      prove();
      if (!await this.commit(b, { ...b.state!, github: prepared, githubSetup: undefined }, prove)) return false;
      b.github.problem = undefined;
      if (prepared.active) void startPoll(b);
      return true;
    });
  }

  startReceiver(b: SessionRuntime) {
    if (b.state?.github?.active && !b.state.githubSetup && !b.state.githubAdoption && b.github.problem?.label !== "registry hold") void startPoll(b);
    if (b.state?.telegram?.active && !b.telegram.problem) startTelegram(b);
    if (b.state?.discord?.active) this.startDiscord(b);
    if (b.state?.slack?.active) this.startSlack(b);
  }

  stopAll(b: SessionRuntime) {
    stopPoll(b);
    stopTelegram(b);
    clearTimeout(b.pumpTimer);
    b.pumpTimer = undefined;
    return this.stopReceivers(b);
  }

  private async stopReceivers(b: SessionRuntime, provider?: ProviderId) {
    await Promise.all([
      (!provider || provider === "github") && b.github.closing,
      (!provider || provider === "discord") && this.stopDiscord(b).catch(() => {
        (b.stopFailures ??= new Set()).add("discord");
        b.ctx.ui.notify("Discord shutdown failed. Check bot ownership before reconnecting.", "error");
      }),
      (!provider || provider === "slack") && this.stopSlack(b).catch(() => {
        (b.stopFailures ??= new Set()).add("slack");
        b.ctx.ui.notify("Slack shutdown failed. Check bot ownership before reconnecting.", "error");
      }),
    ]);
  }

  failStorage(b: SessionRuntime) {
    this.stopAll(b);
    b.blocked = true;
    b.command?.abort();
    b.problem = "Inbox storage failed. Check the saved state and reload; nothing was reset.";
    b.ctx.ui.notify(b.problem, "error");
    this.status(b);
  }

  async commit(b: SessionRuntime, next: ProviderState, fence?: () => void): Promise<boolean> {
    if (!this.bound(b) || b.blocked) return false;
    let refused = false;
    try {
      if (!await this.claimWriter(b)) return false;
      const file = b.ctx.sessionManager.getSessionFile();
      const bindSlack = !b.file && file && !b.slackStopping && next.slack?.active;
      const bindDiscord = !b.file && file && b.discord && next.discord?.active;
      if (!b.file && file) {
        // Bind the inbox to the first persisted Pi transcript.
        b.inbox = new Inbox(this.agentDir(), b.id, file);
        b.file = file;
      }
      if (b.file) next.sessionFile = b.file;
      await b.inbox.saveState(next, fence && (() => {
        try { fence(); }
        catch (error) { refused = error instanceof ConfigError; throw error; }
      }));
      b.state = next;
      if (next.telegram) b.topicParent = undefined;
      if (bindDiscord) this.startDiscord(b);
      if (bindSlack) this.startSlack(b);
      return true;
    } catch {
      if (!refused && this.bound(b)) this.failStorage(b);
      return false;
    }
  }

  sessionHistory(b: SessionRuntime): ProviderState {
    return b.state ?? { version: 6, sessionId: b.id, sessionFile: b.file, reactionTargets: {}, messages: {}, replies: {} };
  }

  clearProviderDiagnostics(b: SessionRuntime, provider: ProviderId) {
    if (provider === "github") {
      b.github.problem = undefined;
      b.github.initialVerificationPending = false;
      b.github.coverage.clear();
      b.github.rejected.clear();
      b.github.unverifiedPublications.clear();
    } else if (provider === "telegram") {
      b.telegram.problem = undefined;
      b.telegram.visibilityWarnings = undefined;
      b.telegram.feedbackProblems = undefined;
      b.telegram.unsupported = undefined;
      b.telegram.verificationPending = false;
    }
    for (const [id] of b.holds) if (b.state?.messages[id]?.source.provider === provider) b.holds.delete(id);
  }

  async pauseBinding(b: SessionRuntime, signal?: AbortSignal, provider?: ProviderId) {
    if (!provider || provider === "telegram") stopTelegram(b);
    const stopping = this.stopReceivers(b, provider);
    if (!provider || provider === "github") {
      stopPoll(b);
      await this.serialized(async () => {
        if (!this.bound(b) || b.blocked || signal?.aborted) return;
        const state = b.state;
        if (hasGitHub(state) && await this.commit(b, { ...state, github: { ...state.github, active: false } })) {
          b.github.problem = undefined;
          b.ctx.ui.notify("GitHub bot paused; inbox preserved.", "info");
          this.status(b);
        }
      });
    }
    if ((!provider || provider === "telegram") && hasTelegram(b.state) && !observeTelegramMove(b)) {
      if (await editTelegramBinding(b, state => ({ ...state, telegram: { ...state.telegram, active: false } }), signal)) {
        b.telegram.problem = undefined;
        b.ctx.ui.notify(b.state.telegram.config.privateTopicId
          ? "Topic paused here. Messages may stage if another session polls; check /bot-status."
          : "Telegram bot paused; reservation and inbox preserved.", "info");
        this.status(b);
      }
    }
    await stopping;
    for (const key of ["discord", "slack"] as const) {
      if ((provider && provider !== key) || !b.state?.[key]) continue;
      await this.serialized(async () => {
        if (signal?.aborted || !b.state?.[key]) return;
        if (await this.commit(b, { ...b.state, [key]: { ...b.state[key], active: false } })) {
          const name = key === "discord" ? "Discord" : "Slack";
          b.ctx.ui.notify(name + " bot paused; assignment and inbox preserved.", "info");
          this.status(b);
        }
      });
    }
    if (!b.state?.github && !b.state?.telegram && !b.state?.discord && !b.state?.slack) b.ctx.ui.notify("No listener configured.", "info");
  }


  private bindingFingerprints(state: ProviderState | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!state) return out;
    if (state.github && !state.githubSetup && !state.githubAdoption) {
      if (!state.github.botId) out.github = fingerprint(state.github);
      else {
        try {
          const accounts = this.githubAccounts();
          if (!accounts.registryLock()) {
            const snapshot = accounts.bindingSnapshot(state.github.botId);
            out.github = fingerprint({ binding: state.github, owner: snapshot.reservation, revision: snapshot.registration.revision });
          }
        } catch { /* Missing or damaged registry is never a move ticket. */ }
      }
    }
    if (state.telegram?.config.privateTopicId) {
      try {
        const scope = this.projectedTopic(state);
        if (state.telegram.active && savedSession(scope.sessionFile, scope.sessionId) && !this.registry().topics.current(scope).provisional) {
          out.telegram = fingerprint({ binding: bindingAuthority(state.telegram), scope });
        }
      } catch { /* Stale or missing authority never seeds an automatic connection. */ }
    } else if (state.telegram) {
      let reservation: BotOwner | undefined;
      try { reservation = this.registry().reservation(state.telegram.config.botId); } catch { /* fingerprint records absence */ }
      out.telegram = fingerprint({ binding: state.telegram, reservation });
    }
    if (state.discord) {
      let reservation: BotOwner | undefined;
      try { reservation = new DiscordAccounts(this.agentDir()).reservation(state.discord.config.botId); } catch { /* recorded below */ }
      out.discord = fingerprint({ binding: state.discord, reservation });
    }
    if (state.slack) {
      let reservation: BotOwner | undefined;
      try { reservation = new SlackAccounts(this.agentDir()).reservation(slackAccountKey(state.slack.config)); } catch { /* recorded below */ }
      out.slack = fingerprint({ binding: state.slack, reservation });
    }
    return out;
  }

  private githubSkeleton(binding: NonNullable<ProviderState["github"]>) {
    return { account: binding.account, accountLogin: binding.accountLogin, active: binding.active, config: binding.config };
  }

  // Move receipt fingerprint covers identity only (account id, handle,
  // repository ids), so pause/reconfigure touches on the destination cannot
  // destroy completion proof; exactness comes from moveId + session fields.
  private githubStableFingerprint(binding: { account: { id: string }; config: { handle: string; repositories: { id: string }[] } }) {
    return fingerprint({ accountId: binding.account.id, handle: binding.config.handle,
      repositories: canonicalRepositoryIds(binding.config.repositories) });
  }

  // Full-scope digest of the intended binding (mutable active excluded),
  // stored at preparation and verified wherever marker.binding is trusted.
  private githubScopeDigest(binding: { account: unknown; accountLogin?: string; config: unknown }) {
    return fingerprint({ account: binding.account, accountLogin: binding.accountLogin, config: binding.config });
  }

  private async githubSwitchAllowed(b: SessionRuntime, binding: { account: { id: string }; accountLogin?: string; config: { repositories: { id: string; nameWithOwner: string }[] } }, sourceCwd: string) {
    if (sourceCwd === b.ctx.cwd) return { ok: true as const };
    const gh = this.createGithub(b.ctx.cwd);
    let repo: { id: string; nameWithOwner: string };
    try { repo = await gh.discover(b.life.signal); }
    catch { return { ok: false as const, reason: "repository discovery failed in this directory" }; }
    if (!binding.config.repositories.some(candidate => candidate.id === repo.id)) {
      return { ok: false as const, reason: repo.nameWithOwner + " is not in the configured repositories" };
    }
    try {
      const operation = await gh.pin(b.life.signal, binding.accountLogin);
      const account = await operation.account(b.life.signal);
      if (account.id !== binding.account.id) return { ok: false as const, reason: "GitHub account changed" };
    } catch { return { ok: false as const, reason: "GitHub account could not be verified" }; }
    return { ok: true as const };
  }

  // Shared non-waiting writer claim for the other inbox in a two-inbox move.
  // Callers decide only from state read after this claim, recheck both
  // fences at each atomic write, and release in finally.
  private async claimOtherInbox(sessionId: string, sessionFile: string) {
    const inbox = new Inbox(this.agentDir(), sessionId, sessionFile);
    const writer = await inbox.claimWriter();
    return { inbox, writer };
  }

  // Clear a source outgoing marker only when every recorded field matches
  // the completed destination's move metadata; otherwise preserve it.
  private async clearGitHubOutgoingHeld(inbox: Inbox, writer: SessionWriter,
    expected: { moveId: string; sourceSessionId: string; sourceSessionFile: string; targetSessionId: string; targetSessionFile: string; fingerprint: string; scopeDigest?: string; ownership?: GitHubMoveMarker["ownership"] },
    localFence?: () => void) {
    try {
      const state = await inbox.peekState();
      const marker = state?.githubMove;
      if (state && !marker) return true; // already clean: idempotent success
      if (!state || marker?.direction !== "outgoing" || marker.moveId !== expected.moveId ||
        marker.sourceSessionId !== expected.sourceSessionId || marker.sourceSessionFile !== expected.sourceSessionFile ||
        marker.targetSessionId !== expected.targetSessionId || marker.targetSessionFile !== expected.targetSessionFile ||
        marker.fingerprint !== expected.fingerprint || marker.reclaim ||
        !samePersistedValue(marker.ownership ?? {}, expected.ownership ?? {}) ||
        (expected.scopeDigest !== undefined && marker.scopeDigest !== expected.scopeDigest)) return false;
      await inbox.saveState({ ...state, githubMove: undefined }, () => {
        if (!writer.fence()) throw new Error("Session writer changed");
        localFence?.();
      });
      return true;
    } catch { return false; }
  }

  private githubMarkerPair(a: GitHubMoveMarker, b: GitHubMoveMarker) {
    return samePersistedValue(a.ownership ?? {}, b.ownership ?? {}) &&
      a.moveId === b.moveId && a.fingerprint === b.fingerprint && a.scopeDigest === b.scopeDigest && a.sourceCwd === b.sourceCwd &&
      a.sourceSessionId === b.sourceSessionId && a.sourceSessionFile === b.sourceSessionFile &&
      a.targetSessionId === b.targetSessionId && a.targetSessionFile === b.targetSessionFile &&
      ((a.direction === "incoming" && b.direction === "outgoing") || (a.direction === "outgoing" && b.direction === "incoming"));
  }

  private async githubTransfer(marker: GitHubMoveMarker, fence: () => void, signal: AbortSignal, reclaim = false, prepared = marker.binding) {
    const ownership = marker.ownership;
    if (!ownership) return;
    if (reclaim !== (marker.reclaim === true)) throw new ConfigError("GitHub move disposition changed.");
    const source = { sessionId: marker.sourceSessionId, sessionFile: marker.sourceSessionFile, assignmentId: ownership.sourceAssignmentId };
    const target = { sessionId: marker.targetSessionId, sessionFile: marker.targetSessionFile, assignmentId: ownership.targetAssignmentId };
    const accounts = this.githubAccounts();
    const verifiedScope = () => {
      fence();
      const { registration } = accounts.bindingSnapshot(ownership.botId);
      if (!prepared || registration.revision !== ownership.policyRevision || registration.accountLogin !== prepared.accountLogin ||
        !samePersistedValue(registration.account, prepared.account) ||
        !samePersistedValue(registration.policy, githubPolicy(prepared.config))) {
        throw new ConfigError("Registered GitHub move policy cannot be verified.");
      }
    };
    await accounts.moveOwnership(ownership.botId, ownership.policyRevision,
      reclaim ? target : source, reclaim ? source : target, verifiedScope, signal);
    return () => {
      try {
        verifiedScope();
        const latest = accounts.bindingSnapshot(ownership.botId);
        if (!accounts.registryLock() && !latest.lock && sameAssignment(latest.reservation, reclaim ? source : target)) return;
      } catch { /* No authoritative owner: keep the move evidence. */ }
      throw new ConfigError("GitHub registry ownership changed before move completion.");
    };
  }

  private githubMoveConfig(binding: NonNullable<GitHubMoveMarker["binding"]>, state: ProviderState) {
    return binding.config.contextSince ? { ...binding.config,
      contextSince: newContextGrant(state.messages, binding.config.contextSince) } : binding.config;
  }

  private githubMovedProjection(marker: GitHubMoveMarker, reclaim = false) {
    const ownership = marker.ownership;
    return ownership && { botId: ownership.botId, policyRevision: ownership.policyRevision,
      assignmentId: reclaim ? ownership.sourceAssignmentId : ownership.targetAssignmentId,
      ...(!reclaim && { moveOwnership: ownership }) };
  }

  // Settle a completed move's source cleanup and retire the local receipt
  // under both writers. Returns false (evidence preserved) when the earlier
  // source is busy or its marker does not match. Used before destructive
  // settings operations that would otherwise destroy the only proof.
  async settleGitHubReceipt(b: SessionRuntime): Promise<boolean> {
    const binding = b.state?.github;
    if (!binding?.moveId || !binding.moveSourceId || !binding.moveSourceFile) return true;
    if (!b.file || !b.writer?.fence() || !this.bound(b)) return false;
    const sourceId = binding.moveSourceId;
    const sourceFile = binding.moveSourceFile;
    const moveId = binding.moveId;
    const retire = (writerFence: () => void) => {
      const current = b.state?.github;
      if (current?.moveId !== moveId || !b.state) return this.commit(b, b.state!, writerFence).then(() => false);
      const { moveId: _m, moveSourceId: _sid, moveSourceFile: _sfile, moveOwnership: _owner, ...rest } = current;
      return this.commit(b, { ...b.state, github: rest }, writerFence);
    };
    if (sourceId === b.id) {
      if (sourceFile !== b.file) return false;
      return retire(() => { if (!this.bound(b) || !b.writer?.fence()) throw new Error("Session writer changed"); });
    }
    let claimed: Awaited<ReturnType<SessionCoordinator["claimOtherInbox"]>>;
    try { claimed = await this.claimOtherInbox(sourceId, sourceFile); } catch { return false; }
    try {
      const bothFence = () => {
        if (!this.bound(b) || !b.writer?.fence() || !claimed.writer.fence()) throw new Error("Session writer changed");
      };
      const cleared = await this.clearGitHubOutgoingHeld(claimed.inbox, claimed.writer, {
        moveId, sourceSessionId: sourceId, sourceSessionFile: sourceFile,
        targetSessionId: b.id, targetSessionFile: b.file!,
        fingerprint: this.githubStableFingerprint(this.githubSkeleton(binding)), ownership: binding.moveOwnership,
      }, bothFence);
      if (!cleared) return false;
      return await retire(bothFence);
    } catch { return false; }
    finally { await claimed.writer.close(); }
  }

  private async recoverStaleMovePeer(b: SessionRuntime, marker: GitHubMoveMarker, otherId: string, otherFile: string,
    observed: { nonce: string; pid: number }): Promise<boolean> {
    if (observed.pid === process.pid) return false;
    try { process.kill(observed.pid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
    const peer = new Inbox(this.agentDir(), otherId, otherFile);
    const validatePeer = async () => {
      const state = await peer.peekState().catch(() => undefined);
      const incoming = state?.githubMove;
      return !!state && !state.github && incoming?.direction === "incoming" && !!incoming.binding &&
        this.githubMarkerPair(marker, incoming) &&
        this.githubStableFingerprint(incoming.binding) === marker.fingerprint &&
        incoming.scopeDigest === this.githubScopeDigest(incoming.binding) && (marker.reclaim || !existsSync(otherFile));
    };
    if (!await validatePeer()) return false;
    // Explicit operator confirmation for this specific observed peer, using
    // the same confirm flow as commands.ts writer recovery. Decline or
    // unavailable interaction leaves the lock intact.
    let confirmed = false;
    try {
      confirmed = !!b.ctx.hasUI && await b.ctx.ui.confirm("Recover stopped peer session?",
        "Confirm the owning runtime of the unfinished GitHub move destination (" + otherId + ", PID " + observed.pid +
        ") has stopped. PID or age alone is not proof.", { signal: b.life.signal });
    } catch { return false; }
    if (!confirmed) return false;
    // Recheck evidence and local ownership after the prompt before release.
    if (!this.bound(b) || !b.writer?.fence() || !await validatePeer()) return false;
    await peer.recoverWriter(observed);
    return true;
  }

  private async repairGitHubMove(b: SessionRuntime) {
    const marker = b.state?.githubMove;
    const completed = b.state?.github;
    if (!marker && !(completed?.moveId && completed.moveSourceId && completed.moveSourceFile)) return;
    const hold = (message: string) => { b.switchHold = message; };
    if (marker) {
      if (marker.ownership) {
        try {
          if (this.githubAccounts().registryLock()) {
            hold("GitHub registry locked; move evidence retained. Inspect /bot-status.");
            return;
          }
        } catch {
          hold("GitHub registry cannot be verified; move evidence retained. Inspect /bot-status.");
          return;
        }
      }
      // Local role must match the marker exactly, with a distinct other end.
      const localIsSource = marker.direction === "outgoing";
      const localId = localIsSource ? marker.sourceSessionId : marker.targetSessionId;
      const localFile = localIsSource ? marker.sourceSessionFile : marker.targetSessionFile;
      const otherId = localIsSource ? marker.targetSessionId : marker.sourceSessionId;
      const otherFile = localIsSource ? marker.targetSessionFile : marker.sourceSessionFile;
      if (!b.file || !b.writer?.fence() || localId !== b.id || localFile !== b.file ||
        otherId === b.id || otherFile === b.file || marker.sourceSessionId === marker.targetSessionId ||
        marker.sourceSessionFile === marker.targetSessionFile ||
        (marker.direction === "incoming" &&
          (!marker.binding || this.githubStableFingerprint(marker.binding) !== marker.fingerprint ||
            marker.scopeDigest !== this.githubScopeDigest(marker.binding)))) {
        hold("An unfinished GitHub move marker does not match this session; inspect /bot-status. Nothing was replayed.");
        return;
      }
      let claimed: Awaited<ReturnType<SessionCoordinator["claimOtherInbox"]>> | undefined;
      try { claimed = await this.claimOtherInbox(otherId, otherFile); }
      catch (error) {
        // Crash recovery, bounded: only the exact peer of this validated
        // outgoing move, only when its lock owner is verifiably not running,
        // and only with the exact observed lock (recoverWriter rechecks).
        // Live or changed peers stay fenced; PID/age/file absence alone
        // never suffices (validated pair + scope digest are also required).
        if (localIsSource && error instanceof SessionWriterBusy &&
          await this.recoverStaleMovePeer(b, marker, otherId, otherFile, error.observed).catch(() => false)) {
          try { claimed = await this.claimOtherInbox(otherId, otherFile); } catch { claimed = undefined; }
        }
        if (!claimed) {
          hold(error instanceof SessionWriterBusy
            ? "GitHub move repair is waiting: the other session is busy in another runtime. Inspect /bot-status; GitHub stays on hold, other providers are unaffected."
            : "GitHub move repair could not claim the other session; inspect /bot-status. Nothing was replayed.");
          return;
        }
      }
      const { inbox: otherInbox, writer: otherWriter } = claimed;
      try {
        const bothFence = () => {
          if (!this.bound(b) || !b.writer?.fence() || !otherWriter.fence()) throw new Error("Session writer changed");
        };
        // Decide only from state read under both writers.
        let local = await b.inbox.peekState();
        const other = await otherInbox.peekState();
        if (!local?.githubMove || !samePersistedValue(local.githubMove, marker)) {
          hold("GitHub move marker changed during repair; inspect /bot-status. Nothing was replayed.");
          return;
        }
        if (localIsSource) {
          if (other?.github?.moveId === marker.moveId && other.github.moveSourceId === marker.sourceSessionId &&
            other.github.moveSourceFile === marker.sourceSessionFile && !marker.reclaim &&
            samePersistedValue(other.github.moveOwnership ?? {}, marker.ownership ?? {}) &&
            this.githubStableFingerprint(this.githubSkeleton(other.github)) === marker.fingerprint) {
            if (await this.commit(b, { ...local, githubMove: undefined }, bothFence)) return;
          }
          // Reachable source-side resolution: the exact paired destination
          // never materialized its transcript, so that session ID can never
          // be resumed (Pi assigns a new ID for a missing path). Restore the
          // original scope here first, then invalidate the preparation;
          // a delayed destination start then discards instead of activating.
          const incoming = other?.githubMove;
          if (other && !other.github && incoming?.direction === "incoming" && incoming.binding &&
            this.githubMarkerPair(marker, incoming) &&
            this.githubStableFingerprint(incoming.binding) === marker.fingerprint &&
            incoming.scopeDigest === this.githubScopeDigest(incoming.binding) &&
            (marker.reclaim || !existsSync(otherFile))) {
            const window = receptionWindow(undefined, local.reactionTargets, incoming.binding.config);
            let prove: (() => void) | undefined;
            if (marker.ownership) {
              const disposition = { ...marker, reclaim: true as const };
              if (!marker.reclaim && !await this.commit(b, { ...local, githubMove: disposition }, () => {
                bothFence();
                if (existsSync(otherFile)) throw new ConfigError("The destination transcript was saved before reclaim.");
              })) {
                hold("GitHub reclaim decision was not saved; reopen to recheck the destination.");
                return;
              }
              local = b.state!;
              try { prove = await this.githubTransfer(disposition, bothFence, b.life.signal, true, incoming.binding); }
              catch { hold("GitHub registry reclaim is held. Inspect /bot-status and reopen to retry."); return; }
            }
            const restored = { ...incoming.binding, ...this.githubMovedProjection(incoming, true), activatedAt: window.activatedAt, checkpoints: window.checkpoints };
            if (!await this.commit(b, { ...local, github: restored, githubMove: undefined }, prove ?? bothFence)) {
              hold("GitHub restoration could not be saved; inspect /bot-status. Nothing was replayed.");
              return;
            }
            const latestOther = await otherInbox.peekState();
            if (latestOther?.githubMove && samePersistedValue(latestOther.githubMove, incoming)) {
              await otherInbox.saveState({ ...latestOther, githubMove: undefined }, bothFence).catch(() => undefined);
            }
            b.ctx.ui.notify("GitHub was restored to this session: the destination session was never saved, so its move preparation was invalidated.", "info");
            return;
          }
          hold("GitHub was detached from this session for a move that has not completed in the destination; inspect /bot-status there. It is not still running here.");
          return;
        }
        if (!other) { hold("An unfinished GitHub move points to a missing source session; inspect /bot-status."); return; }
        if (other.github && !other.githubMove && marker.binding &&
          (!marker.ownership || (marker.ownership.botId === other.github.botId &&
            marker.ownership.sourceAssignmentId === other.github.assignmentId &&
            marker.ownership.policyRevision === other.github.policyRevision)) &&
          this.githubStableFingerprint(this.githubSkeleton(other.github)) === marker.fingerprint &&
          samePersistedValue(this.githubSkeleton(other.github), marker.binding)) {
          // Source never detached: the preparation was never committed. Discard it exactly.
          if (!await this.commit(b, { ...local, githubMove: undefined }, bothFence)) {
            hold("An abandoned GitHub move preparation could not be removed; inspect /bot-status.");
          }
          return;
        }
        if (!other.github && other.githubMove?.direction === "outgoing" && this.githubMarkerPair(marker, other.githubMove)) {
          if (other.githubMove.reclaim) { hold("GitHub move is being reclaimed by its source; the destination remains held."); return; }
          const allowed = await this.githubSwitchAllowed(b, marker.binding!, marker.sourceCwd);
          if (!allowed.ok) { hold("GitHub move cannot finish: " + allowed.reason + ". Inspect /bot-status; the source slot stays detached."); return; }
          // Discovery awaited: re-read and revalidate both sides under the held writers.
          bothFence();
          local = await b.inbox.peekState();
          const latestOther = await otherInbox.peekState();
          if (!local?.githubMove || !samePersistedValue(local.githubMove, marker) || local.github ||
            latestOther?.github || !latestOther?.githubMove || !samePersistedValue(latestOther.githubMove, other.githubMove)) {
            hold("GitHub move changed during repair checks; inspect /bot-status. Nothing was replayed.");
            return;
          }
          let prove: (() => void) | undefined;
          try { prove = await this.githubTransfer(marker, bothFence, b.life.signal); }
          catch { hold("GitHub registry transfer is held. Inspect /bot-status and reopen to retry."); return; }
          const window = receptionWindow(undefined, local.reactionTargets, marker.binding!.config);
          const github = { ...marker.binding!, config: this.githubMoveConfig(marker.binding!, local), ...this.githubMovedProjection(marker), activatedAt: window.activatedAt, checkpoints: window.checkpoints,
            moveId: marker.moveId, moveSourceId: marker.sourceSessionId, moveSourceFile: marker.sourceSessionFile };
          if (!await this.commit(b, { ...local, github, githubMove: undefined }, prove ?? bothFence)) {
            hold("GitHub move completion could not be saved; reopen this session to retry repair.");
            return;
          }
          const cleaned = await this.clearGitHubOutgoingHeld(otherInbox, otherWriter, marker, () => {
            bothFence();
            if (b.state?.github?.moveId !== marker.moveId) throw new Error("Session writer changed");
          });
          if (!cleaned) {
            const message = "GitHub move completed here but source cleanup kept its marker; inspect /bot-status.";
            hold(message);
            b.ctx.ui.notify(message, "warning");
          }
          return;
        }
        hold("An unfinished GitHub move needs manual inspection in /bot-status; nothing was replayed or restored automatically.");
        return;
      } catch {
        if (!b.switchHold) hold("GitHub move repair was interrupted; inspect /bot-status. Nothing was replayed.");
        return;
      } finally {
        await otherWriter.close();
      }
    }
    // Completed destination: clean up only a matching source outgoing marker.
    const sourceFile = completed!.moveSourceFile!;
    if (completed!.moveSourceId === b.id || sourceFile === b.file) return;
    let claimed: Awaited<ReturnType<SessionCoordinator["claimOtherInbox"]>>;
    try { claimed = await this.claimOtherInbox(completed!.moveSourceId!, sourceFile); }
    catch {
      hold("Completed GitHub move cleanup is waiting: the source session is busy. Inspect /bot-status.");
      return;
    }
    try {
      const cleared = await this.clearGitHubOutgoingHeld(claimed.inbox, claimed.writer, {
        moveId: completed!.moveId!, sourceSessionId: completed!.moveSourceId!, sourceSessionFile: completed!.moveSourceFile!,
        targetSessionId: b.id, targetSessionFile: b.file!,
        fingerprint: this.githubStableFingerprint(this.githubSkeleton(completed!)), ownership: completed!.moveOwnership,
      }, () => {
        if (!this.bound(b) || !b.writer?.fence() || b.state?.github?.moveId !== completed!.moveId) {
          throw new Error("Session writer changed");
        }
      });
      if (!cleared) {
        const message = "Completed GitHub move cleanup did not clear the source marker; inspect /bot-status.";
        hold(message);
        b.ctx.ui.notify(message, "warning");
        return;
      }
      // Cleanup confirmed (or already clean): retire the completion receipt
      // so restarts neither warn nor probe the former source again.
      const current = b.state?.github;
      if (current?.moveId === completed!.moveId) {
        const { moveId: _moveId, moveSourceId: _sid, moveSourceFile: _sfile, moveOwnership: _owner, ...rest } = current!;
        const fence = () => {
          if (!this.bound(b) || !b.writer?.fence() || !claimed.writer.fence()) throw new Error("Session writer changed");
        };
        if (!await this.commit(b, { ...b.state!, github: rest }, fence)) {
          hold("Completed GitHub move cleanup succeeded but retiring its receipt failed; inspect /bot-status.");
        }
      }
    } finally { await claimed.writer.close(); }
  }

  private async switchMove(b: SessionRuntime, ticket: SwitchTicket) {
    const providers = Object.keys(ticket.fingerprints) as ProviderId[];
    if (!providers.length || !b.file) return;
    const moved: string[] = [];
    const skipped: string[] = [];
    let sourceState: ProviderState | undefined;
    let preliminary: ProviderState | undefined;
    try { preliminary = await new Inbox(this.agentDir(), ticket.sourceId, ticket.sourceFile).peekState(); }
    catch { preliminary = undefined; }
    const sourceInbox = new Inbox(this.agentDir(), ticket.sourceId, ticket.sourceFile);
    let sourceWriter: SessionWriter | undefined;
    try {
      try {
        sourceWriter = (await this.claimOtherInbox(ticket.sourceId, ticket.sourceFile)).writer;
        sourceState = await sourceInbox.peekState();
      }
      catch (error) {
        if (error instanceof SessionWriterBusy) {
          for (const provider of providers) skipped.push(provider + " stayed in the source session: source is busy in another runtime");
          return this.finishSwitchNotice(b, ticket, moved, skipped, undefined);
        }
        // A failed source read cannot invalidate the destination's own inbox.
      }
      if (!sourceWriter || !sourceState || sourceState.sessionId !== ticket.sourceId) {
        for (const provider of providers) skipped.push(provider + " skipped: source state unavailable");
        return this.finishSwitchNotice(b, ticket, moved, skipped, undefined);
      }
      const currentFingerprints = this.bindingFingerprints(sourceState);
      for (const provider of providers) {
        if (!this.bound(b) || b.blocked) { skipped.push(provider + " skipped: destination session changed"); break; }
        // A move marker is unresolved evidence, not a vacant slot: never let
        // another switch overwrite it. Exception: this destination is the
        // earlier source of the incoming binding's receipt (return trip),
        // whose cleanup the pre-cleanup below resolves under the held writer.
        if (provider === "github" && b.state?.githubMove) {
          const destMarker = b.state.githubMove;
          const earlierSourceReturn = destMarker.direction === "outgoing" && destMarker.sourceSessionId === b.id &&
            destMarker.targetSessionId === ticket.sourceId && sourceState.github?.moveId === destMarker.moveId;
          if (!earlierSourceReturn) {
            skipped.push("github stayed in the source session: an unfinished GitHub move in this destination needs repair first"); continue;
          }
        }
        if (b.state?.[provider]) {
          if (provider === "github") {
            try {
              if (b.state.github?.botId) this.githubSnapshot(b);
              skipped.push(provider + " stayed in the source session: destination already has one (destination wins)");
            } catch {
              skipped.push(provider + " stayed in the source session: destination GitHub ownership could not be verified");
            }
            continue;
          }
          const classification = this.nativeDestinationClass(b, provider);
          if (classification === "valid") { skipped.push(provider + " stayed in the source session: destination already has one (destination wins)"); continue; }
          if (classification === "unknown") { skipped.push(provider + " stayed in the source session: destination assignment could not be verified"); continue; }
          if (provider === "slack" && Object.keys(b.state.slackStages ?? {}).length > 0) {
            skipped.push("slack stayed in the source session: destination has unresolved staged events"); continue;
          }
          // Provably displaced: fall through and replace only this projection.
        }
        if (currentFingerprints[provider] !== ticket.fingerprints[provider]) {
          skipped.push(provider + " stayed in the source session: source binding changed during the switch"); continue;
        }
        if (provider === "telegram" && sourceState.telegram?.config.privateTopicId) {
          if (ticket.reason === "resume" || resolve(ticket.sourceCwd) !== resolve(b.ctx.cwd)) {
            skipped.push("Telegram topic stayed with its saved session");
          } else {
            try {
              const scope = this.projectedTopic(sourceState);
              if (!sourceWriter.fence() || scope.sessionFile !== ticket.sourceFile ||
                  fingerprint({ binding: bindingAuthority(sourceState.telegram), scope }) !== ticket.fingerprints.telegram) throw new ConfigError();
              b.topicParent = scope;
            } catch { skipped.push("Telegram source topic changed"); }
          }
          continue;
        }
        const result = provider === "github"
          ? await this.moveGitHubSwitch(b, ticket, sourceState, preliminary?.github, sourceInbox, sourceWriter)
          : provider === "telegram" ? await this.moveTelegramSwitch(b, ticket, sourceState)
          : provider === "discord" ? await this.moveDiscordSwitch(b, ticket, sourceState)
          : await this.moveSlackSwitch(b, ticket, sourceState);
        if (result.moved) moved.push(result.label);
        else if ("detached" in result && result.detached) skipped.push(result.label + " was detached from the source and is held for repair: " + result.reason);
        else skipped.push(result.label + " stayed in the source session: " + result.reason);
        if (result.stop) break;
        try { sourceState = await sourceInbox.peekState() ?? sourceState; } catch { /* keep last validated snapshot */ }
      }
      return this.finishSwitchNotice(b, ticket, moved, skipped, sourceState);
    } catch {
      if (this.bound(b) && !b.blocked) this.failStorage(b);
      return;
    } finally {
      await sourceWriter?.close();
    }
  }

  // Classify a populated native destination slot against the registry:
  // exact current reservation (paused included) is valid; a reservation
  // held elsewhere proves this projection displaced; anything else is unknown.
  private nativeDestinationClass(b: SessionRuntime, provider: ProviderId): "valid" | "displaced" | "unknown" {
    const binding = b.state?.[provider];
    if (!binding || provider === "github") return "unknown";
    try {
      const config = binding.config as { assignmentId: string; botId?: string; teamId?: string; appId?: string };
      const assignmentId = config.assignmentId;
      if (provider === "telegram" && b.state?.telegram?.config.privateTopicId) {
        this.topicScope(b);
        return "valid";
      }
      const reservation = provider === "telegram" ? this.registry().reservation(config.botId!)
        : provider === "discord" ? new DiscordAccounts(this.agentDir()).reservation(config.botId!)
        : new SlackAccounts(this.agentDir()).reservation(slackAccountKey(config as { teamId: string; appId: string }));
      if (matchesBotOwner(reservation, { sessionId: b.id, sessionFile: b.file, assignmentId })) return "valid";
      if (reservation && reservation.sessionId !== b.id) return "displaced";
      return "unknown";
    } catch { return "unknown"; }
  }

  private finishSwitchNotice(b: SessionRuntime, ticket: SwitchTicket, moved: string[], skipped: string[], sourceState: ProviderState | undefined) {
    if (!moved.length && !skipped.length && !b.topicParent) return;
    const pending = Object.values(sourceState?.messages ?? {}).filter(record => record.status === "pending" || record.status === "dispatching").length;
    // Unreviewed semantics (presentation): reviewed uncertain sends no longer need review.
    const uncertain = Object.values(sourceState?.messages ?? {}).filter(record => record.status === "uncertain").length +
      Object.values(sourceState?.replies ?? {}).filter(reply => reply.status === "uncertain" && reply.reviewedAt === undefined).length;
    if (ticket.sourceCwd === b.ctx.cwd && !skipped.length && pending === 0 && uncertain === 0) return;
    const lines: string[] = [];
    if (moved.length) lines.push("Followed to this session: " + moved.join(", ") + ".");
    if (skipped.length) lines.push(skipped.join(". ") + ".");
    const saved = savedSession(ticket.sourceFile, ticket.sourceId);
    lines.push("Source session " + ticket.sourceId + " keeps its history" +
      (sourceState ? ": " + pending + " pending, " + uncertain + " send/delivery to review." : " (counts unavailable).") +
      (saved ? " Inspect it with /resume " + ticket.sourceId + " then /bot-status." : " (no saved transcript to resume; inspect its inbox via /bot-status after reopening it saved)."));
    b.switchNotice = lines.join(" ");
  }

  private async moveTelegramSwitch(b: SessionRuntime, ticket: SwitchTicket, sourceState: ProviderState) {
    const source = sourceState.telegram!;
    const botId = source.config.botId;
    const label = "Telegram " + botId;
    const accounts = this.registry();
    let snapshot: ReturnType<TelegramAccounts["bindingSnapshot"]>;
    try { snapshot = accounts.bindingSnapshot(botId); }
    catch { return { moved: false, label, reason: "registration changed" }; }
    if (!snapshot.reservation || !sameAssignment(snapshot.reservation,
      { sessionId: ticket.sourceId, sessionFile: ticket.sourceFile, assignmentId: source.config.assignmentId }) ||
      snapshot.lock || (source.policyRevision && snapshot.configuration.revision !== source.policyRevision)) {
      return { moved: false, label, reason: "assignment, policy or operation changed" };
    }
    const fresh = randomUUID();
    const prepared = projectTelegramConfig(snapshot.configuration, fresh);
    const preparedBinding: NonNullable<ProviderState["telegram"]> = {
      active: false, config: prepared, ...(snapshot.configuration.revision ? { policyRevision: snapshot.configuration.revision } : {}),
    };
    if (!await this.commit(b, { ...this.sessionHistory(b), telegram: preparedBinding })) {
      return { moved: false, label, reason: "destination could not save the prepared binding", stop: true };
    }
    let claim: Awaited<ReturnType<TelegramAccounts["claimBinding"]>> | undefined;
    try {
      claim = await accounts.claimBinding(botId, { sessionId: b.id, sessionFile: b.file },
        snapshot, b.life.signal, undefined, { validate: async () => {} }, fresh);
    } catch {
      let reservation: ReturnType<TelegramAccounts["reservation"]>;
      let registryFailed = false;
      try { reservation = accounts.reservation(botId); } catch { registryFailed = true; reservation = undefined; }
      if (!reservation || reservation.assignmentId !== fresh || reservation.sessionId !== b.id) {
        if (hasTelegram(b.state) && samePersistedValue(b.state.telegram, preparedBinding)) {
          const { telegram: _removed, ...rest } = b.state;
          await this.commit(b, rest);
        }
        return { moved: false, label, reason: registryFailed ? "registration unavailable" : "assignment changed before the move committed" };
      }
    }
    try {
      const at = new Date().toISOString();
      const retained = claim ? projectTelegramConfig(claim.configuration, fresh) : prepared;
      const revision = claim?.configuration.revision ?? snapshot.configuration.revision;
      const usable = Object.keys(retained.senders).length > 0 && Object.keys(retained.chats).length > 0;
      const binding: NonNullable<ProviderState["telegram"]> = source.active && usable
        ? { active: true, activatedAt: at, config: freshTelegramScope(retained, at), policyRevision: revision }
        : { active: false, config: retained, policyRevision: revision };
      if (!await this.commit(b, { ...this.sessionHistory(b), telegram: binding })) {
        return { moved: false, label, reason: "assignment moved but the destination binding could not be finished; finish it in /bot" };
      }
      let name = label;
      try { name = "Telegram @" + (accounts.list().find(account => account.botId === botId)?.username ?? botId); } catch { /* label already safe */ }
      return { moved: true, label: name };
    } finally { await claim?.close().catch(() => {}); }
  }

  private async moveDiscordSwitch(b: SessionRuntime, ticket: SwitchTicket, sourceState: ProviderState) {
    const source = sourceState.discord!;
    const botId = source.config.botId;
    const label = "Discord " + botId;
    const accounts = new DiscordAccounts(this.agentDir());
    let snapshot: DiscordSnapshot;
    try { snapshot = accounts.bindingSnapshot(botId); }
    catch { return { moved: false, label, reason: "registration unavailable" }; }
    if (!snapshot.reservation || !sameAssignment(snapshot.reservation,
      { sessionId: ticket.sourceId, sessionFile: ticket.sourceFile, assignmentId: source.config.assignmentId }) ||
      snapshot.lock || snapshot.configuration.revision !== source.config.policyRevision || !snapshot.configuration.policy) {
      return { moved: false, label, reason: "assignment, policy or operation changed" };
    }
    const fresh = randomUUID();
    const policy = snapshot.configuration.policy;
    const prepared: NonNullable<ProviderState["discord"]> = {
      active: false,
      config: { ...policy, botId, applicationId: snapshot.applicationId, assignmentId: fresh, credentialGeneration: snapshot.generation, policyRevision: snapshot.configuration.revision },
    };
    if (!await this.commit(b, { ...this.sessionHistory(b), discord: prepared })) {
      return { moved: false, label, reason: "destination could not save the prepared binding", stop: true };
    }
    let claimed: ReturnType<typeof discordConfig> | undefined;
    try {
      claimed = discordConfig(await accounts.claimBinding(snapshot, { sessionId: b.id, sessionFile: b.file }, policy, b.life.signal, undefined, fresh));
    } catch {
      let reservation: ReturnType<DiscordAccounts["reservation"]>;
      let registryFailed = false;
      try { reservation = accounts.reservation(botId); } catch { registryFailed = true; reservation = undefined; }
      if (!reservation || reservation.assignmentId !== fresh || reservation.sessionId !== b.id) {
        if (b.state?.discord && samePersistedValue(b.state.discord, prepared)) {
          const { discord: _removed, ...rest } = b.state;
          await this.commit(b, rest);
        }
        return { moved: false, label, reason: registryFailed ? "registration unavailable" : "assignment changed before the move committed" };
      }
      claimed = prepared.config;
    }
    if (!await this.commit(b, { ...this.sessionHistory(b), discord: { active: source.active, config: claimed } })) {
      return { moved: false, label, reason: "assignment moved but the destination binding could not be finished; finish it in /bot" };
    }
    // Commit already stands; a username lookup failure only defers the label.
    let discordLabel = label;
    try { discordLabel = "Discord " + (accounts.username(botId) ?? botId); } catch { /* move stands */ }
    return { moved: true, label: discordLabel };
  }

  private async moveSlackSwitch(b: SessionRuntime, ticket: SwitchTicket, sourceState: ProviderState) {
    const source = sourceState.slack!;
    const key = slackAccountKey(source.config);
    const label = "Slack " + key;
    if (Object.keys(sourceState.slackStages ?? {}).length > 0) {
      return { moved: false, label, reason: "unresolved staged events remain in the source session" };
    }
    const accounts = new SlackAccounts(this.agentDir());
    let snapshot: ReturnType<SlackAccounts["bindingSnapshot"]>;
    try { snapshot = accounts.bindingSnapshot(key); }
    catch { return { moved: false, label, reason: "registration unavailable" }; }
    if (!snapshot.reservation || !sameAssignment(snapshot.reservation,
      { sessionId: ticket.sourceId, sessionFile: ticket.sourceFile, assignmentId: source.config.assignmentId }) ||
      snapshot.lock || snapshot.configuration.revision !== source.config.policyRevision || !snapshot.configuration.policy) {
      return { moved: false, label, reason: "assignment, policy or operation changed" };
    }
    const fresh = randomUUID();
    const policy = snapshot.configuration.policy;
    const prepared: NonNullable<ProviderState["slack"]> = {
      active: false,
      config: { ...policy, teamId: snapshot.teamId, appId: snapshot.appId, botId: snapshot.botId, userId: snapshot.userId, assignmentId: fresh, credentialGeneration: snapshot.generation, policyRevision: snapshot.configuration.revision },
    };
    if (!await this.commit(b, { ...this.sessionHistory(b), slack: prepared })) {
      return { moved: false, label, reason: "destination could not save the prepared binding", stop: true };
    }
    let claimed: ReturnType<typeof slackConfig> | undefined;
    try {
      claimed = slackConfig(await accounts.claimBinding(snapshot, { sessionId: b.id, sessionFile: b.file }, policy, b.life.signal, undefined, fresh));
    } catch {
      let reservation: ReturnType<SlackAccounts["reservation"]>;
      let registryFailed = false;
      try { reservation = accounts.reservation(key); } catch { registryFailed = true; reservation = undefined; }
      if (!reservation || reservation.assignmentId !== fresh || reservation.sessionId !== b.id) {
        if (b.state?.slack && samePersistedValue(b.state.slack, prepared)) {
          const { slack: _removed, ...rest } = b.state;
          await this.commit(b, rest);
        }
        return { moved: false, label, reason: registryFailed ? "registration unavailable" : "assignment changed before the move committed" };
      }
      claimed = prepared.config;
    }
    if (!await this.commit(b, { ...this.sessionHistory(b), slack: { active: source.active, config: claimed } })) {
      return { moved: false, label, reason: "assignment moved but the destination binding could not be finished; finish it in /bot" };
    }
    return { moved: true, label: "Slack " + key };
  }

  private async moveGitHubSwitch(b: SessionRuntime, ticket: SwitchTicket, sourceState: ProviderState,
    preliminaryBinding: ProviderState["github"], sourceInbox: Inbox, sourceWriter: SessionWriter) {
    const source = sourceState.github!;
    const label = "GitHub @" + source.config.handle;
    if (sourceState.githubAdoption) return { moved: false, label, reason: "legacy adoption is incomplete" };
    const ownership = source.botId && source.assignmentId && source.policyRevision ? {
      botId: source.botId, sourceAssignmentId: source.assignmentId, targetAssignmentId: randomUUID(), policyRevision: source.policyRevision,
    } : undefined;
    const verifySourceOwnership = () => {
      if (!ownership) return;
      try {
        const accounts = this.githubAccounts();
        const snapshot = accounts.bindingSnapshot(ownership.botId);
        if (!accounts.registryLock() && !snapshot.lock && snapshot.registration.revision === ownership.policyRevision &&
          matchesBotOwner(snapshot.reservation, { sessionId: ticket.sourceId, sessionFile: ticket.sourceFile,
            assignmentId: ownership.sourceAssignmentId }) && samePersistedValue(snapshot.registration.account, source.account) &&
          snapshot.registration.accountLogin === source.accountLogin &&
          samePersistedValue(snapshot.registration.policy, githubPolicy(source.config))) return;
      } catch { /* Missing or damaged registry never authorizes a detach. */ }
      throw new ConfigError("GitHub registry ownership could not be verified.");
    };
    try { verifySourceOwnership(); }
    catch { return { moved: false, label, reason: "GitHub registry ownership could not be verified" }; }
    if (this.sessionHistory(b).githubMove) {
      return { moved: false, label, reason: "an unfinished GitHub move in this destination needs repair first" };
    }
    const allowed = await this.githubSwitchAllowed(b, preliminaryBinding ?? source, ticket.sourceCwd);
    if (!allowed.ok) return { moved: false, label, reason: allowed.reason };
    // Discovery awaited: re-read the source under its held writer and recheck.
    const afterDiscovery = await sourceInbox.peekState().catch(() => undefined);
    if (!afterDiscovery?.github || fingerprint(this.githubSkeleton(afterDiscovery.github)) !== fingerprint(this.githubSkeleton(source)) ||
      (preliminaryBinding && fingerprint(this.githubSkeleton(afterDiscovery.github)) !== fingerprint(this.githubSkeleton(preliminaryBinding)))) {
      return { moved: false, label, reason: "source binding changed during the switch" };
    }
    const moveId = randomUUID();
    const skeleton = this.githubSkeleton(source);
    const common = {
      moveId, sourceSessionId: ticket.sourceId, sourceSessionFile: ticket.sourceFile,
      targetSessionId: b.id, targetSessionFile: b.file!, sourceCwd: ticket.sourceCwd,
      fingerprint: this.githubStableFingerprint(skeleton),
      scopeDigest: this.githubScopeDigest(skeleton), ownership,
    } satisfies Omit<GitHubMoveMarker, "direction" | "binding">;
    // Every destination commit in this path fences BOTH writers; a lost
    // source fence holds the move with markers retained, never blind-completes.
    const fence = () => {
      if (!sourceWriter.fence() || !b.writer?.fence() || !this.bound(b)) throw new Error("Session writer changed");
    };
    // Resolve any earlier completed move into this source first: once this
    // binding detaches, its completion receipt for that source is gone, so
    // cleanup must happen now or the move holds here (binding intact).
    if (source.moveId && source.moveSourceId && source.moveSourceFile && source.moveSourceId === b.id && source.moveSourceFile === b.file) {
      // Receipt source IS this destination: reuse its held writer instead of
      // reacquiring it (claimWriter is non-reentrant).
      const destMarker = b.state?.githubMove;
      if (destMarker && (destMarker.direction !== "outgoing" || destMarker.moveId !== source.moveId ||
        destMarker.sourceSessionId !== b.id || destMarker.sourceSessionFile !== b.file ||
        destMarker.targetSessionId !== ticket.sourceId || destMarker.targetSessionFile !== ticket.sourceFile ||
        destMarker.fingerprint !== common.fingerprint || destMarker.reclaim ||
        !samePersistedValue(destMarker.ownership ?? {}, source.moveOwnership ?? {}))) {
        return { moved: false, label, reason: "an earlier GitHub move cleanup is pending in this destination; inspect /bot-status first" };
      }
      if (destMarker && b.state && !await this.commit(b, { ...b.state, githubMove: undefined }, fence)) {
        return { moved: false, label, reason: "an earlier GitHub move cleanup is pending in this destination; inspect /bot-status first" };
      }
      // Absent marker: already clean. Either way the receipt is settled.
    } else if (source.moveId && source.moveSourceId && source.moveSourceFile && source.moveSourceId !== ticket.sourceId) {
      let earlier: Awaited<ReturnType<SessionCoordinator["claimOtherInbox"]>> | undefined;
      try { earlier = await this.claimOtherInbox(source.moveSourceId, source.moveSourceFile); }
      catch { return { moved: false, label, reason: "an earlier GitHub move cleanup is pending in its source session; reopen that session first" }; }
      try {
        const earlierState = await earlier.inbox.peekState();
        const earlierMarker = earlierState?.githubMove;
        if (earlierMarker && (earlierMarker.direction !== "outgoing" || earlierMarker.moveId !== source.moveId ||
          earlierMarker.sourceSessionId !== source.moveSourceId || earlierMarker.sourceSessionFile !== source.moveSourceFile ||
          earlierMarker.targetSessionId !== ticket.sourceId || earlierMarker.targetSessionFile !== ticket.sourceFile ||
          earlierMarker.fingerprint !== common.fingerprint || earlierMarker.reclaim ||
          !samePersistedValue(earlierMarker.ownership ?? {}, source.moveOwnership ?? {}))) {
          return { moved: false, label, reason: "an earlier GitHub move cleanup is pending in its source session; inspect /bot-status there first" };
        }
        if (earlierMarker && !await this.clearGitHubOutgoingHeld(earlier.inbox, earlier.writer, {
          moveId: source.moveId, sourceSessionId: source.moveSourceId, sourceSessionFile: source.moveSourceFile!,
          targetSessionId: ticket.sourceId, targetSessionFile: ticket.sourceFile, fingerprint: common.fingerprint, ownership: source.moveOwnership,
        }, () => { if (!sourceWriter.fence() || !b.writer?.fence()) throw new Error("Session writer changed"); })) {
          return { moved: false, label, reason: "an earlier GitHub move cleanup is pending in its source session; inspect /bot-status there first" };
        }
      } finally { await earlier.writer.close(); }
    }
    const incoming: GitHubMoveMarker = { ...common, direction: "incoming", binding: skeleton };
    const prepareFence = () => { fence(); verifySourceOwnership(); };
    try { fence(); } catch { return { moved: false, label, reason: "source writer changed during the switch; move held" }; }
    try { verifySourceOwnership(); }
    catch { return { moved: false, label, reason: "source owner changed during the switch; move held" }; }
    if (!await this.commit(b, { ...this.sessionHistory(b), githubMove: incoming }, prepareFence)) {
      return { moved: false, label, reason: "destination could not save the move preparation", stop: true };
    }
    try {
      const latest = await sourceInbox.peekState();
      if (!latest?.github || !samePersistedValue(latest.github, source)) throw new Error("changed");
      await sourceInbox.saveState({ ...latest, github: undefined, githubMove: { ...common, direction: "outgoing" } }, prepareFence);
    } catch {
      const latest = await sourceInbox.peekState().catch(() => undefined);
      const current = b.state;
      if (latest?.github && !latest.githubMove && samePersistedValue(latest.github, source) &&
        current?.githubMove && samePersistedValue(current.githubMove, incoming)) {
        const { githubMove: _removed, ...rest } = current;
        await this.commit(b, rest, fence);
        return { moved: false, label, reason: "source detach did not complete" };
      }
      return { moved: false, label, reason: "source detach could not be verified; markers retained for repair", detached: true };
    }
    let prove: (() => void) | undefined;
    try { prove = await this.githubTransfer(incoming, fence, b.life.signal); }
    catch {
      return { moved: false, label, reason: "registry transfer is held; markers retained, reopen to repair", detached: true };
    }
    const window = receptionWindow(undefined, this.sessionHistory(b).reactionTargets, skeleton.config);
    const github = { ...skeleton, config: this.githubMoveConfig(skeleton, this.sessionHistory(b)), ...this.githubMovedProjection(incoming), activatedAt: window.activatedAt, checkpoints: window.checkpoints, moveId,
      moveSourceId: ticket.sourceId, moveSourceFile: ticket.sourceFile };
    try { fence(); } catch {
      return { moved: false, label, reason: "source writer changed before destination completion; markers retained for repair (no replay)", detached: true };
    }
    if (!await this.commit(b, { ...this.sessionHistory(b), github, githubMove: undefined }, prove ?? fence)) {
      return { moved: false, label, reason: "move detached but destination completion could not be saved; markers retained, reopen this session to repair (no replay)", detached: true, stop: true };
    }
    await this.clearGitHubOutgoingHeld(sourceInbox, sourceWriter, incoming, () => {
      fence();
      if (b.state?.github?.moveId !== moveId) throw new ConfigError("GitHub move receipt changed.");
    });
    return { moved: true, label };
  }

  private async finishFresh(b: SessionRuntime, quit = false) {
    if (!b.fresh?.writer || !b.file) return;
    try {
      const topics = this.registry().topics;
      const scope = topics.forSession({ sessionId: b.id, sessionFile: b.file }, { localOnly: true });
      if (!scope) return;
      const assignment = topics.current(scope);
      if (!assignment.provisional || !samePersistedValue(assignment.provisional, b.fresh.writer.proof)) return;
      const current = () => this.freshWriter(b) && !b.stopFailures?.has("telegram");
      if (!current()) throw new ConfigError("Session changed.");
      if (b.fresh.transcript === "saved") {
        await topics.promote(scope, b.fresh.writer.proof, current);
        return;
      }
      const empty = () => current() && b.fresh?.transcript === "missing" && !assignment.savedObserved;
      const clear = () => empty() && !b.working && !b.stopFailures?.size && !hasConversation(b.ctx) &&
        !!b.state && b.state.telegram?.config.assignmentId === scope.assignmentId &&
        !Object.keys(b.state.messages).length && !Object.keys(b.state.replies).length &&
        sessionTranscript(scope.sessionFile, scope.sessionId) === "missing";
      const cleanup = quit && clear() && samePersistedValue({ state: b.state }, { state: await b.inbox.peekState() })
        ? topics.disconnectSnapshot(scope.botId).cleanup : undefined;
      const candidate = await topics.disconnect(scope, empty, false, cleanup);
      if (candidate && clear()) {
        // The ordinary lifecycle is closed. Only the exact retained writer may authorize this bounded operation.
        await deleteTelegramTopic(b, candidate.snapshot, candidate.link, AbortSignal.timeout(2500), clear)
          .catch(() => b.ctx.ui.notify("Check Telegram deletion in Sessions. No automatic retry.", "warning"));
      }
      // The lifecycle is already closed, so ordinary commit() cannot run.
      // Remove only this retired projection; keep all history and receipts.
      if (b.state?.telegram?.config.assignmentId === scope.assignmentId && samePersistedValue({ state: b.state }, { state: await b.inbox.peekState() })) {
        await b.inbox.saveState({ ...b.state, telegram: undefined }, () => {
          if (!empty()) throw new ConfigError("Session changed.");
        });
      }
    } catch {
      b.ctx.ui.notify("Check the unfinished Telegram connection in Sessions.", "warning");
    }
  }

  private async finishSaved(b: SessionRuntime, writer: SessionWriter, scope: TopicScope) {
    const state = b.state;
    if (!state?.telegram?.active || !state.telegram.config.writesEnabled || state.sessionFile !== scope.sessionFile ||
        state.sessionId !== scope.sessionId || b.blocked || b.holds.size || b.problem || b.telegram.problem ||
        b.github.problem?.label === "registry hold" || Object.keys(state.slackStages ?? {}).length ||
        !topicCleanupSettled(b, state, true)) return;
    const owner = () => b.writer === writer && writer.fence() && b.id === scope.sessionId && b.file === scope.sessionFile &&
      b.ctx.sessionManager.getSessionId() === b.id && b.ctx.sessionManager.getSessionFile() === b.file &&
      (b.fresh ? observeTranscript(b) === "saved" : savedSession(scope.sessionFile, scope.sessionId));
    try {
      if (!owner() || b.topicAuthority !== scope || !samePersistedValue(scope, this.projectedTopic(state))) return;
      const topics = this.registry().topics;
      const target = topics.snapshot(scope.botId);
      if (!target.cleanupSaved || topics.current(scope).provisional ||
          !samePersistedValue({ state }, { state: await b.inbox.peekState() })) return;
      const candidate = await topics.disconnect(scope, owner, false, target.cleanup, true);
      if (!candidate) return;
      // The ordinary lifecycle is closed. Retire only this projection before dispatch.
      const next = { ...state, telegram: undefined };
      await b.inbox.saveState(next, () => {
        if (!owner()) throw new ConfigError("Session changed.");
      });
      b.state = next;
      b.topicAuthority = undefined;
      await deleteTelegramTopic(b, candidate.snapshot, candidate.link, AbortSignal.timeout(2500), owner, true);
    } catch {
      b.ctx.ui.notify("Check Telegram cleanup in Sessions. No automatic retry.", "warning");
    }
  }

  private canResumeTopic(b: SessionRuntime) {
    return !!b.state && !b.state.telegram && !b.topicAuthority && !b.topicParent && !b.holds.size &&
      !b.problem && !b.telegram.problem && !b.working && !b.command && this.persisted(b);
  }

  async start(ctx: ExtensionContext, switchTicket?: SwitchTicket, reason = "startup") {
    const id = ctx.sessionManager.getSessionId();
    const file = ctx.sessionManager.getSessionFile();
    if (!["startup", "new", "fork", "reload"].includes(reason)) notFresh.add(ctx.sessionManager);
    const fresh = file ? prospective(ctx, id, file) : undefined;
    if (this.current) {
      const old = this.current;
      const stopped = this.stopAll(old);
      if (old.slack) {
        old.command?.abort();
        await stopped;
      }
      old.life.abort();
      old.command?.abort();
      await old.command?.settled;
      await old.startupTopic?.done;
      await settleTelegram(old);
      await stopped;
      await this.tail;
      try { await settleGitHubReservations(old); }
      catch { old.ctx.ui.notify("GitHub feedback reservation cleanup failed; persisted recovery was retained.", "warning"); }
      await this.finishFresh(old);
      await old.writer?.close();
      if (this.current !== old) return;
    }
    const b: SessionRuntime = {
      fresh,
      coordinator: this, ctx, id, file, inbox: new Inbox(this.agentDir(), id, file), life: new AbortController(),
      blocked: false, holds: new Map(),
      github: githubRuntime(this.createGithub(ctx.cwd)), telegram: {}, working: false,
    };
    this.current = b;
    await this.serialized(() => this.restore(b, switchTicket));
    this.materialized(b);
    if (ctx.mode !== "tui" || !file) return;
    const resume = !fresh && (reason === "startup" || reason === "resume") && ctx.hasUI && this.canResumeTopic(b);
    if (!resume && (reason !== "startup" || switchTicket || b.topicParent || !fresh ||
        ctx.sessionManager.getHeader()?.parentSession || b.state || b.blocked || b.writerBusy || b.holds.size || b.telegram.problem || b.working ||
        !this.bound(b) || hasConversation(ctx) || b.command)) return;
    const warn = () => {
      if (this.bound(b)) ctx.ui.notify("Telegram auto-connect stopped. Check Sessions before connecting manually.", "warning");
    };
    try {
      const topics = this.registry().topics;
      const choice = topics.selection();
      if (!choice) return;
      const snapshot = topics.snapshot(choice.botId);
      const predecessor = resume ? topics.resumeLink(snapshot, { sessionId: id, sessionFile: file }) : undefined;
      if (resume && !predecessor) return;
      if (!topics.selected(snapshot, choice)) return warn();
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, b.life.signal]);
      const attempt = { choice, attemptId: randomUUID() };
      const done = Promise.resolve().then(() => connectTelegramTopic(b, snapshot, signal, undefined, {
        ...(predecessor ? { resume: attempt } : { automatic: attempt }), readOnly: choice.readOnly,
      }, predecessor)).catch(warn).finally(() => { b.startupTopic = undefined; });
      b.startupTopic = { controller, done };
    } catch { warn(); }
  }

  async repairTopic(b: SessionRuntime) {
    if (!await detachRemovedTelegram(b)) throw new ConfigError("Reopen to clear the retired Telegram connection.");
    if (!b.file || (!b.state?.telegram?.config.privateTopicId && !existsSync(b.file))) return;
    const accounts = this.registry();
    const session = { sessionId: b.id, sessionFile: b.file };
    // Discover even a credential hold so the exact owner can inspect and
    // disconnect locally. Only live authority may repair a runnable binding.
    const scope = accounts.topics.forSession(session, { localOnly: true });
    if (scope) {
      if (!b.writer) {
        if (!await this.claimWriter(b)) return;
        // A prior writer may have finished while the registry was inspected.
        b.state = await b.inbox.loadState();
      }
      if (accounts.topics.current(scope).provisional) {
        if (!this.persisted(b)) throw new ConfigError("Check this unfinished connection in Sessions.");
        await accounts.topics.promote(scope, b.writer!.proof, () => this.persisted(b));
      }
      await this.projectTopic(b, scope);
      return;
    }
    const config = b.state?.telegram?.config;
    if (!config?.privateTopicId || !b.state) return;
    // Disconnect or replacement may have retired this exact assignment
    // without completing the inbox write. Never resurrect it. A committed
    // dedicated replacement follows the existing Finish setup path.
    const retired = () => {
      const current = accounts.modeSnapshot(config.botId);
      return !current.pending && current.topics && [...current.topics.links, ...current.topics.retiredLinks ?? []].some(link =>
        link.topicId === config.privateTopicId && link.sessionId === b.id && link.sessionFile === b.file &&
        link.retired.includes(config.assignmentId));
    };
    if (!retired()) throw new ConfigError("Verify the existing Telegram topic before reconnecting.");
    const pending = accounts.reservations().find(r => r.reservation.sessionId === b.id);
    const target = pending && accounts.bindingSnapshot(pending.botId);
    // Only the exact conversion reservation can continue the prior session's
    // activation. Ordinary replacements still require Finish setup.
    const activation = target?.modeActivation;
    if (activation && (pending?.botId !== config.botId || pending.reservation.sessionFile !== b.file)) {
      throw new ConfigError("Verify the converted Telegram owner before continuing.");
    }
    const telegram: TelegramBinding | undefined = pending && target && {
      config: projectTelegramConfig(target.configuration, pending.reservation.assignmentId),
      ...(activation ? { active: !activation.paused, activatedAt: activation.since, policyRevision: target.configuration.revision }
        : { active: false as const }),
    };
    if (!await this.commit(b, { ...b.state, telegram }, () => {
      if (!this.persisted(b) || !retired() || accounts.topics.forSession(session) ||
          (pending && !sameAssignment(accounts.reservation(pending.botId), pending.reservation)) ||
          (activation && accounts.bindingSnapshot(config.botId).configuration.revision !== target!.configuration.revision)) {
        throw new ConfigError("Telegram changed.");
      }
    })) throw new ConfigError("Reopen to finish Telegram setup.");
    b.topicAuthority = undefined;
  }

  async restore(b: SessionRuntime, switchTicket?: SwitchTicket) {
    if (!this.bound(b)) return;
    b.writerBusy = undefined;
    b.unsupportedInbox = false;
    try {
      const snapshot = await b.inbox.peekState();
      if (!this.bound(b)) return;
      if (snapshot) {
        b.state = snapshot; // read-only until session ownership is established
        if (!await this.claimWriter(b)) return;
      } else if (switchTicket) {
        // A switch target may have no saved state yet; claiming the writer
        // now lets moved bindings commit before any receiver starts.
        if (!await this.claimWriter(b)) return;
      }
      b.blocked = false;
      b.problem = undefined;
      const restored = snapshot ? await b.inbox.loadState() : undefined;
      if (!this.bound(b)) return;
      b.state = restored;
      const uninterruptedLegacy = !!b.state?.github && !b.state.github.moveId && !b.state.githubMove;
      if (b.state) await this.repairGitHubMove(b);
      // Ownership commits before projection. Recover even if the previous
      // process stopped between those writes, before deciding destination wins.
      try { await this.repairTopic(b); }
      catch (error) {
        if (error instanceof SessionWriterBusy) throw error;
        telegramError(b, error);
      }
      if (switchTicket && this.bound(b) && !b.blocked) {
        if (switchTicket.topicParent && switchTicket.reason !== "resume" && !b.state?.telegram &&
            resolve(switchTicket.sourceCwd) === resolve(b.ctx.cwd)) b.topicParent = switchTicket.topicParent;
        if (switchTicket.reason !== "reload") await this.switchMove(b, switchTicket);
      }
      await this.adoptGitHub(b, uninterruptedLegacy && !b.state?.github?.moveId);
      const setup = await this.resolveGitHubSetup(b, false);
      if (setup === "held" || setup === "finish") b.github.problem = { kind: "blocked", label: "setup hold",
        detail: setup === "finish" ? "Use /bot → GitHub → Finish setup to verify the prepared assignment." :
          "GitHub setup ownership could not be verified. Reopen after checking registry evidence." };
      if (hasTelegram(b.state) && b.state.telegram.config.privateTopicId) {
        try {
          this.topicScope(b);
        } catch (error) { telegramError(b, error); }
      } else if (hasTelegram(b.state)) {
        try {
          const accounts = this.registry();
          const { botId } = b.state.telegram.config;
          const reservation = accounts.reservation(botId);
          const owner = telegramOwner(b);
          if (matchesTelegramOwner(reservation, owner)) {
            // A legacy writer could persist the first transcript before reopening the reservation.
            if (!reservation?.sessionFile && b.state.sessionFile && b.writer && !b.state.telegram.policyRevision) {
              accounts.reserve(botId, owner, { existingOnly: true });
            }
            await restoreTelegram(b, b.state);
          } else if (!observeTelegramMove(b)) {
            b.telegram.problem = { kind: "blocked", detail: interruptedTelegramSetup(b, accounts) };
          }
        } catch (error) { telegramError(b, error); }
      }
      // Verify a legacy file-less owner before strengthening the inbox identity.
      if (b.state && b.file && !b.state.sessionFile && !await this.commit(b, { ...b.state })) return;
    } catch (error) {
      if (this.bound(b)) {
        if (error instanceof SessionWriterBusy) {
          b.writerBusy = error;
          b.blocked = true;
          b.problem = error.message + " Use /bot to inspect ownership.";
          this.status(b);
        } else if (error instanceof UnsupportedInboxVersion) {
          b.unsupportedInbox = true;
          b.blocked = true;
          b.problem = error.message;
          b.ctx.ui.notify(b.problem, "warning");
          this.status(b);
        } else this.failStorage(b);
      }
      return;
    }
    await this.reconcile(b, true);
    this.status(b);
    if (b.switchNotice && this.bound(b)) b.ctx.ui.notify(b.switchNotice, "info");
    if (this.bound(b) && !b.blocked) this.startReceiver(b);
  }

  async shutdown(ctx: ExtensionContext, event?: { reason?: string; targetSessionFile?: string }) {
    const b = this.current;
    if (!b || b.id !== ctx.sessionManager.getSessionId()) return;
    const quitOwner = event?.reason === "quit" && b.writer && b.topicAuthority && this.bound(b) &&
      ctx.sessionManager.getSessionFile() === b.file ? { writer: b.writer, scope: b.topicAuthority } : undefined;
    const stopped = this.stopAll(b);
    if (b.slack) {
      b.command?.abort();
      await stopped;
    }
    b.life.abort();
    b.command?.abort();
    if (this.current === b) this.current = undefined;
    ctx.ui.setStatus("bot", undefined);
    await b.command?.settled;
    await b.startupTopic?.done;
    let telegramSettled = true;
    try { await settleTelegram(b); } catch { telegramSettled = false; }
    await stopped;
    await this.tail;
    try { await settleGitHubReservations(b); }
    catch {
      (b.stopFailures ??= new Set()).add("github");
      b.ctx.ui.notify("GitHub feedback reservation cleanup failed; persisted recovery was retained.", "warning");
    }
    if (b.fresh) observeTranscript(b);
    if (telegramSettled) await this.finishFresh(b, event?.reason === "quit");
    if (telegramSettled && quitOwner) await this.finishSaved(b, quitOwner.writer, quitOwner.scope);
    // Publish correlation only after retirement settled, while the source
    // writer is still ours, and never for a provider whose stop failed.
    const reason = event?.reason;
    const topicParent = reason !== "resume" && telegramSettled && !b.stopFailures?.has("telegram") &&
      !b.state?.telegram && !b.blocked && b.writer?.fence() && b.file &&
      (!existsSync(b.file) || savedSession(b.file, b.id)) ? b.topicParent : undefined;
    if (reason === "reload" && topicParent && b.file) {
      publishSwitchTicket({ profile: resolve(this.agentDir()), reason, sourceId: b.id, sourceFile: b.file,
        sourceCwd: b.ctx.cwd, targetFile: b.file, fingerprints: {}, topicParent });
    }
    const targetFile = event?.targetSessionFile;
    if ((reason === "new" || reason === "resume" || reason === "fork") && b.file && targetFile && targetFile !== b.file) {
      const fingerprints = this.bindingFingerprints(b.state);
      for (const provider of b.stopFailures ?? []) delete fingerprints[provider];
      if (!telegramSettled || (b.state?.telegram?.config.privateTopicId &&
          (b.blocked || !b.writer?.fence() || !b.topicAuthority || fingerprints.telegram !==
            fingerprint({ binding: bindingAuthority(b.state.telegram), scope: b.topicAuthority })))) delete fingerprints.telegram;
      if (Object.keys(fingerprints).length || topicParent) {
        publishSwitchTicket({
          profile: resolve(this.agentDir()), reason,
          sourceId: b.id, sourceFile: b.file, sourceCwd: b.ctx.cwd,
          targetFile, fingerprints, topicParent,
        });
      }
    }
    await b.writer?.close();
  }

  materialized(b: SessionRuntime) {
    if (b.fresh && observeTranscript(b) === "saved") {
      void this.promoteTopic(b).catch(error => { if (this.bound(b)) telegramError(b, error); });
    }
    const source = b.topicParent;
    if (!source || b.topicConnecting || !this.persisted(b)) return;
    if (b.state?.telegram) {
      b.topicParent = undefined;
      return;
    }
    b.topicConnecting = true;
    // Do not block Pi startup or a model turn on Telegram I/O. The original
    // scoped authority is rechecked through provisioning and at activation.
    void (async () => {
      const topics = this.registry().topics;
      const snapshot = topics.snapshot(source.botId);
      if (topics.current(source).paused || snapshot.attempts.some(a => a.sessionId === b.id &&
          a.status === "pending" && (!a.result || a.challenge))) {
        b.topicParent = undefined;
        throw new ConfigError("Check Telegram topic ownership before continuing.");
      }
      await connectTelegramTopic(b, snapshot, b.life.signal, source);
      b.topicParent = undefined;
    })().catch(error => {
      if (this.bound(b) && !b.state?.telegram) {
        if (!b.telegram.problem) b.ctx.ui.notify("Could not connect a Telegram topic. Check /bot → Telegram.", "warning");
        telegramError(b, error);
      }
    }).finally(() => { b.topicConnecting = false; });
  }

  settled(ctx: ExtensionContext) {
    const b = this.current;
    if (!b || b.id !== ctx.sessionManager.getSessionId()) return;
    this.materialized(b);
    void this.serialized(async () => {
      if (!this.bound(b)) return;
      if (ctx.sessionManager.getSessionFile()) {
        if (b.state && !b.file) await this.commit(b, { ...b.state });
        if (hasTelegram(b.state) && telegramLive(b, b.telegram.run) && !b.telegram.run?.ownerFile) {
          const run = b.telegram.run!;
          const epoch = b.telegram.epoch;
          if ((b.file || await this.commit(b, { ...b.state })) && telegramLive(b, run)) {
            // A concurrent receipt commit may already have bound the file. The
            // runtime still needs to reopen with the stronger reservation owner.
            run.controller.abort();
            void run.task?.then(() => {
              if (this.bound(b) && b.telegram.epoch === epoch && b.state?.telegram?.active) startTelegram(b);
            });
          }
        }
      }
      this.schedulePump(b);
    });
  }
}
