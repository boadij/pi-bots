import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BotRegistry, matchesBotOwner, type BotOwner } from "./bot-ownership.ts";
import { DiscordAccounts, discordConfig, type DiscordSnapshot } from "../discord/accounts.ts";
import { DiscordRuntime } from "../discord/runtime.ts";
import { SlackRuntime } from "../slack/runtime.ts";
import { SlackAccounts, slackConfig, type SlackSnapshot } from "../slack/accounts.ts";
import { isSlackAccountKey, slackAccountKey } from "../slack/model.ts";
import type { Github } from "../github/github.ts";
import { Inbox, UnsupportedInboxVersion, SessionWriterBusy, type SessionWriter } from "./inbox.ts";
import { ConfigError, samePersistedValue, type ProviderId, hasSlack, hasDiscord, hasGitHub, hasTelegram, type ProviderRecord, type ProviderState } from "./model.ts";
import { TelegramAccounts, matchesTelegramOwner } from "../telegram/accounts.ts";
import { type GitHubRuntime, githubRuntime, stopPoll, startPoll } from "../github/runtime.ts";
import {
  type TelegramRuntime, refreshTelegramGroup, telegramOwner, telegramLive, stopTelegram, settleTelegram, telegramError,
  startTelegram, editTelegramBinding, observeTelegramMove, restoreTelegram, interruptedTelegramSetup,
} from "../telegram/runtime.ts";
import { patchRecord, reconcile, schedulePump } from "./delivery.ts";
import { renderStatus } from "../presentation.ts";

type SlackReceiver = Pick<SlackRuntime, "deliveryAccess" | "status" | "live" | "start" | "stop" | "executing" | "activity" | "wakeFeedback" | "publish">;
type SlackConstructor = new (b: SessionRuntime, options: { accounts: SlackAccounts; wakeDelivery(): void; changed(): void }) => SlackReceiver;

