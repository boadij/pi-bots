import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GithubError } from "./github/github.ts";
import { DEFAULT_WRITES_ENABLED, SOURCE_KINDS, isGitHubContext, reactionEmoji, validateHandle, type GlobalSettings } from "./github/model.ts";
import { envelope, readGlobalSettings, saveGlobalSettings, SessionWriterBusy } from "./core/inbox.ts";
import { isGitHubRecord, samePersistedValue, type GitHubState, type ProviderRecord, ConfigError } from "./core/model.ts";
import { telegramFiles, telegramReference } from "./telegram/model.ts";
import { TelegramOwnershipError } from "./telegram/accounts.ts";
import { editSettings, selectSettingsAction, type SettingsDraft } from "./settings.ts";
import type { BotOperation, SessionRuntime, SessionCoordinator } from "./core/session.ts";
import { githubState, stopPoll, removeGitHub, githubConfiguration } from "./github/runtime.ts";
import { stopTelegram, telegramError, startTelegram, activateTelegram } from "./telegram/runtime.ts";
import { patchRecord } from "./core/delivery.ts";
import { oneLine, operationalStatus, settingsStatus, statusDetails } from "./presentation.ts";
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

async function inspectInbox(b: SessionRuntime, ctx: ExtensionContext, signal: AbortSignal) {
  const { coordinator } = b;
  if (!ctx.hasUI) { ctx.ui.notify("Inbox inspection requires interactive Pi.", "warning"); return; }
  await coordinator.serialized(async () => {
    if (!signal.aborted) await coordinator.reconcile(b);
  });
  if (!coordinator.bound(b) || signal.aborted) return;
  const records = Object.values(b.state?.messages ?? {}).filter(r => ["pending", "dispatching", "uncertain"].includes(r.status));
  if (!records.length) { ctx.ui.notify("No unresolved bot messages.", "info"); return; }
  const labels = records.map((r, i) => {
    const hold = b.holds.get(r.messageId);
    const label = (i + 1) + ". " + (r.status === "dispatching" ? "Delivering" : r.status === "uncertain" ? "Delivery unconfirmed" : "Pending");
    const suffix = hold ? " · " + hold : "";
    if (!isGitHubRecord(r)) return label + (r.source.callback ? " · button selection" : r.source.reaction ? " · reaction" : "") + " · " + telegramReference(r.source.target) + suffix;
    if (isGitHubContext(r)) return oneLine(`${label} · context by @${r.source.snapshot.author.login} · ${r.source.url}${suffix}`);
    const { trigger, sender, url } = r.source;
    const reaction = trigger.kind === "reacted" ? " · " + reactionEmoji(trigger.reaction) + " by " + sender.login : "";
    return label + reaction + " · " + url + suffix;
  });
  const label = await ctx.ui.select("Bot inbox", labels, { signal });
  if (!coordinator.bound(b) || signal.aborted || label === undefined) return;
  const selected = records[labels.indexOf(label)];
  if (!selected) return;
  const r = b.state?.messages[selected.messageId];
  if (!r || r.status !== selected.status || r.deliveryId !== selected.deliveryId) return;
  const inspect = "View message";
  const inspectContext = "View message context";
  const actions = [inspect, ...(!isGitHubRecord(r) && (r.source.reference || r.source.attachment) ? [inspectContext] : [])];
  const canEdit = !!b.writer?.fence() && !b.blocked;
  if (canEdit && r.status !== "dispatching") actions.push("Discard message");
  if (canEdit && r.status === "uncertain") actions.push("Retry delivery");
  let path: string | undefined;
  try {
    await b.inbox.readArtifact(r);
    path = b.inbox.exposedPath(r);
  } catch { /* Still allow inbox actions without exposing an unverified path. */ }
  if (!coordinator.bound(b) || signal.aborted || b.state?.messages[r.messageId] !== r) return;
  const action = await ctx.ui.select(path === undefined ? "Message content unavailable" : "Bot message", actions, { signal });
  if (!coordinator.bound(b) || signal.aborted) return;
  if (action === inspect || action === inspectContext && actions.includes(inspectContext)) {
    try {
      const body = await b.inbox.readArtifact(r);
      const artifact = b.inbox.exposedPath(r);
      let text = body;
      if (action === inspectContext && !isGitHubRecord(r)) {
        const files = telegramFiles(r.source);
        for (const [index, ref] of files.entries()) {
          if (!coordinator.bound(b) || signal.aborted) return;
          if (!index || !samePersistedValue(files[0], ref)) await b.inbox.readFileArtifact(ref, ref.size);
        }
        text = envelope(r, "", body, artifact, await b.inbox.readTelegramReference(r),
          ref => b.inbox.exposedFilePath(ref), b.inbox.telegramReferencePath(r));
      }
      // Pi's read-only inspection has no abortable editor API. It owns no
      // mutation authority, so do not make command settlement await its UI.
      if (coordinator.bound(b) && !signal.aborted) void ctx.ui.editor("Read-only inspection (edits ignored): " + artifact, text)
        .catch(() => { if (coordinator.bound(b) && !signal.aborted) ctx.ui.notify("Unable to display the original artifact.", "error"); });
    }
    catch { if (coordinator.bound(b) && !signal.aborted) ctx.ui.notify("Unable to verify or display the selected content.", "error"); }
    return;
  }
  if (!actions.includes(action ?? "") || (action !== "Discard message" && action !== "Retry delivery")) return;
  if (!await ctx.ui.confirm(action + "?", action === "Retry delivery" ?
    "The original may already have executed. Retry can execute it again." : "Keep the artifact and deduplication record, but stop delivery attempts.", { signal })) return;
  if (!coordinator.bound(b) || signal.aborted) return;
  const replace = (record: ProviderRecord): ProviderRecord => action === "Discard message" ? { ...record, status: "discarded" } : {
    ...record, status: "pending", deliveryId: randomUUID(), envelopeDigest: undefined, dispatchedAt: undefined, deliveredAt: undefined,
  };
  await coordinator.serialized(async () => {
    if (!coordinator.bound(b) || signal.aborted) return;
    await coordinator.reconcile(b);
    if (signal.aborted || b.state?.messages[r.messageId] !== r) return;
    if (await patchRecord(b, replace(r))) {
      b.holds.delete(r.messageId);
      coordinator.schedulePump(b);
      coordinator.status(b);
    }
  });
}

