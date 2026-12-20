import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GithubError } from "./github/github.ts";
import { DEFAULT_WRITES_ENABLED, SOURCE_KINDS, isGitHubContext, reactionEmoji, validateHandle, type GlobalSettings } from "./github/model.ts";
import { envelope, readGlobalSettings, saveGlobalSettings, SessionWriterBusy } from "./core/inbox.ts";
import { discordControls } from "./discord/setup.ts";
import { discordSettings, type DiscordLifecycleFactory } from "./discord/settings.ts";
import { discordFiles, discordReference } from "./discord/model.ts";
import { slackFiles } from "./slack/model.ts";
import { slackSettings } from "./slack/settings.ts";
import { isSlackRecord, isDiscordRecord, isTelegramRecord, samePersistedValue, type GitHubState, type ProviderRecord, ConfigError } from "./core/model.ts";
import { telegramFiles, telegramReference } from "./telegram/model.ts";
import { TelegramOwnershipError } from "./telegram/accounts.ts";
import { editSettings, selectSettingsAction, type SettingsDraft } from "./settings.ts";
import type { BotOperation, SessionRuntime, SessionCoordinator } from "./core/session.ts";
import { githubState, removeGitHub, githubConfiguration } from "./github/runtime.ts";
import { telegramError, startTelegram, activateTelegram } from "./telegram/runtime.ts";
import { patchRecord } from "./core/delivery.ts";
import { botVersion } from "./version.ts";
import { slackBotLabel, slackMessageSummary, slackReplyDestination, discordBotLabel, discordMessageSummary, oneLine, operationalStatus, statusDetails, statusSummary, telegramMessageSummary, telegramBotLabel } from "./presentation.ts";
import { telegramSettings } from "./telegram/settings.ts";

function settingsDraft(state?: GitHubState, defaults: GlobalSettings = {}): SettingsDraft & { defaultSenderPending: boolean } {
  const config = state?.github.config;
  return {
    botDirty: false, globalDirty: false, defaults: { ...defaults }, accountEdited: false, defaultSenderPending: !state,
    account: state ? state.github.accountLogin ? { kind: "named", login: state.github.accountLogin } : { kind: "cli" } : { kind: "global" },
    handle: config?.handle, repositories: [...(config?.repositories ?? [])],
    authors: [...(config?.authors ?? [])], sources: [...(config?.sources ?? SOURCE_KINDS)], threads: config?.threads,
    pollIntervalSeconds: String(config?.pollIntervalSeconds ?? 30), writesEnabled: config?.writesEnabled ?? DEFAULT_WRITES_ENABLED,
    contextEnabled: config?.contextSince !== undefined, receiptLabelSuffix: config?.receiptLabelSuffix,
  };
}

function incomingLabel(r: ProviderRecord) {
  if (isSlackRecord(r)) return slackMessageSummary(r.source).label;
  if (isDiscordRecord(r)) return discordMessageSummary(r.source).label;
  if (isTelegramRecord(r)) return telegramMessageSummary(r.source).label + " · " + telegramReference(r.source.target);
  if (isGitHubContext(r)) return "context by @" + r.source.snapshot.author.login + " · " + r.source.url;
  const { trigger, sender, url } = r.source;
  return (trigger.kind === "reacted" ? reactionEmoji(trigger.reaction) + " by " : "") + "@" + sender.login + " · " + url;
}