export type BotOperation = "activate" | "config" | "status" | "stop";
export type SessionRuntime = {
  ctx: ExtensionContext;
  id: string;
  file?: string;
  inbox: Inbox;
  readonly coordinator: SessionCoordinator;
  github: GitHubRuntime;
  telegram: TelegramRuntime;
  slack?: SlackReceiver;
  slackExecution?: Set<string>;
  slackDeliveryDenied?: Set<string>;
  slackOpening?: Promise<void>;
  slackStopping?: Promise<void>;
  discord?: DiscordRuntime;
  discordExecution?: Set<string>;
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
};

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
    return matchesTelegramOwner(accounts.reservation(botId), telegramOwner(b));
  }

  patchRecord(b: SessionRuntime, record: ProviderRecord) {
    return patchRecord(b, record);
  }

  telegramLive(b: SessionRuntime) {
    return telegramLive(b, b.telegram.run);
  }

  refreshTelegramGroup(b: SessionRuntime, chatId: string) {
    refreshTelegramGroup(b, chatId);
  }

  status(b: SessionRuntime) {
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

  async claimWriter(b: SessionRuntime) {
    if (!b.writer) {
      const writer = await b.inbox.claimWriter();
      if (!this.bound(b)) { await writer.close(); return false; }
      b.writer = writer;
    }
    return this.bound(b);
  }

  private stopSlack(b: SessionRuntime) {
    if (b.slackStopping) return b.slackStopping;
    const runtime = b.slack;
    b.slackExecution?.clear();
    // stop() fences new work synchronously. Keep the retiring operation attached
    // for status cleanup and confirmed receipts until both startup and stop settle.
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
      if (!this.bound(b) || b.blocked) throw new ConfigError("Session changed. Reopen /bot-config.");
    };
    const owns = (snapshot: SlackSnapshot, assignmentId: string) => matchesBotOwner(snapshot.reservation,
      { sessionId: b.id, sessionFile: b.file, assignmentId });
    const apply = async (snapshot: SlackSnapshot, active: boolean) => {
      guard();
      snapshot = structuredClone(snapshot);
      const config = slackConfig(snapshot);
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Slack bot moved. Reopen /bot-config.");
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
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Slack bot moved. Reopen /bot-config.");
      if (b.state?.slack?.active && b.slack?.live() && samePersistedValue(config, slackConfig(snapshot))) return;
      await apply(snapshot, true);
    };
    const disconnect = async (snapshot: SlackSnapshot | undefined) => {
      guard();
      snapshot = structuredClone(snapshot);
      const config = b.state?.slack?.config;
      if (!config || (snapshot && slackAccountKey(config) !== slackAccountKey(snapshot))) throw new ConfigError("Slack binding changed. Reopen /bot-config.");
      const key = slackAccountKey(config);
      const verifyAbsent = () => {
        if (accounts.reservation(key) || accounts.list().some(bot => slackAccountKey(bot) === key)) {
          throw new ConfigError("Slack registration or assignment exists. Reopen /bot-config.");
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
      if (!this.bound(b) || b.blocked) throw new ConfigError("Session changed. Reopen /bot-config.");
    };
    const owns = (snapshot: DiscordSnapshot, assignmentId: string) => matchesBotOwner(snapshot.reservation,
      { sessionId: b.id, sessionFile: b.file, assignmentId });
    const apply = async (snapshot: DiscordSnapshot, active: boolean) => {
      guard();
      const config = discordConfig(snapshot);
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Discord bot moved. Reopen /bot-config.");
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
      if (!owns(snapshot, config.assignmentId)) throw new ConfigError("Discord bot moved. Reopen /bot-config.");
      if (b.state?.discord?.active && b.discord?.live() && samePersistedValue(config, discordConfig(snapshot))) return;
      await apply(snapshot, true);
    };
    const disconnect = async (snapshot: DiscordSnapshot) => {
      guard();
      const config = b.state?.discord?.config;
      if (!config || config.botId !== snapshot.botId) throw new ConfigError("Discord binding changed. Reopen /bot-config.");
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
    b.discordExecution?.clear();
    b.discord = runtime;
    b.discordOpening = this.openReceiver(b, "discord", runtime, stopped,
      config => accounts.bindingSnapshot(config.botId), discordConfig, accounts);
  }

  private startSlack(b: SessionRuntime) {
    if (!this.bound(b) || b.blocked || !b.state?.slack?.active || b.slack) return;
    b.slackStopping = undefined;
    if (!b.file) return;
    b.slackExecution?.clear();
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
      runtime.executing(!!b[`${provider}Execution`]);
      await runtime.start();
    } catch {
      const name = provider === "discord" ? "Discord" : "Slack";
      if (current()) b.ctx.ui.notify(name + " could not start. Check the saved assignment and registration in /bot-config.", "error");
    }
  }

  startReceiver(b: SessionRuntime) {
    if (b.state?.github?.active) startPoll(b);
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
      (!provider || provider === "discord") && this.stopDiscord(b).catch(() =>
        b.ctx.ui.notify("Discord shutdown failed. Check bot ownership before reconnecting.", "error")),
      (!provider || provider === "slack") && this.stopSlack(b).catch(() =>
        b.ctx.ui.notify("Slack shutdown failed. Check bot ownership before reconnecting.", "error")),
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
      await b.inbox.saveState(next, fence);
      b.state = next;
      if (bindDiscord) this.startDiscord(b);
      if (bindSlack) this.startSlack(b);
      return true;
    } catch {
      if (this.bound(b)) this.failStorage(b);
      return false;
    }
  }

  sessionHistory(b: SessionRuntime): ProviderState {
    return b.state ?? { version: 6, sessionId: b.id, sessionFile: b.file, reactionTargets: {}, messages: {}, replies: {} };
  }

  clearProviderDiagnostics(b: SessionRuntime, provider: ProviderId) {
    if (provider === "github") {
      b.github.problem = undefined;
      b.github.feedbackProblem = undefined;
      b.github.initialVerificationPending = false;
      b.github.coverage.clear();
      b.github.rejected.clear();
      b.github.unverifiedPublications.clear();
    } else if (provider === "telegram") {
      b.telegram.problem = undefined;
      b.telegram.visibilityWarnings = undefined;
      b.telegram.feedbackProblems = undefined;
      b.telegram.unsupported = undefined;
      b.telegram.contact = undefined;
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
        b.ctx.ui.notify("Telegram bot paused; reservation and inbox preserved.", "info");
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

  async start(ctx: ExtensionContext) {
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
      await settleTelegram(old);
      await stopped;
      await this.tail;
      await old.writer?.close();
      if (this.current !== old) return;
    }
    const id = ctx.sessionManager.getSessionId();
    const file = ctx.sessionManager.getSessionFile();
    const b: SessionRuntime = {
      coordinator: this, ctx, id, file, inbox: new Inbox(this.agentDir(), id, file), life: new AbortController(),
      blocked: false, holds: new Map(),
      github: githubRuntime(this.createGithub(ctx.cwd)), telegram: {},
    };
    this.current = b;
    await this.serialized(() => this.restore(b));
  }

  async restore(b: SessionRuntime) {
    if (!this.bound(b)) return;
    b.writerBusy = undefined;
    b.unsupportedInbox = false;
    try {
      const snapshot = await b.inbox.peekState();
      if (!this.bound(b)) return;
      if (snapshot) {
        b.state = snapshot; // read-only until session ownership is established
        if (!await this.claimWriter(b)) return;
      }
      b.blocked = false;
      b.problem = undefined;
      const restored = snapshot ? await b.inbox.loadState() : undefined;
      if (!this.bound(b)) return;
      b.state = restored;
      if (hasTelegram(b.state)) {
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
          b.problem = error.message + " Use /bot-config to inspect ownership.";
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
    if (this.bound(b) && !b.blocked) this.startReceiver(b);
  }

  async shutdown(ctx: ExtensionContext) {
    const b = this.current;
    if (!b || b.id !== ctx.sessionManager.getSessionId()) return;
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
    await settleTelegram(b);
    await stopped;
    await this.tail;
    await b.writer?.close();
  }

  settled(ctx: ExtensionContext) {
    const b = this.current;
    if (!b || b.id !== ctx.sessionManager.getSessionId()) return;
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