export function registerCommands(pi: ExtensionAPI, coordinator: SessionCoordinator, openSettings: typeof editSettings, selectAction: typeof selectSettingsAction) {
  async function execute(op: BotOperation, args: string, ctx: ExtensionContext): Promise<void> {
    const b = coordinator.current;
    if (!b || !coordinator.bound(b) || b.id !== ctx.sessionManager.getSessionId()) return;
    const arg = args.trim();
    const s = githubState(b);
    if (op === "status") {
      if (arg) { ctx.ui.notify("Usage: /bot-status", "warning"); return; }
      ctx.ui.notify(statusDetails(b), "info");
      return;
    }
    if (op !== "activate" && arg) { ctx.ui.notify("This command takes no arguments.", "warning"); return; }
    if (b.writerBusy && op === "config") {
      const observed = b.writerBusy.observed;
      try {
        // A normal release needs no destructive recovery or confirmation.
        if (!await coordinator.claimWriter(b)) return;
      } catch (error) {
        if (!(error instanceof SessionWriterBusy) || !samePersistedValue(error.observed, observed)) {
          ctx.ui.notify("Session ownership changed. Reload before retrying.", "warning");
          return;
        }
        if (!await ctx.ui.confirm("Recover stopped Pi Bots session?", "Confirm the owning runtime has stopped (PID " +
          observed.pid + "). PID or age alone is not proof.")) return;
        if (!coordinator.bound(b)) return;
        try {
          await b.inbox.recoverWriter(observed);
          if (!await coordinator.claimWriter(b)) return;
        } catch { ctx.ui.notify("Session ownership changed. Reload before retrying.", "warning"); return; }
      }
      await coordinator.serialized(() => coordinator.restore(b));
      if (!b.blocked) ctx.ui.notify("Session ownership acquired. Reopen /bot-config to manage the bots.", "info");
      return;
    }
    const canReset = () => op === "config" && b.unsupportedInbox;
    if (b.blocked && !canReset()) { ctx.ui.notify(b.problem ?? "Inbox storage is blocked.", "error"); return; }
    if (op === "activate" && ["config", "inbox", "stop"].includes(arg)) {
      ctx.ui.notify("Use /bot-" + arg + " instead.", "warning");
      return;
    }
    if (op === "activate" && !b.command && s?.github.active && b.github.poll && !b.github.poll.signal.aborted && (!arg || arg === s.github.config.handle) && (arg || !b.state?.telegram)) {
      ctx.ui.notify("Already active as " + s.github.config.handle + " · " + (operationalStatus(b).github.label ?? "active") + "; see /bot-status.", "info");
      return;
    }
    let replaced = false;
    while (b.command) {
      if (op !== "config" && op !== "stop") {
        ctx.ui.notify("Bot settings or activation is in progress. Use /bot-config to reopen or /bot-stop to pause.", "warning");
        return;
      }
      const previous = b.command;
      // A pause already in progress must finish before reopening settings.
      if (previous.operation !== "stop") previous.abort();
      if (op === "stop") { stopPoll(b); stopTelegram(b); }
      ctx.ui.notify(previous.operation === "stop" ? "Waiting for bot to pause…" : "Cancelling previous bot command…", "info");
      await previous.settled;
      if (!coordinator.bound(b) || (b.blocked && !canReset())) return;
      replaced = true;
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
      if (canReset() || ((op === "config" || op === "activate") && !b.writer)) {
        try {
          if (canReset()) {
            if (!ctx.hasUI) { ctx.ui.notify("Starting fresh requires interactive Pi.", "warning"); return; }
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
          } else {
            if (!await coordinator.claimWriter(b)) return;
            if (await b.inbox.peekState()) {
              await coordinator.serialized(() => coordinator.restore(b));
              if (live()) ctx.ui.notify("Session state changed. Reopen the command to continue.", "warning");
              return;
            }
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
      if (op === "inbox") { await inspectInbox(b, ctx, signal); return; }
      if (op === "activate") {
        if (arg || b.state?.github || !b.state?.telegram) {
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
            if (arg || !b.state?.telegram || !live()) throw error;
            ctx.ui.notify(diagnostic(error), "warning");
          }
        }
        if (!arg && b.state?.telegram && live()) {
          command.provider = "telegram";
          try { await activateTelegram(b, signal); }
          catch (error) { if (live()) telegramError(b, error); }
        }
        return;
      }
      if (!ctx.hasUI) { ctx.ui.notify("Configuration requires interactive Pi.", "warning"); return; }
      const profile = coordinator.agentDir();
      let selectedProvider: string | undefined;
      for (;;) {
        guard();
        const github = githubState(b);
        const telegram = b.state?.telegram;
        let telegramLabel = "Not configured";
        if (telegram) {
          try {
            const accounts = coordinator.registry();
            const account = accounts.list().find(a => a.botId === telegram.config.botId);
            const name = account ? "@" + account.username : "Bot " + telegram.config.botId;
            telegramLabel = name + " · " + (coordinator.ownsTelegram(b, accounts, telegram.config.botId) ?
              settingsStatus(b, "telegram") : "Moved");
          } catch { telegramLabel = "Attention required"; }
        }
        const provider = await selectAction(ctx, signal, "Pi Bots settings", [
          { id: "github", label: "GitHub", value: (github ? github.github.config.handle + " · " + settingsStatus(b, "github") : "Not configured") + " ›" },
          { id: "telegram", label: "Telegram", value: telegramLabel + " ›" },
        ], selectedProvider ?? (github ? "github" : telegram ? "telegram" : undefined));
        guard();
        selectedProvider = provider;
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
            label: () => githubState(b)?.github.active ? "Pause communication" : githubState(b) ? "Resume communication" : "Start communication",
            status: () => !githubState(b) ? "Not configured" : settingsStatus(b, "github"),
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
    ["bot-inbox", "inbox", "Inspect and manage the inbox"],
    ["bot-status", "status", "Show bot status and diagnostics"],
    ["bot-stop", "stop", "Pause all configured bots"],
  ];
  for (const [name, op, description] of commands) {
    pi.registerCommand(name, { description, handler: (args, ctx) => execute(op, args, ctx) });
  }
}
