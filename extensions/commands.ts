import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GitHubSnapshot } from "./github/accounts.ts";
import { GithubError } from "./github/github.ts";
import { DEFAULT_WRITES_ENABLED, SOURCE_KINDS, isGitHubContext, reactionEmoji, validateHandle, type GlobalSettings } from "./github/model.ts";
import { envelope, readGlobalSettings, saveGlobalSettings, SessionWriterBusy } from "./core/inbox.ts";
import { discordControls } from "./discord/setup.ts";
import { discordSettings, type DiscordLifecycleFactory } from "./discord/settings.ts";
import { discordFiles, discordReference } from "./discord/model.ts";
import { slackFiles } from "./slack/model.ts";
import { slackSettings } from "./slack/settings.ts";
import { isSlackRecord, isDiscordRecord, isTelegramRecord, samePersistedValue, type GitHubState, type ProviderId, type ProviderRecord, ConfigError } from "./core/model.ts";
import { telegramFiles, telegramReference } from "./telegram/model.ts";
import { TelegramOwnershipError } from "./telegram/accounts.ts";
import { editSettings, selectSettingsAction, type SettingsDraft } from "./settings.ts";
import type { BotOperation, SessionRuntime, SessionCoordinator } from "./core/session.ts";
import { githubState, removeGitHub, githubConfiguration } from "./github/runtime.ts";
import { inspectTelegramStatus, telegramError, startTelegram } from "./telegram/runtime.ts";
import { patchRecord } from "./core/delivery.ts";
import { botVersion } from "./version.ts";
import { slackBotLabel, slackMessageSummary, slackReplyDestination, discordBotLabel, discordMessageSummary, oneLine, operationalStatus, statusDetails, statusSummary, telegramMessageSummary, telegramBotLabel } from "./presentation.ts";
import { telegramSettings } from "./telegram/settings.ts";