async function inspectInbox(b: SessionRuntime, ctx: ExtensionContext, signal: AbortSignal) {
  const { coordinator } = b;
  const live = () => coordinator.bound(b) && !signal.aborted;
  const writable = () => live() && !b.blocked && !!b.writer?.fence();
  // The native editor is not abortable. End the command when opening it; edits never have write authority.
  const view = (title: string, text: string) => {
    if (live()) void ctx.ui.editor("Read-only inspection (edits ignored): " + title, text)
      .catch(() => { if (live()) ctx.ui.notify("Unable to display the original artifact.", "error"); });
  };
  while (live()) {
    if (writable()) await coordinator.serialized(async () => { if (writable()) await coordinator.reconcile(b); });
    if (!live()) return;
    coordinator.status(b);
    const records = Object.values(b.state?.messages ?? {}).filter(r => ["pending", "dispatching", "uncertain"].includes(r.status));
    const replies = Object.values(b.state?.replies ?? {}).filter(r => r.status === "uncertain" && !r.reviewedAt);
    if (!records.length && !replies.length) { ctx.ui.notify(statusSummary(b), "info"); return; }
    const labels = records.map(r => {
      const hold = b.holds.get(r.messageId);
      const status = r.status === "dispatching" ? "Delivering" : r.status === "uncertain" ? "Delivery unconfirmed" : "Pending";
      return status + " · " + incomingLabel(r) + (hold ? " · " + hold : "");
    });
    for (const reply of replies) {
      const destination = reply.provider === "telegram" ? telegramReference(reply.target) :
        reply.provider === "slack" ? slackReplyDestination(reply) :
        reply.provider === "discord" ? discordReference(reply.target) :
        reply.handle + " · " + reply.repository.nameWithOwner + " " + reply.thread.kind + " #" + reply.thread.number + " · " + reply.destinationId;
      labels.push("Send unconfirmed · " + destination);
    }
    const options = labels.map((label, i) => (i + 1) + ". " + oneLine(label).replace(/\p{Bidi_Control}/gu, ""));
    const summary = "Bot status" + (writable() ? "" : " · Read only") + " · Pi Bots " + botVersion;
    const choice = await ctx.ui.select(summary, [...options, "Details", "Close"], { signal });
    if (!live() || !choice || choice === "Close") return;
    if (choice === "Details") { ctx.ui.notify(statusDetails(b), "info"); continue; }
    const index = options.indexOf(choice);
    if (index < 0) return;
    const reply = index >= records.length ? replies[index - records.length] : undefined;
    const inspect = "View message";
    if (reply) {
      if (b.state?.replies[reply.id] !== reply) continue;
      const stored = "bodyStored" in reply && reply.bodyStored;
      const review = "Mark as reviewed";
      const actions = [...(stored ? [inspect] : []), ...(writable() ? [review] : []), "Back"];
      const action = await ctx.ui.select(choice + " · " + reply.startedAt + (stored ? "" : " · Body not stored") +
        "\nCheck conversation. Review does not resend or confirm delivery.", actions, { signal });
      if (!live()) return;
      if (b.state?.replies[reply.id] !== reply) continue;
      if (action === inspect && stored) {
        try { view(choice, await b.inbox.readContent(reply.bodyDigest)); }
        catch { if (live()) ctx.ui.notify("Unable to verify the selected content.", "error"); }
        return;
      }
      if (action !== review || !actions.includes(review)) continue;
      await coordinator.serialized(async () => {
        const state = b.state;
        if (!writable() || !state || state.replies[reply.id] !== reply || reply.status !== "uncertain" || reply.reviewedAt) return;
        const reviewed = { ...reply, reviewedAt: new Date().toISOString() };
        if (await coordinator.commit(b, { ...state, replies: { ...state.replies, [reply.id]: reviewed } })) coordinator.status(b);
      });
      continue;
    }
    const r = records[index];
    if (b.state?.messages[r.messageId] !== r) continue;
    const inspectContext = "View message context";
    const actions = [inspect, ...(isSlackRecord(r) || isDiscordRecord(r) || isTelegramRecord(r) && (r.source.reference || r.source.attachment) ? [inspectContext] : [])];
    const canEdit = writable();
    if (canEdit && r.status !== "dispatching") actions.push("Discard message");
    if (canEdit && r.status === "uncertain") actions.push("Retry delivery");
    const action = await ctx.ui.select(choice + " · " + r.receivedAt, actions, { signal });
    if (!live()) return;
    if (b.state?.messages[r.messageId] !== r) continue;
    if (action === inspect || action === inspectContext && actions.includes(inspectContext)) {
      try {
        const body = await b.inbox.readArtifact(r);
        const artifact = b.inbox.exposedPath(r);
        let text = body;
        if (action === inspectContext && (isTelegramRecord(r) || isDiscordRecord(r) || isSlackRecord(r))) {
          const files = isTelegramRecord(r) ? telegramFiles(r.source) : isSlackRecord(r) ? slackFiles(r.source) : discordFiles(r.source);
          for (const [index, ref] of files.entries()) {
            if (!live()) return;
            if (!index || !samePersistedValue(files[0], ref)) await b.inbox.readFileArtifact(ref, ref.size);
          }
          text = envelope(r, "", body, artifact, await b.inbox.readReference(r),
            ref => b.inbox.exposedFilePath(ref), b.inbox.referencePath(r));
        }
        view(artifact, text);
      }
      catch { if (live()) ctx.ui.notify("Unable to verify or display the selected content.", "error"); }
      return;
    }
    if (!actions.includes(action ?? "") || (action !== "Discard message" && action !== "Retry delivery")) continue;
    if (!await ctx.ui.confirm(action + "?", action === "Retry delivery" ?
      "The original may already have executed. Retry can execute it again." : "Keep the artifact and deduplication record, but stop delivery attempts.", { signal })) continue;
    if (!live()) return;
    const replace = (record: ProviderRecord): ProviderRecord => action === "Discard message" ? { ...record, status: "discarded" } : {
      ...record, status: "pending", deliveryId: randomUUID(), envelopeDigest: undefined, dispatchedAt: undefined, deliveredAt: undefined,
    };
    await coordinator.serialized(async () => {
      if (!writable()) return;
      await coordinator.reconcile(b);
      if (!writable() || b.state?.messages[r.messageId] !== r) return;
      if (await patchRecord(b, replace(r))) {
        b.holds.delete(r.messageId);
        coordinator.schedulePump(b);
        coordinator.status(b);
      }
    });
  }
}

