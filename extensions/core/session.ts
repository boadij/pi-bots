import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesBotOwner } from "./bot-ownership.ts";
import { DiscordAccounts, discordConfig, type DiscordSnapshot } from "../discord/accounts.ts";
import { DiscordRuntime } from "../discord/runtime.ts";
import type { Github } from "../github/github.ts";
import { Inbox, UnsupportedInboxVersion, SessionWriterBusy, type SessionWriter } from "./inbox.ts";
import { ConfigError, samePersistedValue, type ProviderId, hasDiscord, hasGitHub, hasTelegram, type ProviderRecord, type ProviderState } from "./model.ts";
import { TelegramAccounts, matchesTelegramOwner } from "../telegram/accounts.ts";
import { type GitHubRuntime, githubRuntime, stopPoll, startPoll } from "../github/runtime.ts";
import {
  type TelegramRuntime, refreshTelegramGroup, telegramOwner, telegramLive, stopTelegram, settleTelegram, telegramError,
  startTelegram, editTelegramBinding, observeTelegramMove, restoreTelegram, interruptedTelegramSetup,
} from "../telegram/runtime.ts";
import { patchRecord, reconcile, schedulePump } from "./delivery.ts";
import { renderStatus } from "../presentation.ts";

export type BotOperation = "activate" | "config" | "status" | "stop";
export type SessionRuntime = {
  ctx: ExtensionContext;
  id: string;
  file?: string;
  inbox: Inbox;
  readonly coordinator: SessionCoordinator;
  github: GitHubRuntime;
  telegram: TelegramRuntime;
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

  constructor(pi: ExtensionAPI, agentDir: () => string, createGithub: (cwd: string) => Github, telegramFetch?: typeof fetch) {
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
    const current = () => this.bound(b) && !!b.writer?.fence() && b.discord === runtime && !b.blocked && b.state?.discord?.active;
    // An old receiver can have admissions awaiting our serializer. Never hold
    // it while draining the old receiver or opening a new network connection.
    const open = async () => {
      await stopped;
      if (!current()) return;
      if (b.file) await this.serialized(async () => {
        if (!current() || !b.file || !hasDiscord(b.state)) return;
        const { config } = b.state.discord;
        const snapshot = accounts.bindingSnapshot(config.botId);
        if (snapshot.reservation?.sessionFile) return;
        const durable = await b.inbox.peekState();
        if (!current() || !hasDiscord(durable) || durable.sessionFile !== b.file || !durable.discord.active ||
          !samePersistedValue(config, durable.discord.config) || !samePersistedValue(config, discordConfig(snapshot))) {
          throw new ConfigError("Discord binding changed.");
        }
        const bound = await accounts.bindSessionFile(snapshot,
          { sessionId: b.id, sessionFile: b.file, assignmentId: config.assignmentId }, b.life.signal);
        if (bound.reservation?.sessionFile !== b.file || !samePersistedValue(config, discordConfig(bound))) {
          throw new ConfigError("Discord owner changed.");
        }
      });
      if (!current()) return;
      runtime.executing(!!b.discordExecution);
      await runtime.start();
    };
    b.discordOpening = open().catch(() => {
      if (current()) b.ctx.ui.notify("Discord could not start. Check the saved assignment and registration in /bot-config.", "error");
    });
  }

  startReceiver(b: SessionRuntime) {
    if (b.state?.github?.active) startPoll(b);
    if (b.state?.telegram?.active && !b.telegram.problem) startTelegram(b);
    if (b.state?.discord?.active) this.startDiscord(b);
  }

  stopAll(b: SessionRuntime) {
    stopPoll(b);
    stopTelegram(b);
    clearTimeout(b.pumpTimer);
    b.pumpTimer = undefined;
    return this.stopDiscord(b).catch(() => b.ctx.ui.notify("Discord shutdown failed. Check bot ownership before reconnecting.", "error"));
  }

  failStorage(b: SessionRuntime) {
    this.stopAll(b);
    b.blocked = true;
    b.command?.abort();
    b.problem = "Inbox storage failed. Check the saved state and reload; nothing was reset.";
    b.ctx.ui.notify(b.problem, "error");
    this.status(b);
  }

  async commit(b: SessionRuntime, next: ProviderState): Promise<boolean> {
    if (!this.bound(b) || b.blocked) return false;
    try {
      if (!await this.claimWriter(b)) return false;
      const file = b.ctx.sessionManager.getSessionFile();
      const bindDiscord = !b.file && file && b.discord && next.discord?.active;
      if (!b.file && file) {
        // Bind the inbox to the first persisted Pi transcript.
        b.inbox = new Inbox(this.agentDir(), b.id, file);
        b.file = file;
      }
      if (b.file) next.sessionFile = b.file;
      await b.inbox.saveState(next);
      b.state = next;
      if (bindDiscord) this.startDiscord(b);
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
    const stopping = (!provider || provider === "discord") && this.stopDiscord(b).catch(() => {
      b.ctx.ui.notify("Discord shutdown failed. Check bot ownership before reconnecting.", "error");
    });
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
    if ((!provider || provider === "discord") && hasDiscord(b.state)) {
      await this.serialized(async () => {
        if (signal?.aborted || !hasDiscord(b.state)) return;
        if (await this.commit(b, { ...b.state, discord: { ...b.state.discord, active: false } })) {
          b.ctx.ui.notify("Discord bot paused; assignment and inbox preserved.", "info");
          this.status(b);
        }
      });
    }
    if (!b.state?.github && !b.state?.telegram && !b.state?.discord) b.ctx.ui.notify("No listener configured.", "info");
  }

  async start(ctx: ExtensionContext) {
    if (this.current) {
      const old = this.current;
      const stopped = this.stopAll(old);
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
    b.life.abort();
    b.command?.abort();
    this.current = undefined;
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