function settingsDraft(state?: GitHubState, defaults: GlobalSettings = {}): SettingsDraft & { defaultSenderPending: boolean } {
  const config = state?.github.config;
  return {
    botDirty: false, globalDirty: false, defaults: { ...defaults }, accountEdited: false, defaultSenderPending: !state,
    account: state ? state.github.accountLogin ? { kind: "named", login: state.github.accountLogin } : { kind: "cli" } : { kind: "global" },
    botId: state?.github.botId,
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
    if (choice === "Details") {
      const telegram = await inspectTelegramStatus(b, signal);
      if (live()) ctx.ui.notify(statusDetails(b, telegram), "info");
      continue;
    }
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
  async function execute(op: BotOperation, args: string, ctx: ExtensionContext, initialProvider?: ProviderId): Promise<void> {
    const b = coordinator.current;
    if (!b || !coordinator.bound(b) || b.id !== ctx.sessionManager.getSessionId()) return;
    const arg = args.trim();
    if (op === "status") {
      if (arg) { ctx.ui.notify("Usage: /bot-status", "warning"); return; }
      coordinator.status(b);
      const { inbox, unreviewed } = operationalStatus(b);
      if (!ctx.hasUI || b.command || !(inbox.pending || inbox.dispatching || inbox.uncertain || unreviewed)) {
        const telegram = await inspectTelegramStatus(b, b.life.signal);
        if (coordinator.bound(b)) ctx.ui.notify(statusDetails(b, telegram), "info");
        return;
      }
    }
    if (arg) { ctx.ui.notify("This command takes no arguments.", "warning"); return; }
    const canReset = () => op === "menu" && b.unsupportedInbox;
    const blocked = () => b.blocked && op !== "status" && !canReset() && !(op === "menu" && b.writerBusy);
    if (blocked() && !(op === "stop" && b.command)) { ctx.ui.notify(b.problem ?? "Inbox storage is blocked.", "error"); return; }
    let replaced = false;
    while (b.command) {
      if (op !== "menu" && op !== "stop") {
        ctx.ui.notify("Another bot command is in progress. Use /bot to reopen or /bot-stop to pause.", "warning");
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
    if (b.startupTopic && (op === "stop" || (op === "menu" && (!initialProvider || initialProvider === "telegram")))) {
      b.startupTopic.controller.abort();
      await b.startupTopic.done;
    }
    const { signal } = command;
    const live = () => coordinator.bound(b) && b.command === command && !signal.aborted;
    const guard = () => {
      signal.throwIfAborted();
      if (!live() || b.blocked) throw new ConfigError("The bot session changed; reopen /bot.");
    };
    const diagnostic = (error: unknown) => error instanceof ConfigError || error instanceof TelegramOwnershipError ? error.message : error instanceof GithubError ?
      "GitHub validation failed. Check gh authentication and repository access." : "Bot command failed. Check Pi Bots storage and retry.";
    const { pinIdentity, apply } = githubConfiguration(b, ctx, command, live, guard);
    try {
      if (op === "status") { await inspectInbox(b, ctx, signal); return; }
      if (op === "menu" && !ctx.hasUI) { ctx.ui.notify("Configuration requires interactive Pi.", "warning"); return; }
      if (op === "menu") {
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
            b.problem = error.message + " Use /bot to inspect ownership.";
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
      if (replaced && op === "menu" && b.state?.telegram?.active) startTelegram(b);
      const profile = coordinator.agentDir();
      const pickProvider = (selectedProvider?: string) => {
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
            const name = telegramBotLabel(account ?? { botId: telegram.config.botId }) + (telegram.config.privateTopicId ? " · Private topic" : "");
            telegramLabel = !coordinator.ownsTelegram(b, accounts, telegram.config.botId) ? name + (telegram.config.privateTopicId ? " · Not connected" : " · Moved") :
              !telegram.activatedAt ? name + " · Finish setup" : name + " · " +
              (!telegram.active ? "Paused" : b.telegram.problem ? "Needs attention" : coordinator.telegramLive(b) ? "Ready here" : "Not verified");
          } catch { telegramLabel = "Attention required"; }
        }
        return selectAction(ctx, signal, "Pi Bots settings · " + botVersion, [
          { id: "github", label: "GitHub", value: (github ? bindingLabel(github.github.config.handle, github.github.active) : "Not connected") + " ›" },
          { id: "telegram", label: "Telegram", value: telegramLabel + " ›" },
          ...(discord ? [{ id: "discord", label: "Discord", value: (dc ? bindingLabel(discordBotLabel(b, dc.config.botId), dc.active) : "Not connected") + " ›" }] : []),
          { id: "slack", label: "Slack", value: (slack ? bindingLabel(slackBotLabel(b, slack.config), slack.active) : "Not connected") + " ›" },
        ], selectedProvider ?? (github ? "github" : telegram ? "telegram" : b.state?.discord ? "discord" : b.state?.slack ? "slack" : undefined));
      };
      let selectedProvider: string | undefined;
      for (;;) {
        guard();
        const provider = initialProvider ?? await pickProvider(selectedProvider);
        initialProvider = undefined;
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
        const registry = coordinator.githubAccounts();
        const registryLock = registry.registryLock();
        if (registryLock) {
          const observed = registry.staleLocks()[0];
          if (!observed || !samePersistedValue(observed, registryLock) || !registry.canRecoverRegistryLock(observed)) {
            ctx.ui.notify("GitHub registry is locked by a live or unverifiable process. GitHub is held; inspect /bot-status.", "warning");
            return;
          }
          const action = await selectAction(ctx, signal, "GitHub registry is locked", [
            { id: "release-registry", label: "Release registry lock", value: "PID " + observed.pid },
          ]);
          if (action !== "release-registry") return;
          guard();
          if (!await ctx.ui.confirm("Release GitHub registry lock (PID " + observed.pid + ")?",
            "Confirm that you verified the old operation has stopped, all writers in this Pi profile are quiesced, and no competing recovery is running. PID, lock age, timeout, or holding this session's writer is not proof. Only this registry lock will be released.", { signal })) return;
          guard();
          registry.recoverLock(observed);
          ctx.ui.notify("GitHub registry lock released. Reopen the session to retry ordinary recovery. No bot was started.", "info");
          return;
        }
        const setup = await coordinator.resolveGitHubSetup(b);
        if (setup === "held") throw new ConfigError("GitHub setup ownership is unclear. Inspect /bot-status and reopen; no assignment was changed.");

        const projected = setup === "finish" ? b.state?.githubSetup : b.state?.github;
        let operation: GitHubSnapshot | undefined;
        if (projected?.botId) {
          try { operation = coordinator.githubSnapshot(b, projected); } catch { /* Normal settings diagnose a stale projection. */ }
        }
        if (operation?.lock && projected?.assignmentId && !b.github.operation && !b.github.initialVerificationPending) {
          const lock = operation.lock;
          if (!registry.operationStopped(lock)) {
            throw new ConfigError("GitHub operation lock is live or cannot be verified stopped. Reopen after it stops.");
          }
          if (await selectAction(ctx, signal, "GitHub operation needs recovery", [
            { id: "release-operation", label: "Release stopped GitHub operation", value: "PID " + lock.pid },
          ]) !== "release-operation") return;
          guard();
          if (!await ctx.ui.confirm("Release stopped GitHub operation (PID " + lock.pid + ")?",
            "Confirm you independently verified the old operation stopped. Only this bot's operation lock will be released.", { signal })) return;
          guard();
          const owner = { sessionId: b.id, sessionFile: b.file, assignmentId: projected.assignmentId };
          registry.recoverOperation(operation, owner, () => {
            guard();
            if (!b.writer?.fence() || (setup === "finish" ? b.state?.githubSetup : b.state?.github) !== projected || b.github.operation ||
              b.github.initialVerificationPending) throw new ConfigError("GitHub operation or session changed.");
          });
          ctx.ui.notify("GitHub operation lock released. Reopen this session to retry.", "info");
          return;
        }
        if (setup === "finish") {
          const action = await selectAction(ctx, signal, "Interrupted GitHub setup", [
            { id: "finish-setup", label: "Finish setup", value: b.state?.githubSetup?.config.handle },
          ]);
          if (action === "finish-setup") await coordinator.finishGitHubSetup(b, signal);
          return;
        }
        let savedDefaults = await readGlobalSettings(profile);
        guard();
        const current = githubState(b);
        const saved = registry.list();
        const draft = settingsDraft(current, savedDefaults);
        draft.displayName = saved.find(snapshot => snapshot.registration.botId === draft.botId)?.registration.displayName;
        const choose = (title: string, choices: GitHubSnapshot[], extra: { id: string; label: string; value?: string }[] = []) =>
          selectAction(ctx, signal, title, [...choices.map(({ registration, reservation }) => {
            const id = registration.botId;
            let prefix = 8;
            while (choices.some(other => other.registration.botId !== id &&
              other.registration.botId.startsWith(id.slice(0, prefix)))) prefix++;
            const assignment = reservation?.sessionId === b.id ? "This session" : reservation ? "Other session" : "Unassigned";
            return { id, label: id.slice(0, prefix) + " · " + registration.displayName + " · " + registration.policy.handle,
              value: assignment + " · " + registration.account.login,
              description: registration.policy.repositories.map(repo => repo.nameWithOwner).join(", ") };
          }), ...extra]);
        const registeredDraft = ({ registration }: GitHubSnapshot): SettingsDraft => {
          const { policy } = registration;
          return {
            ...settingsDraft(undefined, savedDefaults), botId: registration.botId, displayName: registration.displayName,
            defaultSenderPending: false, account: registration.accountLogin ? { kind: "named", login: registration.accountLogin } : { kind: "cli" },
            handle: policy.handle, repositories: policy.repositories, authors: policy.authors, sources: policy.sources,
            threads: policy.threads, pollIntervalSeconds: String(policy.pollIntervalSeconds), writesEnabled: policy.writesEnabled,
            contextEnabled: policy.contextEnabled, receiptLabelSuffix: policy.receiptLabelSuffix,
          };
        };
        const connect = async (choice: GitHubSnapshot) => {
          guard();
          const { registration, reservation } = choice;
          if (reservation) throw new ConfigError("Bot is assigned. Disconnect it from the source session before connecting here.");
          const impact = current ? "Replace " + current.github.config.handle + " in this session. Its registration and history are retained." :
            "Connect this registration to the current session.";
          if (!await ctx.ui.confirm("Connect " + registration.displayName + " (" + registration.policy.handle + ")?", impact, { signal })) return false;
          guard();
          if (!samePersistedValue(registry.bindingSnapshot(registration.botId), choice)) throw new ConfigError("GitHub selection changed. Reopen /bot.");
          await apply(registeredDraft(choice), true);
          return true;
        };
        if (current?.github.botId) {
          const snapshot = saved.find(s => s.registration.botId === current.github.botId);
          if (!snapshot) throw new ConfigError("This GitHub registration is missing. The assignment is held; inspect /bot-status.");
          const owner = snapshot.reservation;
          const owned = owner?.sessionId === b.id && owner.assignmentId === current.github.assignmentId &&
            (owner.sessionFile === undefined || owner.sessionFile === b.file);
          if (!owned || current.github.policyRevision !== snapshot.registration.revision) {
            const action = owned ? "reapply-policy" : "clear-projection";
            const label = owned ? "Reapply saved policy" : "Clear disconnected projection";
            if (await selectAction(ctx, signal, "GitHub assignment needs attention", [{ id: action, label }]) !== action) return;
            guard();
            if (!await ctx.ui.confirm(label + "?", "Registration " + snapshot.registration.displayName +
              " · " + snapshot.registration.botId + ". Accepted history is retained.", { signal })) return;
            guard();
            if (owned) {
              await apply(registeredDraft(snapshot), false, snapshot);
            } else {
              await coordinator.serialized(async () => {
                const fence = () => {
                  guard();
                  if (b.state?.github?.assignmentId !== current.github.assignmentId || b.state?.github?.botId !== current.github.botId ||
                    b.state?.github?.moveId || registry.registryLock() ||
                    !samePersistedValue(registry.bindingSnapshot(snapshot.registration.botId), snapshot)) {
                    throw new ConfigError("GitHub assignment changed before its projection could be cleared.");
                  }
                };
                fence();
                if (b.state && await coordinator.commit(b, { ...b.state, github: undefined }, fence)) {
                  coordinator.clearProviderDiagnostics(b, "github");
                  coordinator.status(b);
                }
              });
            }
            return;
          }
        }
        if (!current && saved.length) {
          const picked = await choose("Saved GitHub bots", saved, [{ id: "create", label: "Create bot" }, { id: "remove-saved", label: "Remove unassigned bot" }]);
          if (!picked) return;
          if (picked === "remove-saved") {
            const removable = saved.filter(snapshot => !snapshot.reservation && !snapshot.lock);
            const id = await choose("Remove an unassigned GitHub bot", removable);
            const selected = removable.find(snapshot => snapshot.registration.botId === id);
            if (selected && await ctx.ui.confirm("Remove " + selected.registration.displayName + "?",
              "Remove this exact registration (" + selected.registration.botId.slice(0, 8) + "), not history or CLI credentials.", { signal })) {
              guard();
              await registry.removeRegistration(selected, signal);
            }
            return;
          }
          if (picked !== "create") {
            const selected = saved.find(snapshot => snapshot.registration.botId === picked);
            if (selected) await connect(selected);
            return;
          }
        }
        let saving = false;
        await openSettings(ctx, draft, {
          signal, namedBot: true,
          switchBot: current ? async () => {
            const others = registry.list().filter(snapshot => snapshot.registration.botId !== current.github.botId);
            const picked = await choose("Switch GitHub bot", others);
            const selected = others.find(snapshot => snapshot.registration.botId === picked);
            return selected ? await connect(selected) : false;
          } : undefined,
          removeSaved: current?.github.botId ? async () => {
            const observed = coordinator.githubSnapshot(b);
            if (!await ctx.ui.confirm("Disconnect and remove " + observed.registration.displayName + "?",
              "Release this session's assignment and remove registration " + observed.registration.botId.slice(0, 8) +
              ". CLI credentials and history are kept.", { signal })) return false;
            guard();
            if (!samePersistedValue(coordinator.githubSnapshot(b), observed) || !await removeGitHub(b, signal)) {
              throw new ConfigError("Bot changed or could not disconnect. Nothing was removed.");
            }
            const unassigned = registry.bindingSnapshot(observed.registration.botId);
            if (!samePersistedValue(unassigned.registration, observed.registration)) throw new ConfigError("Saved registration changed. Review before removing.");
            await registry.removeRegistration(unassigned, signal);
            return true;
          } : undefined,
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

  function register(name: string, op: BotOperation, description: string, provider?: ProviderId) {
    pi.registerCommand(name, { description, handler: (args, ctx) => execute(op, args, ctx, provider) });
  }
  register("bot", "menu", "Manage bots");
  register("bot-status", "status", "Show bot status, inspect messages and review uncertain sends");
  register("bot-stop", "stop", "Pause configured bots here; shared Telegram work may still stage via another receiver");
  register("bot-github", "menu", "Set up or manage GitHub bots", "github");
  register("bot-telegram", "menu", "Manage Telegram bots, public profiles and session connections", "telegram");
  if (discord) register("bot-discord", "menu", "Set up or manage Discord bots", "discord");
  register("bot-slack", "menu", "Set up or manage Slack bots", "slack");
}