export function registerCommands(pi: ExtensionAPI, coordinator: SessionCoordinator, openSettings: typeof editSettings, selectAction: typeof selectSettingsAction,
  discord?: DiscordLifecycleFactory) {
  async function execute(op: BotOperation, args: string, ctx: ExtensionContext): Promise<void> {
    const b = coordinator.current;
    if (!b || !coordinator.bound(b) || b.id !== ctx.sessionManager.getSessionId()) return;
    const arg = args.trim();
    if (op === "status") {
      if (arg) { ctx.ui.notify("Usage: /bot-status", "warning"); return; }
      coordinator.status(b);
      const { inbox, unreviewed } = operationalStatus(b);
      if (!ctx.hasUI || b.command || !(inbox.pending || inbox.dispatching || inbox.uncertain || unreviewed)) {
        ctx.ui.notify(statusDetails(b), "info");
        return;
      }
    }
    if (op !== "activate" && arg) { ctx.ui.notify("This command takes no arguments.", "warning"); return; }
    const canReset = () => op === "config" && b.unsupportedInbox;
    const blocked = () => b.blocked && op !== "status" && !canReset() && !(op === "config" && b.writerBusy);
    if (blocked() && !(op === "stop" && b.command)) { ctx.ui.notify(b.problem ?? "Inbox storage is blocked.", "error"); return; }
    if (op === "activate" && ["config", "inbox", "stop"].includes(arg)) {
      ctx.ui.notify("Use /bot-" + (arg === "inbox" ? "status" : arg) + " instead.", "warning");
      return;
    }
    let replaced = false;
    while (b.command) {
      if (op !== "config" && op !== "stop") {
        ctx.ui.notify("Another bot command is in progress. Use /bot-config to reopen or /bot-stop to pause.", "warning");
        return;
      }
      const previous = b.command;
      // A pause already in progress must finish before reopening settings.
      if (previous.operation !== "stop") previous.abort();
      if (op === "stop") void coordinator.stopAll(b);
      ctx.ui.notify(previous.operation === "stop" ? "Waiting for bot to pause…" : "Cancelling previous bot command…", "info");
      await previous.settled;
      if (!coordinator.bound(b) || blocked()) return;
      replaced ||= previous.operation !== "status";
    }
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const command: NonNullable<SessionRuntime["command"]> = Object.assign(new AbortController(), { settled, operation: op });
    b.command = command;
    const { signal } = command;
    const live = () => coordinator.bound(b) && b.command === command && !signal.aborted;
    const guard = () => {
      signal.throwIfAborted();
      if (!live() || b.blocked) throw new ConfigError("The bot session changed; reopen /bot-config.");
    };
    const diagnostic = (error: unknown) => error instanceof ConfigError || error instanceof TelegramOwnershipError ? error.message : error instanceof GithubError ?
      "GitHub validation failed. Check gh authentication and repository access." : "Bot command failed. Check Pi Bots storage and retry.";
    const { pinIdentity, apply } = githubConfiguration(b, ctx, command, live, guard);
    try {
      if (op === "status") { await inspectInbox(b, ctx, signal); return; }
      if (op === "config" && !ctx.hasUI) { ctx.ui.notify("Configuration requires interactive Pi.", "warning"); return; }
      if (op === "config" || op === "activate") {
        try {
          if (!b.writer && (b.writerBusy || !canReset())) {
            const observed = b.writerBusy?.observed;
            try {
              // A normal release needs no destructive recovery or confirmation.
              if (!await coordinator.claimWriter(b)) return;
            } catch (error) {
              if (!live()) return;
              if (!observed || !(error instanceof SessionWriterBusy)) throw error;
              const changed = "Session ownership changed. Reload before retrying.";
              if (!samePersistedValue(error.observed, observed)) throw new ConfigError(changed);
              if (!await ctx.ui.confirm("Recover stopped Pi Bots session?", "Confirm the owning runtime has stopped (PID " +
                observed.pid + "). PID or age alone is not proof.", { signal }) || !live()) return;
              try {
                await b.inbox.recoverWriter(observed);
                if (!live() || !await coordinator.claimWriter(b)) return;
              } catch { throw new ConfigError(changed); }
            }
            // Finish restoring a newly acquired writer before a replacing command can use it.
            await coordinator.serialized(() => coordinator.restore(b));
            if (!live() || b.blocked) return;
          }
          if (canReset()) {
            if (!await ctx.ui.confirm("Start fresh in this Pi session?",
              "Archive the incompatible inbox and configure the bots again. The Pi conversation, other sessions and credentials stay intact. Previous delivery and reply history will not be available in the new inbox. Stop any older Pi Bots runtimes before continuing.", { signal }) || !live()) return;
            await coordinator.serialized(async () => {
              if (!live() || !canReset() || !await coordinator.claimWriter(b) || !live()) return;
              const archive = await b.inbox.archiveUnsupported(b.writer!);
              if (archive && coordinator.bound(b)) {
                ctx.ui.notify("Previous inbox archived at " + oneLine(archive), "info");
                // Recover only this session's now-incomplete assignment, using
                // the existing registry lock and exact observed owner checks.
                try {
                  const accounts = coordinator.registry();
                  for (const { botId, reservation } of accounts.reservations()) {
                    if (reservation.sessionId !== b.id || (reservation.sessionFile && reservation.sessionFile !== b.file)) continue;
                    await accounts.recoverReservation(botId, reservation,
                      async () => coordinator.bound(b) && !(await b.inbox.peekState()), signal);
                  }
                } catch {
                  if (coordinator.bound(b)) ctx.ui.notify("Inbox archived; Telegram assignment cleanup incomplete. Check Telegram settings before binding a bot.", "warning");
                }
              }
              await coordinator.restore(b);
            });
            if (!live() || b.blocked) return;
          }
        } catch (error) {
          if (error instanceof SessionWriterBusy) {
            b.writerBusy = error;
            b.blocked = true;
            b.problem = error.message + " Use /bot-config to inspect ownership.";
            coordinator.status(b);
            ctx.ui.notify(b.problem, "warning");
            return;
          }
          throw error;
        }
      }
      if (op === "stop") {
        try { await coordinator.pauseBinding(b, signal); }
        catch (error) { if (live()) telegramError(b, error); }
        return;
      }
      // A replaced configuration may have cancelled a paused-for-edit receiver.
      if (replaced && op === "config" && b.state?.telegram?.active) startTelegram(b);
      if (op === "activate") {
        const hasOther = !!(b.state?.telegram || b.state?.discord || b.state?.slack);
        const s = githubState(b);
        if (s?.github.active && b.github.poll && !b.github.poll.signal.aborted && (!arg || arg === s.github.config.handle) && (arg || !hasOther)) {
          ctx.ui.notify("Already active as " + s.github.config.handle + " · " + (operationalStatus(b).github.label ?? "active") + "; see /bot-status.", "info");
          return;
        }
        if (arg || b.state?.github || !hasOther) {
          command.provider = "github";
          try {
            if (arg) validateHandle(arg);
            if (arg || !b.state?.github?.active || !b.github.poll || b.github.poll.signal.aborted) {
              const draft = settingsDraft(s, s ? undefined : await readGlobalSettings(coordinator.agentDir()));
              if (arg) draft.handle = arg;
              await apply(draft, true);
              if (live()) ctx.ui.notify("Activated as " + githubState(b)!.github.config.handle + " · " +
                githubState(b)!.github.config.repositories.map(repo => repo.nameWithOwner).join(", ") +
                " · GitHub account: " + githubState(b)!.github.account.login + " (source discovery continues)", "info");
            }
          } catch (error) {
            if (arg || !hasOther || !live()) throw error;
            ctx.ui.notify(diagnostic(error), "warning");
          }
        }
        if (!arg && b.state?.telegram && live()) {
          command.provider = "telegram";
          try { await activateTelegram(b, signal); }
          catch (error) { if (live()) telegramError(b, error); }
        }
        if (!arg && b.state?.discord && discord && live()) {
          command.provider = "discord";
          try { await discord(b, signal).resume(); }
          catch (error) { if (live()) ctx.ui.notify(error instanceof ConfigError ? error.message : "Unable to resume Discord. Check /bot-status.", "error"); }
        }
        if (!arg && b.state?.slack && live()) {
          command.provider = "slack";
          try { await coordinator.slackControls(b, signal).resume(); }
          catch (error) { if (live()) ctx.ui.notify(error instanceof ConfigError ? error.message : "Unable to resume Slack. Check /bot-status.", "error"); }
        }
        return;
      }
      const profile = coordinator.agentDir();
      let selectedProvider: string | undefined;
      for (;;) {
        guard();
        const github = githubState(b);
        const telegram = b.state?.telegram;
        const dc = b.state?.discord;
        const slack = b.state?.slack;
        const bindingLabel = (name: string, active: boolean) => active ? name : name + " · Paused";
        let telegramLabel = "Not connected";
        if (telegram) {
          try {
            const accounts = coordinator.registry();
            const account = accounts.list().find(a => a.botId === telegram.config.botId);
            const name = telegramBotLabel(account ?? { botId: telegram.config.botId });
            telegramLabel = !coordinator.ownsTelegram(b, accounts, telegram.config.botId) ? name + " · Moved" :
              !telegram.activatedAt ? name + " · Finish setup" : bindingLabel(name, telegram.active);
          } catch { telegramLabel = "Attention required"; }
        }
        const provider = await selectAction(ctx, signal, "Pi Bots settings · " + botVersion, [
          { id: "github", label: "GitHub", value: (github ? bindingLabel(github.github.config.handle, github.github.active) : "Not connected") + " ›" },
          { id: "telegram", label: "Telegram", value: telegramLabel + " ›" },
          ...(discord ? [{ id: "discord", label: "Discord", value: (dc ? bindingLabel(discordBotLabel(b, dc.config.botId), dc.active) : "Not connected") + " ›" }] : []),
          { id: "slack", label: "Slack", value: (slack ? bindingLabel(slackBotLabel(b, slack.config), slack.active) : "Not connected") + " ›" },
        ], selectedProvider ?? (github ? "github" : telegram ? "telegram" : b.state?.discord ? "discord" : b.state?.slack ? "slack" : undefined));
        guard();
        selectedProvider = provider;
        if (provider === "slack") {
          command.provider = "slack";
          await slackSettings(selectAction, b, signal, coordinator.slackControls(b, signal));
          command.provider = undefined;
          continue;
        }
        if (provider === "discord" && discord) {
          command.provider = "discord";
          await discordSettings(selectAction, b, signal, discordControls(b, signal, discord(b, signal)));
          command.provider = undefined;
          continue;
        }
        if (provider === "telegram") {
          command.provider = "telegram";
          await telegramSettings(selectAction, b, signal);
          command.provider = undefined;
          continue;
        }
        if (provider !== "github") return;
        command.provider = "github";
        let savedDefaults = await readGlobalSettings(profile);
        guard();
        const draft = settingsDraft(githubState(b), savedDefaults);
        let saving = false;
        await openSettings(ctx, draft, {
          signal,
          remove: githubState(b) ? async () => {
            if (!await ctx.ui.confirm("Disconnect GitHub bot from this session?", "Stop listening and remove session settings. History, CLI credentials and the profile default are preserved. Unapplied changes are discarded.", { signal })) return false;
            guard();
            if (!await removeGitHub(b, signal)) throw new ConfigError("Removal was not completed. Reopen settings and retry.");
            ctx.ui.notify("Removed GitHub bot from Pi Bots.", "info");
            return true;
          } : undefined,
          lifecycle: {
            label: () => githubState(b)?.github.active ? "Pause bot" : githubState(b) ? "Resume bot" : "Connect bot",
            saveStarts: () => !githubState(b),
            run: async candidate => {
              guard();
              if (githubState(b)?.github.active) await coordinator.pauseBinding(b, signal, "github");
              else await apply(candidate, true);
              guard();
              Object.assign(candidate, settingsDraft(githubState(b), candidate.defaults));
              return undefined;
            },
          },
          listAccounts: async () => {
            guard();
            const accounts = await b.github.gh.listAccounts(signal);
            guard();
            return accounts.map(account => account.login);
          },
          save: async draft => {
            guard();
            if (saving) throw new ConfigError("A settings save is already in progress.");
            saving = true;
            try {
              const { defaultAccount, defaultHandle } = draft.defaults;
              const accountChanged = draft.globalDirty && defaultAccount !== savedDefaults.defaultAccount;
              const handleChanged = draft.globalDirty && defaultHandle !== savedDefaults.defaultHandle;
              if (handleChanged && defaultHandle !== undefined) validateHandle(defaultHandle);
              if (accountChanged && defaultAccount !== undefined) {
                const { operation, account } = await pinIdentity(defaultAccount);
                if (await operation.recheck(account, signal) !== "same") throw new ConfigError("Default GitHub credential changed. Retry the save.");
              }
              const botApplied = draft.botDirty;
              if (botApplied) {
                await apply(draft, false);
                guard();
                Object.assign(draft, settingsDraft(githubState(b), draft.defaults), {
                  globalDirty: draft.globalDirty, repositoryNames: undefined, authorLogins: undefined, threadEdit: undefined,
                });
              }
              guard();
              if (draft.globalDirty) {
                try {
                  const merged = await readGlobalSettings(profile);
                  if (accountChanged) {
                    if (defaultAccount === undefined) delete merged.defaultAccount;
                    else merged.defaultAccount = defaultAccount;
                  }
                  if (handleChanged) {
                    if (defaultHandle === undefined) delete merged.defaultHandle;
                    else merged.defaultHandle = defaultHandle;
                  }
                  await saveGlobalSettings(profile, merged, signal);
                  savedDefaults = merged;
                  draft.defaults = { ...merged };
                }
                catch {
                  guard();
                  return (botApplied ? "Bot configuration saved and applied; " : "") +
                    "global default was not saved. Check profile settings storage and retry.";
                }
                guard();
                draft.globalDirty = false;
              }
              if (botApplied) ctx.ui.notify("Bot configuration saved and " + (b.state?.github?.active ? "active." : "paused."), "info");
              return undefined;
            } catch (error) {
              guard();
              return diagnostic(error);
            } finally { saving = false; }
          },
        });
      }
    } catch (error) {
      if (live()) ctx.ui.notify(diagnostic(error), "error");
    } finally {
      if (b.github.activation === command) {
        b.github.activation = undefined;
        coordinator.status(b);
      }
      if (b.command === command) b.command = undefined;
      settle();
    }
  }

  const commands: [string, BotOperation, string][] = [
    ["bot", "activate", "Activate or resume bots ([handle] selects GitHub)"],
    ["bot-config", "config", "Configure bot settings"],
    ["bot-status", "status", "Show bot status, inspect messages and review uncertain sends"],
    ["bot-stop", "stop", "Pause all configured bots"],
  ];
  for (const [name, op, description] of commands) {
    pi.registerCommand(name, { description, handler: (args, ctx) => execute(op, args, ctx) });
  }
}
