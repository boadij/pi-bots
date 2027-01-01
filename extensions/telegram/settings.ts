import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { RegistryBusy } from "../core/bot-ownership.ts";
import { Inbox, sessionTranscript } from "../core/inbox.ts";
import { hasTelegram, type BoundTelegramState, ConfigError } from "../core/model.ts";
import {
  conversationSince, disconnectTelegramChat, eligibleActivityChat, telegramPeerSince, updateConversationSenders,
  updateConversationReception, projectTelegramConfig, type TelegramBotPolicy, type TelegramConfig, type TelegramReceptionSelection, pruneTelegramMetadata,
} from "./model.ts";
import {
  TelegramAccounts, TelegramAlreadyRegistered, TelegramLockCleanupError, TelegramOwnershipError, matchesTelegramOwner,
  type TelegramMode, type TelegramAccount, type RegisteredTelegramAccount, type TelegramOwner,
} from "./accounts.ts";
import { TelegramError } from "./telegram.ts";
import { modeWrites } from "./mode.ts";
import { executeTelegramMode, previewTelegramMode } from "./mode-runtime.ts";
import { TelegramMailbox } from "./mailbox.ts";
import { runSharedReceiver, waitingTelegramTopics } from "./receiver.ts";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { topicLink } from "./topic-output.ts";
import { effectiveTopic, mailboxScope, topicScope, type TopicLink, type TopicSnapshot } from "./topics.ts";
import { promptSecret, promptText, waitForTelegram, selectSettingsAction, type SettingsRow } from "../settings.ts";
import type { SessionRuntime } from "../core/session.ts";
import {
  telegramOwner, telegramLive, startTelegram, editTelegramPolicy, telegramReady, assignedTelegram,
  linkTelegram, telegramDisclosure, telegramReceptionDisclosure, pairTelegram, registerManaged, unbindTelegram, reconcileRemovedTelegram, removeTelegram, revokeTelegramAccess,
  activateTelegram, inspectTelegramStatus, telegramProfileActions, connectTelegramTopic, replaceTelegramTopic, telegramTopicTitle, setupTelegramTopic,
  refreshTopicPolicy, deleteTelegramTopic, editTelegramTopic, disconnectTelegramTopic, disconnectLocalTelegramTopic, renameTelegramTopic, reclaimTelegramTopicTitle, suggestedTitle, disconnectTelegramSession,
} from "./runtime.ts";
import {
  oneLine, peerLabel, receptionLabel, followedSendersLabel, telegramScopeLabel, telegramChatLabel,
  telegramSenderLabel, outgoingPermissionLabel, typingScopeLabel, topicTypingLabel, fileSendingLabel, peerMessagesLabel, telegramBotLabel, telegramReceptionLabel,
} from "../presentation.ts";

const sharedDisclosure = "One private user. No groups. A topic per session/fork. Messages can queue locally. 15% Stars purchase fee.";

export async function telegramSettings(selectAction: typeof selectSettingsAction, b: SessionRuntime, signal: AbortSignal): Promise<void> {
  const ctx = b.ctx;
  const accounts = b.coordinator.registry();
  const guard = () => {
    signal.throwIfAborted();
    if (!b.coordinator.bound(b) || b.blocked) throw new ConfigError("Session changed.");
  };
  const choose = async (label: string, rows: readonly SettingsRow[], selected?: string) => {
    guard();
    const value = await selectAction(ctx, signal, label, rows, selected);
    guard();
    return rows.some(row => row.id === value) ? value : undefined;
  };
  const confirm = async (title: string, message: string) => {
    const accepted = await ctx.ui.confirm(title, message, { signal });
    guard();
    return accepted;
  };
  const report = (error: unknown) => {
    if (!signal.aborted || error instanceof TelegramLockCleanupError) ctx.ui.notify(
      error instanceof RegistryBusy || error instanceof ConfigError || error instanceof TelegramError || error instanceof TelegramOwnershipError || error instanceof TelegramLockCleanupError ? error.message :
        "Telegram operation failed. Check the token, authorization and local ownership, then retry.", "warning");
  };
  const receptionRow = async (claimed: boolean, local: boolean, shared: boolean): Promise<SettingsRow> => {
    const evidence = local ? await inspectTelegramStatus(b, signal) : undefined;
    const reception = evidence ?? { recent: false, claimed };
    return { id: "reception-status", label: "Reception", value: reception.recent ? "Recent poll" : reception.claimed ? "Claimed" : "Not verified",
      description: telegramReceptionLabel(reception, shared) +
        "\nLast local poll: " + (evidence?.contact ?? "not observed") +
        (shared && local ? "\nWaiting stages: " + (evidence?.waiting ?? "unavailable") + " (not Pi deliveries)" : "") };
  };
  const profileRows = (rows: SettingsRow[], account: TelegramAccount, locks: ReturnType<TelegramAccounts["staleLocks"]>) => {
    const profile = !account.needsAttention && ctx.hasUI ? telegramProfileActions(b, account.botId) : undefined;
    const { botId, username, name, mode } = profile?.identity ?? account;
    const avatarLock = locks.find(lock => lock.name === "avatar-" + botId);
    rows.push({ id: "profile", label: "Profile", value: "@" + username,
      description: (name ? oneLine(name) + " · " : "") + "Bot " + botId + " · " + (mode === "shared" ? "Shared" : "Dedicated") });
    if (profile) rows.push({ id: "refresh-profile", label: "Refresh profile", description: "Verify the current name and handle with Telegram." });
    if (avatarLock) rows.push({ id: "recover-avatar", label: "Recover avatar lock",
      description: "Check the public picture and verify the update stopped." });
    else if (profile) rows.push(
      { id: "avatar", label: "Set Pi Bots avatar", description: "Bot-wide. Use the bot’s handle and this device’s coarse environment." },
      { id: "shuffle-avatar", label: "Shuffle avatar", description: "Bot-wide. Use a random design and this device’s coarse environment." });
    return async (action: string) => {
      if (profile && action === "refresh-profile") {
        await profile.refresh(signal);
        guard();
        ctx.ui.notify("Telegram profile verified.", "info");
      }
      if (action === "recover-avatar" && avatarLock && await confirm("Release avatar lock for @" + username + "?",
        "Only after you’ve independently verified the update stopped (PID " + avatarLock.pid +
        " alone is not proof) and inspected the public profile. Telegram may still apply an earlier upload.")) accounts.recoverLock(avatarLock);
      if (profile && !avatarLock && (action === "avatar" || action === "shuffle-avatar")) {
        const shuffle = action === "shuffle-avatar";
        if (!await confirm((shuffle ? "Shuffle" : "Set") + " avatar for @" + username + "?",
          "Replace the public picture for the whole bot with " + (shuffle ? "a random" : "a handle-based") +
          " design that reflects this device’s coarse environment? Topic icons stay unchanged.")) return;
        await profile.avatar(signal, shuffle);
        guard();
        ctx.ui.notify("Telegram profile picture set.", "info");
      }
    };
  };
  const importAccount = async (role: TelegramAccount["role"], replacement?: TelegramAccount, title = "Telegram bot token", mode?: TelegramMode) => {
    const token = await promptSecret(ctx, signal, replacement ? "New token for " + telegramBotLabel(replacement, true) : title);
    if (!token) return;
    guard();
    const account = await accounts.importToken(token, { signal, replaceBotId: replacement?.botId, role, mode });
    ctx.ui.notify("Verified " + telegramBotLabel(account) + ".", "info");
    return account;
  };
  const listLabel = (account: TelegramAccount, peers: readonly TelegramAccount[]) =>
    telegramBotLabel(account, peers.some(peer => peer.botId !== account.botId && telegramBotLabel(peer) === telegramBotLabel(account)));
  const currentBinding = (botId: string, reservation = accounts.reservation(botId)) =>
    hasTelegram(b.state) && b.state.telegram.config.botId === botId && matchesTelegramOwner(reservation, telegramOwner(b)) ? b.state : undefined;
  const sameSession = (assignment: Pick<TelegramOwner, "sessionId" | "sessionFile"> | undefined) => !!assignment && assignment.sessionId === b.id &&
    (!assignment.sessionFile || assignment.sessionFile === b.file);
  const accountCondition = async (botId: string, account: TelegramAccount | undefined, reservation: TelegramOwner | undefined,
    state: BoundTelegramState | undefined, held: boolean) =>
    !account ? "Token missing" : account.needsAttention ? "Token needs verification" :
      state ? held ? "Connection interrupted" : undefined : sameSession(reservation) ? "Setup incomplete" :
        Inbox.botAvailability(b.coordinator.agentDir(), "telegram", botId, reservation, () => accounts.reservation(botId, { readOnly: true }), held);
  const groupUrl = (account: TelegramAccount) => telegramLive(b, b.telegram.run) &&
    b.telegram.run?.operation?.identity.canJoinGroups && telegramReady(currentBinding(account.botId)) ?
    "https://t.me/" + account.username + "?startgroup" : undefined;
  const groupLink = (account: TelegramAccount): SettingsRow[] => {
    const state = currentBinding(account.botId);
    if (!state?.telegram.active || !telegramReady(state) || b.telegram.run?.operation?.identity.canJoinGroups === false) return [];
    return [{ id: "group-link", label: "Add bot to group",
      description: "Show the link for adding this bot in Telegram. " + (groupUrl(account) ?? "Available when the bot is listening.") }];
  };
  const showGroupLink = (account: TelegramAccount) => {
    const url = groupUrl(account);
    ctx.ui.notify(url ?? "The bot must be listening and able to join groups.", url ? "info" : "warning");
  };
  const recoverLock = async (lock: ReturnType<TelegramAccounts["staleLocks"]>[number]) => {
    if (lock.name === "runtime-" + (hasTelegram(b.state) ? b.state.telegram.config.botId : "") && b.telegram.run) {
      throw new ConfigError("Pause this listener before recovering its lock.");
    }
    if (await confirm("Release " + (lock.name === "registry.lock" ? "registry" : lock.name === "management.lock" ? "bot creation" : "bot") + " lock?",
      "Only continue after confirming the owning operation has stopped (PID " + lock.pid +
      "). For the registry lock, stop all profile writers first. PID or age alone is not proof.")) accounts.recoverLock(lock);
  };
  type Snapshot = ReturnType<TelegramAccounts["bindingSnapshot"]>;
  const allowUploads = (name: string, moving = false) => confirm("Enable sending local files for " + name + "?",
    (moving ? "Decline to continue without file sending. " : "") +
    "This permission follows the bot to other sessions in this trusted Pi profile. " +
    "Allow bot_send to read local files with process permissions and send raw bytes to Telegram, including files outside the workspace. " +
    "Pi profile and session data are excluded except for verified attachments received in the sending session.\n" +
    "Restrictions on Pi’s read tool do not apply. Enable only if host policy explicitly permits these reads and uploads.");
  const files = (config: TelegramConfig, policy: TelegramBotPolicy) => fileSendingLabel(config) +
    (policy.uploadGrant?.scope !== "assignment" ? "" : config.uploadsEnabled ? " · This assignment only" : " · Reauthorization required");
  const permissions = (config: TelegramConfig, policy: TelegramBotPolicy) =>
    "Messages & feedback: " + outgoingPermissionLabel(config.writesEnabled) +
    "\nFiles: " + files(config, policy) + "\nTyping: " + typingScopeLabel(config);
  const scope = (snapshot: Snapshot, assignmentId = "") => {
    // No existing assignment grant can authorize a new connection.
    const config = projectTelegramConfig(snapshot.configuration, assignmentId);
    return "Authorized chats: " + (telegramScopeLabel(config, true) || "None") +
      "\nAuthorized senders: " + (telegramScopeLabel(config, false) || "None") +
      (config.operatorId ? "\nOperator: " + telegramSenderLabel(config, config.operatorId) : "") +
      Object.keys(config.chats).filter(id => id.startsWith("-")).map(id => "\n" + telegramChatLabel(config, id) +
        " · Following: " + followedSendersLabel(config, id) + " · Other bots: " + peerMessagesLabel(config, id)).join("") +
      "\nOutgoing messages & feedback: " + outgoingPermissionLabel(config.writesEnabled) +
      "\nTyping: " + typingScopeLabel(config) + (config.activityChatId ? " (including non-Telegram work)" : "") +
      "\nSend local files: " + files(config, snapshot.configuration.policy) + (snapshot.configuration.policy.uploadGrant?.scope === "profile" ? " · This trusted Pi profile" : "");
  };
  const useBot = async (account: RegisteredTelegramAccount, displayed?: Snapshot) => {
    const snapshot = displayed ?? await accounts.previewBinding(account.botId, signal);
    guard();
    const observed = snapshot.reservation;
    const current = currentBinding(account.botId, observed);
    const setup = account.managedSetup;
    if (!observed && snapshot.lock) throw new ConfigError("This bot is in use. Reopen settings when the operation has stopped.");
    if (setup && observed) throw new ConfigError("This registered bot already has an assignment. Select it from Telegram settings to manage or move it.");
    if (current) {
      if (!telegramReady(current)) await pairTelegram(b, account, "private", signal);
      return telegramReady(currentBinding(account.botId));
    }
    const prior = structuredClone(b.state?.telegram);
    const file = b.file;
    const replaceTopic = prior?.config.privateTopicId ? b.coordinator.topicScope(b) : undefined;
    const old = prior && !replaceTopic && accounts.reservation(prior.config.botId);
    let replace;
    if (prior && old && matchesTelegramOwner(old, telegramOwner(b))) {
      const registered = accounts.bindingSnapshot(prior.config.botId);
      if (registered.configuration.revision !== prior.policyRevision) throw new ConfigError("Telegram settings changed. Reopen this session.");
      replace = { botId: prior.config.botId, owner: old, generation: registered.generation, revision: prior.policyRevision };
    }
    const name = telegramBotLabel(account, true);
    const policy = snapshot.configuration.policy;
    const ready = Object.keys(policy.chats).length && Object.keys(policy.senders).length;
    const previousName = prior && telegramBotLabel({ ...prior.config.metadata?.self, botId: prior.config.botId }, true);
    const transition = [
      observed && !sameSession(observed) ? "Previous session loses the bot, keeps history." : "",
      replace ? "Disconnect " + (previousName ?? "bot " + replace.botId) + " here; keep its settings and history." : "",
      replaceTopic ? "Disconnect the current private topic here; keep its link and history. Waiting work won’t transfer." : "",
      observed || replace || replaceTopic ? "Submitted requests may finish." : "",
      (replace || replaceTopic) && !ready && !setup ? "Cancelling pairing leaves the new bot assigned, not listening." : "",
    ].filter(Boolean);
    const effects = [
      snapshot.accessRevision && b.coordinator.telegramHistoryNeedsConsent(b, snapshot.accessRevision)
        ? "Prior Pi history stays local, but Pi can use it in replies to this bot’s authorized Telegram users. Connect only if they may receive replies informed by this history."
        : "",
      !setup && policy.writesEnabled && policy.activityChatId ? "Typing includes work started elsewhere." : "",
      policy.writesEnabled && policy.uploadGrant?.scope === "profile" ? "Local files stay allowed." : "",
    ].filter(Boolean);
    if (setup) {
      if (!await confirm("Connect " + name + " to this session?", [
        "Your Telegram user: " + setup.creatorId + "\n" + telegramDisclosure,
        "Telegram bot ID: " + account.botId, ...transition,
        "Start listening with a fresh reception cutoff.",
        ...(Object.keys(policy.chats).length || Object.keys(policy.senders).length ? [scope(snapshot)] : effects),
      ].join("\n"))) return;
    } else if (!await confirm(sameSession(observed) ? "Finish setup for " + name + "?" :
      (observed ? "Move " : "Connect ") + name + " here?",
      [...transition, ready ? "Reuse saved access; listen from now." : "Pair a private chat before listening.",
        permissions(projectTelegramConfig(snapshot.configuration, ""), policy),
        ...effects, ...(ready ? ["Ensure required consent."] : [])].join("\n"))) return;
    const upgrade = policy.uploadGrant?.scope === "assignment" && await allowUploads(name, true);
    guard();
    if (await linkTelegram(b, account, signal, { prior, file, replace, replaceTopic }, snapshot, setup, upgrade)) {
      const assigned = currentBinding(account.botId);
      if (assigned && !telegramReady(assigned)) await pairTelegram(b, account, "private", signal);
      return telegramReady(currentBinding(account.botId));
    }
    return false;
  };
  const managerStatus = (manager: TelegramAccount) => manager.needsAttention ? "Token needs verification" :
    manager.managerCreatorId ? "Verified" : "Not verified";
  const addCreationAccount = () => importAccount("manager", undefined,
    "Create a separate bot with https://t.me/BotFather using /newbot. It can obtain tokens for bots you create through it; it does not relay messages.\nPaste the creation account token:");
  const creationAccounts = async () => {
    let selected: string | undefined;
    for (;;) {
      const managers = accounts.list().filter(account => account.role === "manager");
      const id = await choose("Telegram › Bot creation accounts", [
        ...managers.map(account => ({
          id: account.botId, label: listLabel(account, managers), value: managerStatus(account) + " ›", description: "@" + account.username,
        })),
        { id: "add", label: "Set up bot creation account", description: "Register a separate bot to create new bots directly in Telegram." },
      ], selected);
      if (!id) return;
      selected = id;
      if (id === "add") {
        const added = await addCreationAccount();
        if (added && !added.managerCreatorId) await pairTelegram(b, added, "private", signal);
        continue;
      }
      const manager = managers.find(account => account.botId === id);
      if (!manager) return;
      const action = await choose("Creation account " + telegramBotLabel(manager, true), [
        { id: "replace", label: "Replace bot token" },
        ...(!manager.managerCreatorId && !manager.needsAttention ? [{ id: "pair", label: "Verify account ownership" }] : []),
        { id: "remove", label: "Remove creation account" },
      ]);
      if (action === "replace") await importAccount("manager", manager);
      if (action === "pair") await pairTelegram(b, manager, "private", signal);
      if (action === "remove" && await confirm("Remove " + telegramBotLabel(manager, true) + " creation account?", "Remove its local token only; existing bots stay registered.")) accounts.remove(manager.botId);
    }
  };
  const createBot = async (mode: TelegramMode): Promise<RegisteredTelegramAccount | undefined> => {
    const manual = { id: "manual", label: "Create with BotFather", description: "Create a bot and paste its token." };
    const botFather = () => importAccount("agent", undefined, "Open https://t.me/BotFather and use /newbot.\nPaste the new bot token:", mode);
    let retry = false;
    for (;;) {
      const managers = accounts.list().filter(account => account.role === "manager");
      const verified = managers.filter(account => account.managerCreatorId && !account.needsAttention);
      if (retry || !verified.length) {
        const method = await choose(retry ? "Telegram › Bot creation failed" : "Telegram › Create bot", [
          { id: "managed", label: retry ? "Retry in Telegram" : "Create directly in Telegram",
            description: managers.length ? "Verify or repair a bot creation account." : "Set up a reusable bot creation account." },
          manual,
        ]);
        if (method === "manual") return botFather();
        if (method !== "managed") return;
      }
      let manager: TelegramAccount | undefined = verified[0] ?? managers[0];
      if (managers.length > 1) {
        const id = await choose("Select bot creation account", managers.map(account => ({ id: account.botId, label: listLabel(account, managers),
          value: managerStatus(account), description: "@" + account.username })), manager.botId);
        manager = managers.find(account => account.botId === id);
        if (!manager) return;
      }
      try {
        if (!manager) manager = await addCreationAccount();
        else if (manager.needsAttention) manager = await importAccount("manager", manager);
        if (!manager) return;
        if (!manager.managerCreatorId) {
          const managerId = manager.botId;
          if (!await pairTelegram(b, manager, "private", signal)) return;
          manager = accounts.list().find(account => account.botId === managerId && account.role === "manager");
          if (!manager?.managerCreatorId) throw new ConfigError("Creation account changed. Verify ownership again.");
        }
        return await registerManaged(b, manager, signal, mode);
      } catch (error) {
        if (error instanceof TelegramLockCleanupError) throw error;
        guard();
        report(error);
        retry = true;
      }
    }
  };
  const pair = async (account: TelegramAccount, kind: "private" | "group") => {
    const state = currentBinding(account.botId);
    if (!state) return;
    if (!state.telegram.active && state.telegram.activatedAt && telegramReady(state)) {
      if (!await confirm("Resume communication to connect another chat?", "Resume first so already authorized requests are preserved.")) return;
      await activateTelegram(b, signal);
    }
    await pairTelegram(b, account, kind, signal);
  };
  const editor = (snapshot: Snapshot) => {
    const { configuration, reservation, lock } = snapshot;
    const { botId } = configuration.policy;
    const state = currentBinding(botId, reservation);
    if (reservation ? !state || state.telegram.policyRevision !== configuration.revision : lock) return;
    const config = projectTelegramConfig(configuration, reservation?.assignmentId ?? "");
    if (state?.telegram.config.metadata) config.metadata = state.telegram.config.metadata;
    const saveAccess = async (change: (policy: TelegramBotPolicy) => TelegramBotPolicy) => {
      guard();
      if (!state) {
        await accounts.saveUnassigned(botId, snapshot, change(configuration.policy), signal);
        return;
      }
      if (!await editTelegramPolicy(b, snapshot, change, signal)) throw new ConfigError("Access changed or could not be saved. Reopen settings.");
    };
    return { config, saveAccess, assigned: !!state };
  };
  type Editor = NonNullable<ReturnType<typeof editor>>;
  const reception = async ({ config, saveAccess }: Editor, id: string) => {
    const title = telegramChatLabel(config, id);
    const chat = config.metadata?.chats[id];
    const previous = config.conversationReception?.[id];
    const mode = await choose(title + " › Group message scope", [
      { id: "addressed", label: "Direct requests only", description: "Mentions, commands, replies, supported reactions and button selections." },
      { id: "all", label: chat?.isForum ? "Direct + ordinary messages in all topics" : "Direct + ordinary messages", description: "Follow selected people and include peer bot context in covered conversations; direct requests still work." },
      ...(chat?.isForum ? [{ id: "topics", label: "Direct + ordinary messages in selected topics", description: "Direct requests still work in other topics. Mention the bot in a missing topic to discover it." }] : []),
    ], !previous ? "addressed" : previous.allSince ? "all" : "topics");
    let selection: TelegramReceptionSelection;
    if (mode === "topics" && chat?.isForum) {
      // The Bot API has no general topic list. Keep selected IDs even without descriptions.
      const ids = Object.keys({ 1: true, ...chat.topics, ...previous?.topics });
      const selected = new Set(ids.filter(topic => conversationSince(previous, topic)));
      let cursor: string | undefined;
      for (;;) {
        cursor = await choose(title + " › Ordinary messages · " + selected.size + " selected", [
          ...ids.map(topic => ({ id: topic, label: peerLabel({ name: topic === "1" ? "General" : chat.topics?.[topic]?.name }, topic, "Topic"),
            value: selected.has(topic) ? "[x]" : "[ ]" })),
          { id: "apply", label: "Apply selection", description: "No selected topics means direct requests only. Missing a topic? Mention the bot there." },
        ], cursor);
        if (!cursor) return;
        if (cursor === "apply") break;
        if (!selected.delete(cursor)) selected.add(cursor);
      }
      selection = { kind: "topics", topics: [...selected] };
    } else if (mode === "all" || mode === "addressed") selection = { kind: mode };
    else return;
    if (isDeepStrictEqual(previous, updateConversationReception(previous, selection, new Date().toISOString()))) return;
    const expansion = selection.kind === "all" ? !previous?.allSince :
      selection.kind === "topics" && selection.topics.some(topic => !conversationSince(previous, topic));
    const operator = !previous && config.operatorId;
    if (expansion && !await confirm("Receive more group messages?", title +
      (operator ? ": follow ordinary messages from " + telegramSenderLabel(config, operator) + ". " : ": ") +
      telegramReceptionDisclosure)) return;
    await saveAccess(latest => {
      const policies = { ...latest.conversationReception };
      if (latest.chats[id] !== config.chats[id] ||
          !isDeepStrictEqual(policies[id], previous) || (operator && latest.senders[operator] !== config.senders[operator])) {
        throw new ConfigError("Group reception changed; reopen settings.");
      }
      const at = new Date().toISOString();
      const policy = updateConversationReception(policies[id], selection, at);
      if (policy) policies[id] = operator ? updateConversationSenders(policy, [operator], at) : policy;
      else delete policies[id];
      return { ...latest, conversationReception: Object.keys(policies).length ? policies : undefined };
    });
  };
  const following = async ({ config, saveAccess }: Editor, id: string) => {
    const previous = config.conversationReception?.[id];
    if (!previous) return;
    const people = Object.keys(config.senders);
    const selected = new Set(Object.keys(previous.senders ?? {}));
    if (people.length === 1) {
      if (!selected.delete(people[0])) selected.add(people[0]);
    } else {
      let cursor: string | undefined;
      for (;;) {
        cursor = await choose(telegramChatLabel(config, id) + " › Follow ordinary messages from", [
          ...people.map(sender => ({ id: sender, label: telegramSenderLabel(config, sender), value: selected.has(sender) ? "[x]" : "[ ]" })),
          { id: "apply", label: "Apply selection", description: "Direct requests remain available to all allowed senders." },
        ], cursor);
        if (!cursor) return;
        if (cursor === "apply") break;
        if (!selected.delete(cursor)) selected.add(cursor);
      }
    }
    const ids = [...selected];
    if (ids.length === Object.keys(previous.senders ?? {}).length && ids.every(sender => previous.senders?.[sender])) return;
    const added = ids.filter(sender => !previous.senders?.[sender]);
    if (added.length && !await confirm("Follow ordinary messages?", telegramChatLabel(config, id) +
      ": follow " + added.map(sender => telegramSenderLabel(config, sender)).join(", ") + ". " + telegramReceptionDisclosure)) return;
    await saveAccess(latest => {
      if (latest.chats[id] !== config.chats[id] ||
          !isDeepStrictEqual(latest.conversationReception?.[id], previous) ||
          ids.some(sender => latest.senders[sender] !== config.senders[sender])) {
        throw new ConfigError("Group reception changed; reopen settings.");
      }
      return { ...latest, conversationReception: { ...latest.conversationReception,
        [id]: updateConversationSenders(previous, ids, new Date().toISOString()) } };
    });
  };
  const typingScope = async ({ config, saveAccess }: Editor) => {
    const { activityChatId } = config;
    const chats = Object.keys(config.chats).filter(id => eligibleActivityChat(config, id));
    const selected = await choose("Typing indicator scope", [
      { id: "off", label: "Off", description: "Do not share session activity." },
      ...chats.map(id => ({ id, label: "Entire session: " + telegramChatLabel(config, id), description: "Show typing in " + telegramChatLabel(config, id) + " for all session work, including work started elsewhere." })),
    ], activityChatId ?? "off");
    if (!selected || selected === (activityChatId ?? "off")) return;
    if (selected !== "off" && !await confirm("Show typing for the entire session in " + telegramChatLabel(config, selected) + "?", telegramChatLabel(config, selected) +
      " will see typing whenever the connected Pi session is working, including work started elsewhere. This setting follows the bot to other sessions.")) return;
    await saveAccess(latest => {
      if (latest.activityChatId !== activityChatId ||
          (selected !== "off" && !eligibleActivityChat(latest, selected))) throw new ConfigError("Telegram binding changed; reopen settings.");
      const next = { ...latest };
      if (selected === "off") delete next.activityChatId;
      else next.activityChatId = selected;
      return next;
    });
  };
  const removeAccess = async ({ config, saveAccess, assigned }: Editor, item: string, chats: boolean) => {
    if (!await confirm(chats ? "Disconnect chat?" : "Remove access for this person?", (chats ? telegramChatLabel(config, item) : telegramSenderLabel(config, item)) +
        (chats ? ". Stop receiving from and sending to this chat. The person’s sender authorization (if any) and history remain." : ". Revoke incoming request access and ordinary reception. Connected chats and history remain."))) return false;
    await saveAccess(latest => {
      if (chats) return disconnectTelegramChat(latest, item, new Date().toISOString());
      const config = { ...latest, senders: { ...latest.senders } };
      delete config.senders[item];
      if (config.activityChatId === item) delete config.activityChatId;
      if (config.operatorId === item) delete config.operatorId;
      if (config.conversationReception) config.conversationReception = Object.fromEntries(
        Object.entries(config.conversationReception).map(([id, policy]) => [id, policy.senders?.[item] ?
          updateConversationSenders(policy, Object.keys(policy.senders).filter(sender => sender !== item), new Date().toISOString()) : policy]));
      config.metadata = pruneTelegramMetadata(config);
      return config;
    });
    if (assigned && chats && hasTelegram(b.state) && !Object.hasOwn(b.state.telegram.config.chats, item)) {
      b.telegram.feedbackProblems?.delete(item);
      b.telegram.unsupported?.delete(item);
    }
    return true;
  };
  const access = async (account: TelegramAccount, chats: boolean, assigned: boolean) => {
    let selected: string | undefined;
    const title = "Telegram › " + telegramBotLabel(account, true) + (chats ? " › Connected chats" : " › Allowed senders");
    const privateRow: SettingsRow = { id: "private", label: "Connect private chat & sender",
      description: "Verify the person in Telegram and authorize both their private chat and incoming requests. Bot: https://t.me/" + account.username };
    const label = (config: TelegramConfig, id: string) => chats ? telegramChatLabel(config, id, false) : telegramSenderLabel(config, id, false);
    for (;;) {
      const view = editor(accounts.bindingSnapshot(account.botId));
      if (!view || view.assigned !== assigned) return;
      const { config } = view;
      const entries = Object.keys(chats ? config.chats : config.senders);
      const names = entries.map(id => label(config, id));
      const item = await choose(title, [
        ...entries.map((id, index) => {
          const kind = chats ? id.startsWith("-") ? config.metadata?.chats[id]?.isForum ? "Forum" : "Group" : "Private chat" : "";
          const duplicate = names.filter(name => name === names[index]).length > 1;
          return { id, label: names[index], value: [kind, duplicate ? id : "", "›"].filter(Boolean).join(" "),
            description: (chats ? "Manage this chat." : "Manage this sender’s request authorization.") + " Telegram ID: " + id };
        }),
        ...(assigned ? [chats ? { id: "connect", label: "Connect new chat", value: "›", description: "Connect a private chat, add the bot to a group or recover a missed group connection." } : privateRow] : []),
      ], selected);
      if (!item) return;
      selected = item;
      if (item === "connect") {
        const method = await choose(title + " › Connect new chat", [
          privateRow, ...groupLink(account),
          ...(Object.keys(config.senders).length ? [{ id: "group", label: "Reconnect existing group", description: "Recover a group connection if a native enrollment event was missed." }] : []),
        ]);
        if (method === "group-link") showGroupLink(account);
        if (method === "private" || method === "group") await pair(account, method === "private" ? "private" : "group");
        continue;
      }
      if (item === "private") { await pair(account, "private"); continue; }
      if (!entries.includes(item)) continue;
      const group = chats && item.startsWith("-");
      let focused: string | undefined;
      for (;;) {
        const details = editor(accounts.bindingSnapshot(account.botId));
        if (!details || details.assigned !== assigned) return;
        const { config, saveAccess } = details;
        if (!Object.hasOwn(chats ? config.chats : config.senders, item)) break;
        const action = await choose(title + " › " + label(config, item), [
          ...(group ? [
            { id: "reception", label: "Group message scope", value: receptionLabel(config, item), description: "Direct requests always work for allowed senders. Covers followed people and passive peer context." },
            ...(config.conversationReception?.[item] && Object.keys(config.senders).length ? [
              Object.keys(config.senders).length === 1 ? {
                id: "follow", label: "Follow ordinary messages from " + telegramSenderLabel(config, Object.keys(config.senders)[0], false),
                value: config.conversationReception[item].senders?.[Object.keys(config.senders)[0]] ? "Yes" : "No",
                description: "Follow or stop following this person’s ordinary messages. Direct requests remain available.",
              } : {
                id: "follow", label: "Follow ordinary messages from", value: followedSendersLabel(config, item) + " ›",
                description: "Choose which allowed people the bot follows in this group.",
              },
            ] : []),
            { id: "peers", label: "Messages from other bots", value: peerMessagesLabel(config, item), description: "Include context in covered conversations; other bots never start an AI run on their own." },
          ] : []),
          { id: "remove", label: chats ? "Disconnect chat" : "Remove sender",
            description: (chats ? "Stop receiving from and sending to this chat; sender authorization and history remain." : "Revoke incoming requests and ordinary reception; connected chats and history remain.") + " Telegram ID: " + item },
        ], focused);
        if (!action) break;
        focused = action;
        if (action === "reception") await reception(details, item);
        if (action === "follow") await following(details, item);
        if (action === "peers") {
          const enable = telegramPeerSince(config, item) === undefined;
          if (enable && !await confirm("Include other bots’ messages?", telegramChatLabel(config, item) +
            ": include passive context in covered conversations. " + telegramReceptionDisclosure)) continue;
          await saveAccess(latest => {
            if (!Object.hasOwn(latest.chats, item)) throw new ConfigError("Group changed; reopen settings.");
            return { ...latest, peerReception: { ...latest.peerReception, chats: { ...latest.peerReception?.chats,
              [item]: enable ? new Date().toISOString() : false } } };
          });
        }
        if (action === "remove" && await removeAccess(details, item, chats)) break;
      }
    }
  };
  const mailbox = () => new TelegramMailbox(b.coordinator.agentDir());
  const sharedIdentity = (snapshot: TopicSnapshot) => {
    const current = accounts.list().find(a => a.botId === snapshot.botId);
    if (current?.mode !== "shared" || current.modePending) throw new ConfigError("Bot changed. Review its settings again.");
    const latest = current.needsAttention ? accounts.topics.disconnectSnapshot(snapshot.botId) : accounts.topics.snapshot(snapshot.botId);
    if (latest.registrationId !== snapshot.registrationId || latest.generation !== snapshot.generation ||
        latest.accessRevision !== snapshot.accessRevision || latest.operator?.revision !== snapshot.operator?.revision) {
      throw new ConfigError("Bot changed. Review its settings again.");
    }
    return current;
  };
  const administrationCurrent = () => !signal.aborted && b.coordinator.bound(b) && !b.blocked;
  const historyDisclosure = (snapshot: TopicSnapshot) => snapshot.accessRevision &&
    b.coordinator.telegramHistoryNeedsConsent(b, snapshot.accessRevision)
    ? "\nThis session has prior Pi conversation history. It stays local, but Pi can use it in replies to Telegram user " +
      snapshot.operator?.chatId + ". Connect only if that user may receive replies informed by this history."
    : "";
  const sharedAccess = async (snapshot: TopicSnapshot) => {
    if (!snapshot.operator) return;
    const action = await choose("Access › @" + sharedIdentity(snapshot).username, [
      { id: "revoke", label: "Revoke access", description: "Disconnect all sessions for user " + snapshot.operator.chatId + ". Keep the bot registered." },
      { id: "change", label: "Change operator", description: "Revoke user " + snapshot.operator.chatId + " first, then pair from scratch." },
    ]);
    if (!action) return;
    const current = sharedIdentity(snapshot);
    const links = snapshot.links.filter(link => link.assignment);
    const box = mailbox();
    let waiting = 0;
    let unknown = 0;
    for (const link of links) {
      guard();
      // The administrator inspects only the protected cursor, not the queue
      // payload or the owning inbox. Token validity is not needed to revoke.
      try { waiting += box.count(mailboxScope(snapshot, link)); }
      catch { unknown++; }
    }
    const change = action === "change";
    if (!await confirm((change ? "Revoke and change operator for @" : "Revoke access to @") + current.username + "?",
      "User " + snapshot.operator.chatId + " loses access. Disconnect " + links.length + " sessions (" +
      links.filter(l => l.assignment?.paused).length + " paused). " + waiting + " waiting locally at inspection" +
      (unknown ? "; " + unknown + " queues unreadable" : "") + ". Waiting work won’t transfer. " +
      "Retire old links, grants and " + snapshot.attempts.filter(a => a.status === "pending").length +
      " pending attempts. Submitted requests may finish. Keep token, Telegram topics and messages, and Pi history. " +
      (change ? "Revoke first, then verify a new pairing. Cancel or failure leaves the bot unpaired." : "The bot stays unpaired."))) return;
    const unpaired = await revokeTelegramAccess(b, snapshot, signal);
    if (change) await setupTelegramTopic(b, current, signal, unpaired);
  };
  const sessionIdentity = (owner: Pick<TelegramOwner, "sessionId" | "sessionFile">) =>
    "Session " + oneLine(owner.sessionId) + (owner.sessionFile ? "\n" + oneLine(owner.sessionFile) : "\nSession file unavailable");
  const disconnectOne = async (name: string, botId: string, owner: Pick<TelegramOwner, "sessionId" | "sessionFile">,
    expected: Parameters<typeof disconnectTelegramSession>[2], evidence = "") => {
    if ("topicId" in expected && sameSession(owner) && b.writer?.fence() && b.topicAuthority &&
        isDeepStrictEqual(expected, b.topicAuthority) && !accounts.list().find(a => a.botId === botId)?.needsAttention) {
      const snapshot = accounts.topics.snapshot(botId);
      const link = snapshot.links.find(sameSession);
      const cleanup = link?.cleanup && link.cleanup === snapshot.cleanup && !link.retired.length &&
        link.assignment?.writesEnabled && !link.assignment.paused ? link.cleanup : undefined;
      if (cleanup) {
        if (!await choose("Disconnect and retire?", [{ id: "retire", review: true, label: "Disconnect and delete if settled",
          description: name + " · User " + expected.chatId + " · Topic " + expected.topicId + "\n" + sessionIdentity(owner) +
            "\nPermanently delete the Telegram topic and all messages if settled. Unreceived messages may have no copy. Keep Pi history." }])) return;
        return disconnectTelegramTopic(b, expected, signal, cleanup);
      }
    }
    if (await confirm("Disconnect " + name + " from this session?",
      sessionIdentity(owner) + (evidence ? "\n" + evidence : "") +
      "\nKeep the bot, Telegram messages and Pi history. Waiting work won’t transfer. Submitted requests may finish.")) {
      await disconnectTelegramSession(b, botId, expected, signal);
      if ("topicId" in expected) ctx.ui.notify("Topic preserved. Review dormant topics individually in Sessions.", "info");
      return true;
    }
  };
  const abandonInitial = async (snapshot: TopicSnapshot, attempt: TopicSnapshot["attempts"][number]) => {
    const current = sharedIdentity(snapshot);
    if (await confirm("Abandon topic creation for @" + current.username + "?",
      sessionIdentity(attempt) + "\nThe topic may already exist or a submitted request may finish. Keep local evidence. No replacement or replay. Connecting later may create a duplicate.")) {
      await accounts.topics.abandonInitial(snapshot, attempt, administrationCurrent);
      return true;
    }
  };
  const dedicatedSessions = async (botId: string, name: string) => {
    const expected = accounts.dedicatedSession(botId);
    if (!expected) return;
    const { owner, policy } = expected;
    let status = "Assignment storage unavailable";
    try {
      const state = await assignedTelegram(b, botId, owner);
      if (state) status = !state.telegram.activatedAt ? "Setup incomplete" : state.telegram.active ? "Assigned" : "Paused";
    } catch { /* Registry authority does not depend on the target inbox. */ }
    const filesAllowed = policy?.uploadGrant?.scope === "profile" || policy?.uploadGrant?.assignmentId === owner.assignmentId;
    const permissions = policy ? "Messages & feedback " + outgoingPermissionLabel(policy.writesEnabled) +
      " · Files " + (policy.writesEnabled && filesAllowed ? "allowed" : "not allowed") +
      " · Typing " + (policy.writesEnabled && policy.activityChatId ? "configured" : "off") : "Permissions unavailable";
    const action = await choose("Sessions › " + name, [{
      id: "owner", label: (sameSession(owner) ? "Here · " : "") + status,
      value: "›", description: sessionIdentity(owner) + "\n" + permissions,
    }]);
    if (action && owner.sessionFile) await disconnectOne(name, botId, owner, expected, status + " · " + permissions);
    else if (action) ctx.ui.notify("This legacy assignment has no recorded session file. Reopen its original session to verify ownership.", "warning");
  };
  const linkedSessions = async (snapshot: TopicSnapshot) => {
    const account = sharedIdentity(snapshot);
    const box = mailbox();
    const rows: SettingsRow[] = [];
    const pending = snapshot.attempts.filter(a => a.status === "pending");
    const rank = (l: TopicLink) => l.assignment ? 0 : l.deletion || !l.retired?.length ? 1 : 2;
    let dormant = 0;
    for (const link of [...snapshot.links].sort((a, b) => rank(a) - rank(b))) {
      guard();
      if (link.deletion?.status === "deleted") continue;
      const a = link.assignment && effectiveTopic(snapshot, link.assignment);
      let status = a ? a.paused ? "Paused" : "Assigned" : link.retired?.length ? "Dormant" : "Awaiting connection";
      if (link.quitCandidate) status = "Dormant · Quit cleanup skipped";
      if (rank(link) === 2) dormant++;
      if (a) {
        try {
          const waiting = await waitingTelegramTopics(accounts, box, snapshot, link, signal);
          status += " · " + waiting + " waiting";
        } catch { status += " · Queue unavailable"; }
      }
      if (link.deletion) status = link.deletion.status === "rejected" ? "Delete failed · Review" : "Delete uncertain · Check Telegram";
      if (a?.provisional) status += " · Unfinished";
      if (link.rename || link.unavailable || account.needsAttention) status += " · Attention";
      rows.push({ id: String(link.topicId), label: "#" + link.topicId + " · " + oneLine(link.title), value: (sameSession(link) ? "Here · " : "") + status,
        description: sessionIdentity(link) + "\n" + topicLink(account.username, link.topicId) +
          (a ? "\nMessages & feedback " + outgoingPermissionLabel(a.writesEnabled) + " · Files " +
          (a.uploadsEnabled ? a.writesEnabled && !a.paused && !a.provisional && !account.needsAttention ? "allowed" : "inactive" : "not allowed") + " · Typing " +
          topicTypingLabel(a.typingEnabled, a.writesEnabled && !a.paused && !a.provisional && !account.needsAttention).toLowerCase() : "") });
    }
    for (const attempt of pending) rows.splice(rows.length - dormant, 0, { id: attempt.attemptId, label: oneLine(attempt.title),
      value: (sameSession(attempt) ? "Here · " : "") + (attempt.replaceAttemptId ? "Pending replacement" : "Pending creation"),
      description: sessionIdentity(attempt) });
    let selected: string | undefined;
    for (;;) {
      selected = await choose("Sessions › @" + sharedIdentity(snapshot).username, rows, selected);
      if (!selected) return;
      const current = sharedIdentity(snapshot);
      const entry = snapshot.links.find(link => String(link.topicId) === selected) ?? pending.find(a => a.attemptId === selected);
      if (!entry) return;
      const linked = "topicId" in entry;
      const proof = linked ? entry.assignment?.provisional : entry.provisional;
      if (proof && sessionTranscript(entry.sessionFile, entry.sessionId) === "missing" &&
          !(linked && entry.assignment?.savedObserved)) {
        if (await confirm(linked ? "Retire unfinished connection?" : "Abandon unfinished creation?",
          "@" + current.username + " · " + oneLine(entry.title) + (linked ? " · Topic " + entry.topicId : "") + "\n" + sessionIdentity(entry) +
          "\nConfirm you independently verified this exact session and its original writer (PID " + proof.pid +
          ") stopped. A missing file, absent lock or PID alone is not proof. Telegram may already contain the topic. No lock removal or deletion.")) {
          await accounts.topics.retireProvisional(snapshot, entry, administrationCurrent);
          if (linked) ctx.ui.notify("Topic preserved. Review it separately in Sessions.", "info");
          return;
        }
      } else if (linked && entry.assignment && !proof) {
        if (await disconnectOne("@" + current.username, snapshot.botId, entry, topicScope(snapshot, entry),
          rows.find(row => row.id === selected)?.value)) return;
      } else if (linked && !entry.assignment && entry.retired.length && !entry.rename &&
          !pending.some(a => a.sessionId === entry.sessionId) && !account.needsAttention &&
          (!entry.deletion || entry.deletion.status === "rejected") && accounts.topics.connectionWrites(snapshot, entry)) {
        const description = "@" + current.username + " · User " + snapshot.operator!.chatId + "\n" +
          oneLine(entry.title) + " · Topic " + entry.topicId + "\n" + topicLink(current.username, entry.topicId) +
          "\n" + sessionIdentity(entry) + "\nPermanently erase this entire Telegram topic and all messages, not Pi history. Unreceived messages may have no copy. No undo." +
          "\nManual deletion does not enable Auto-connect when this saved session resumes.";
        if (await choose("Delete Telegram topic?", [{ id: "delete", review: true, label: "Delete entire topic forever", description }])) {
          await deleteTelegramTopic(b, snapshot, entry, signal);
          ctx.ui.notify("Telegram topic deleted. Pi history retained.", "info");
          return;
        }
      } else if (!linked && !entry.replaceAttemptId && !proof) {
        if (await abandonInitial(snapshot, entry)) return;
      } else {
        const description = linked ? topicLink(current.username, entry.topicId) : "Recover this attempt from the original session.";
        ctx.ui.notify(description + "\n" + sessionIdentity(entry), "info");
      }
    }
  };
  const recover = async (snapshot: TopicSnapshot, attemptId: string, effects: string, check: () => void, old?: TopicLink, expectedWrites?: boolean) => {
    check();
    const { botId, generation } = snapshot;
    const saved = old && snapshot.attempts.find(a => a.attemptId === attemptId && a.replaceAttemptId === old.attemptId)?.challenge;
    const candidate = saved?.generation === generation && saved.expires > Date.now() ? saved.candidate : undefined;
    const code = candidate ? saved!.code : await b.coordinator.recoverTopic(b, snapshot, attemptId, "challenge", signal, old);
    if (typeof code !== "string") throw new ConfigError("Could not start topic recovery.");
    let topicId = candidate;
    const expired = !topicId && await waitForTelegram(ctx, signal,
      "Send this once inside the intended topic of @" + sharedIdentity(snapshot).username + " from the paired account within five minutes:\n/recover " + code,
      async waiting => {
        const done = new AbortController();
        const stop = AbortSignal.any([waiting, done.signal]);
        const receiver = runSharedReceiver({ accounts, mailbox: mailbox(), botId, generation, signal: stop,
          fence: () => b.coordinator.bound(b) && !b.blocked && !!b.writer?.fence() });
        const observe = async () => {
          while (!stop.aborted) {
            const challenge = accounts.topics.snapshot(botId).attempts.find(a => a.attemptId === attemptId)?.challenge;
            if (challenge?.code !== code) throw new ConfigError("Recovery changed. Reopen Telegram settings.");
            if (challenge.candidate) { topicId = challenge.candidate; return; }
            await delay(1000, undefined, { signal: stop }).catch(() => undefined);
          }
        };
        try { await Promise.race([receiver, observe()]); }
        finally { done.abort(); await receiver; }
      });
    guard();
    if (expired) throw new ConfigError("Recovery expired. Verify the paired account and topic, then try again.");
    const history = old ? "" : historyDisclosure(snapshot);
    if (!topicId || !await confirm(old ? "Use this replacement topic?" : "Connect this existing topic?",
      topicLink(sharedIdentity(snapshot).username, topicId) + "\n" + effects + history)) return;
    check();
    await b.coordinator.recoverTopic(b, snapshot, attemptId, { code, topicId }, signal, old);
    check();
    if (old) await replaceTelegramTopic(b, snapshot, old, signal, attemptId);
    else await connectTelegramTopic(b, snapshot, signal, undefined, { expectedWrites, ...(history && { allowHistory: true }) });
  };
  const modeRow = (mode: TelegramMode): SettingsRow => ({
    id: "mode", label: "Mode", value: (mode === "shared" ? "Shared" : "Dedicated") + " ›",
    description: "Review a bot-wide change to " + (mode === "shared" ? "Dedicated" : "Shared") + " mode.",
  });
  const changeMode = async (botId: string, mode: TelegramMode, finish = false) => {
    const preview = await previewTelegramMode(b, botId, signal);
    const { snapshot, username, operatorId, here, paused } = preview;
    const { pending } = snapshot;
    if (mode !== snapshot.mode || !!pending !== finish) throw new ConfigError("Bot changed. Reopen Telegram settings.");
    const enable = mode === "dedicated";
    const writes = modeWrites(snapshot);
    const operator = operatorId ? "User " + operatorId + " only" : "Pair one private user";
    const target = enable ? "Shared" : "Dedicated";
    let recovery: "challenge" | "replace" | undefined;
    const attempt = pending?.prepared?.attempts.find(a => a.status === "pending");
    if (attempt && (!attempt.result || attempt.challenge || attempt.generation !== pending?.targetGeneration)) {
      const decision = await choose("Recover · @" + username, [
        { id: "challenge", label: "Connect an existing topic", description: operator + ". Verify the intended topic with a one-use code." },
        { id: "replace", label: "Create a replacement", description: operator + ". Abandon this attempt and create another topic. May leave a duplicate in Telegram." },
      ]);
      if (decision !== "challenge" && decision !== "replace") return false;
      recovery = decision;
    } else if (pending) {
      if (!await choose("@" + username, [
        { id: "finish-mode", label: "Finish mode change", value: target,
          description: operator + ". Verify Telegram settings and continue the interrupted change. Normal operations are suspended." },
      ])) return false;
    } else {
      const label = "To " + target + " · " + (here ? paused ? "Stay paused" : "Reconnect" : "Idle");
      const description = (enable ? "Bot-wide: private topics on. 15% Stars purchase fee." : "Bot-wide: topics off. Private chat.") +
        " " + operator + ". No groups, files or typing. Writes " + (writes ? "on." : "off.") + " No queue moves.";
      if (!await choose("@" + username, [{ id: "change", label, description }])) return false;
    }
    guard();
    return executeTelegramMode(b, preview, signal, recovery);
  };
  const removeRow: SettingsRow = { id: "remove", label: "Remove from Pi Bots", description: "All sessions. Local token and settings only." };
  const removeBot = async (botId: string) => {
    const preview = accounts.removalSnapshot(botId);
    const name = preview.username ? "@" + preview.username : "bot " + botId;
    if (!await confirm("Remove " + name + " from Pi Bots?",
      "Disconnect " + preview.count + (preview.count === 1 ? " session" : " sessions") + " including paused/offline. Delete local token and settings. " +
      "Telegram bot & settings (incl. Threaded Mode), topics, messages & Pi history stay. Waiting work won’t transfer. Submitted requests may finish." +
      (preview.uncertain ? " Check uncertain changes in Telegram." : ""))) return false;
    if (!await removeTelegram(b, botId, preview, signal)) throw new ConfigError("Removal was not completed. Reopen settings and retry.");
    ctx.ui.notify("Removed " + name + " from Pi Bots.", "info");
    return true;
  };
  const replaceRow: SettingsRow = { id: "replace", label: "Replace bot token", description: "Review all affected sessions before entering a new token." };
  const recoverToken = async (account: TelegramAccount) => {
    const preview = await accounts.tokenSnapshot(account.botId);
    guard();
    const repairMode = !!preview.modeAttempt;
    if (repairMode !== !!account.modePending || preview.pending !== !!account.tokenPending) {
      throw new ConfigError("Bot changed. Reopen Telegram settings.");
    }
    const name = telegramBotLabel(account, true);
    const scope = preview.count + " assigned · " + preview.eligible + " eligible · " + preview.exceptional +
      " exceptions (" + preview.provisional + " unfinished) · " + preview.paused + " paused" +
      (preview.setupIncomplete ? " · 1 setup incomplete." : ".");
    const operations = preview.pendingTopics + " pending topic attempts · " + preview.pendingRenames + " pending renames.";
    if (preview.blockers.length) throw new ConfigError(scope + " " + operations + " " + preview.blockers.join(" "));
    if ((preview.pending || repairMode) && (preview.runtimeLock || preview.avatarLock)) {
      throw new ConfigError("Wait for the Telegram operation to release its lock, then retry here. Recover the lock only if you verify the operation stopped.");
    }
    if (!preview.pending && !await confirm((repairMode ? "Repair token for " : "Replace token for ") + name + "?",
      scope + "\n" + operations + "\n" + (repairMode
        ? "Mode change stays suspended (" + (preview.modeCommitting ? "local commit started" :
          preview.modeSubmitted ? "request submitted; may be uncertain" : "no settings submission recorded") +
          "). Keep all recorded effects. No session is activated by this repair."
        : "Fence old access. Keep eligible links, pause and outgoing blocks. No new topics or pairing.") +
      "\nWaiting work won’t transfer. Submitted requests may finish." +
      (repairMode ? "" : " Held locks delay completion."))) return;
    const token = preview.installed ? undefined : await promptSecret(ctx, signal, "New token for " + name);
    if (!preview.installed && !token) return;
    guard();
    const result = await accounts.replaceToken(preview, token, signal);
    guard();
    if (result.pending) {
      ctx.ui.notify("Old access is fenced. When the operation releases its lock, choose Resume token replacement here.", "warning");
    } else {
      ctx.ui.notify(repairMode
        ? "Credential verified. Choose Review mode change to continue; normal use is still suspended."
        : "Credential verified. Check connection status in the owning session.", "info");
    }
  };
  const finishToken = async (account: TelegramAccount) => {
    const locks = accounts.staleLocks().filter(l => l.name === "runtime-" + account.botId || l.name === "avatar-" + account.botId);
    const action = await choose(telegramBotLabel(account, true) + " · Token replacement pending", [
      { id: "resume-token", label: "Resume token replacement",
        description: "Old access is fenced. Wait for operations to release their locks. Re-enter the new token if not yet installed." },
      ...locks.map(lock => ({ id: lock.name, label: lock.name.startsWith("avatar-") ? "Recover avatar lock" : "Recover bot lock",
        description: "Only after checking Telegram and verifying the operation has stopped." })),
      removeRow,
    ]);
    if (action === "resume-token") await recoverToken(account);
    if (action === "remove") await removeBot(account.botId);
    const lock = locks.find(l => l.name === action);
    if (lock) await recoverLock(lock);
  };
  const finishMode = async (account: TelegramAccount) => {
    const lock = accounts.staleLocks().find(l => l.name === "runtime-" + account.botId || l.name === "avatar-" + account.botId);
    const action = await choose("@" + account.username, [
      lock ? { id: "release", label: "Recover bot lock", description: "Check Telegram and verify the operation stopped before releasing its lock." } :
        { id: "review-mode", label: "Review mode change", value: account.mode === "shared" ? "Dedicated" : "Shared",
          description: "Verify Telegram settings and continue the interrupted change. Normal operations are suspended." },
      { id: "repair-token", label: "Repair token for mode change", description: "Use if the old token is invalid. Keep the pending mode change and its evidence." },
      removeRow,
    ]);
    if (action === "repair-token") await recoverToken(account);
    if (action === "remove") await removeBot(account.botId);
    if (action === "release" && lock) await recoverLock(lock);
    if (action === "review-mode") await changeMode(account.botId, account.mode ?? "dedicated", true);
  };
  const sharedMenu = async (account: RegisteredTelegramAccount, added = false) => {
    const { botId } = account;
    let selected: string | undefined;
    let page = "";
    let returnToSession: string | undefined;
    for (;;) {
      guard();
      const current = accounts.list().find(a => a.botId === botId);
      if (current?.modePending) return finishMode(current);
      if (current?.tokenPending) return finishToken(current);
      if (current?.mode !== "shared") return;
      const name = telegramBotLabel(current, true);
      const local = current.needsAttention;
      const snapshot = local ? accounts.topics.disconnectSnapshot(botId) : accounts.topics.snapshot(botId);
      const link = snapshot.links.find(sameSession);
      const pending = snapshot.attempts.find(a => sameSession(a) && a.status === "pending");
      const replacing = pending?.replaceAttemptId !== undefined;
      const assignment = link?.assignment && effectiveTopic(snapshot, link.assignment);
      const repairable = !local && snapshot.operator && link && b.file && link.sessionFile === b.file &&
        !assignment?.provisional && (!pending || (replacing && pending.replaceAttemptId === link.attemptId));
      const scope = assignment ? topicScope(snapshot, link) : undefined;
      const operator = snapshot.operator;
      const source = () => {
        const binding = b.state?.telegram;
        return binding && { ...binding, config: { ...binding.config, metadata: undefined } };
      };
      const prior = structuredClone(source());
      const checkSource = () => {
        guard();
        if (!isDeepStrictEqual(prior, source())) throw new ConfigError("Telegram changed. Review the connection again.");
      };
      const switching = prior && prior.config.botId !== botId;
      const readOnly = pending?.writesBlocked;
      const writes = !local && (assignment?.writesEnabled ?? (operator && accounts.topics.connectionWrites(snapshot, link, readOnly)));
      const effects = (enabled: boolean) => (switching ?
        "Disconnect " + telegramBotLabel(accounts.list().find(a => a.botId === prior.config.botId) ?? prior.config, true) +
        " here. Keep history and any topic link. Waiting work won’t transfer. Submitted requests may finish. " : "") +
        "Operator " + operator?.chatId + " · Messages and feedback " + (enabled ? "on" : "off") + (enabled && (snapshot.files?.enabled || snapshot.typing?.enabled) ?
          ". Files " + (snapshot.files?.enabled ? "on" : "off") + "; typing " + (snapshot.typing?.enabled ? "on" : "off") : ". Files and typing off.") +
          (snapshot.cleanup && !link ? snapshot.cleanupSaved ? " Eligible topics may be deleted on disconnect or quit, even after saving." : " Delete on retirement applies." : "");
      const rows: SettingsRow[] = [];
      const locks = accounts.staleLocks();
      const lock = locks.find(l => l.name === "runtime-" + botId);
      if (local) {
        if (scope && b.file && isDeepStrictEqual(scope, accounts.topics.forSession(
          { sessionId: b.id, sessionFile: b.file }, { localOnly: true }))) {
          rows.push({ id: "disconnect", label: "Disconnect this session", description: "Local only. Keep the topic and history." });
        }
      } else if (!operator) {
        rows.push(snapshot.accessRevision
          ? { id: "setup", label: "Pair operator", description: "Verify a private account from scratch. No existing sessions or topics will reconnect." }
          : { id: "setup", label: "Enable private topics & pair", description: sharedDisclosure });
      } else if (link && assignment && scope) {
        const url = topicLink(current.username, link.topicId);
        const status = prior?.config.assignmentId !== assignment.assignmentId || b.telegram.problem ? "Needs attention" : assignment.paused ? "Paused" :
          b.coordinator.telegramLive(b) ? Date.now() < Math.ceil(Date.parse(assignment.since) / 1000) * 1000 ? "Starting" : "Ready here" : "Not verified";
        rows.push({ id: "open", label: "Open topic", value: oneLine(link.title) + " · " + status,
          description: url + " · Paired account " + operator?.chatId + " only." },
          { id: "lifecycle", label: assignment.paused ? "Resume this session" : "Pause this session",
            description: "Messages may wait while paused if another session polls. Processing and sending stop here." });
        if (!assignment.provisional && !replacing) rows.push({ id: "rename", label: "Rename topic",
          value: link.rename ? "Check Telegram" : link.managed ? "Automatic" : "Manual",
          description: "A manual title stops automatic renaming. Check Telegram first if a previous change is uncertain." });
        rows.push({ id: "writes", label: "Send messages & feedback", value: outgoingPermissionLabel(assignment.writesEnabled),
            description: "This assignment only. Blocking retains saved typing and file permissions." },
          { id: "typing", label: "Typing indicator",
            value: topicTypingLabel(assignment.typingEnabled, assignment.typingEnabled && b.coordinator.telegramTopicTypingAvailable(b, scope)),
            description: "Change in Bot settings. Shows work started elsewhere. Requires outgoing messages & feedback." },
          { id: "uploads", label: "Send local files", value: assignment.uploadsEnabled ? assignment.writesEnabled && !assignment.paused && !assignment.provisional && b.coordinator.telegramLive(b) ? "Allowed" : "Inactive" : "Not allowed",
            description: "Change in Bot settings. Requires saved, unpaused session and outgoing messages & feedback." },
          { id: "disconnect", label: "Disconnect this session", description: "Stop new storage and communication. Review retirement before disconnecting." });
        if (!assignment.paused && !b.telegram.run) rows.push({ id: "retry", label: "Retry connection" });
      } else if (!replacing && pending && (!pending.result || pending.challenge || pending.generation !== snapshot.generation)) {
        rows.push({ id: "recover", label: "Connect an existing topic", description: "Creation may have succeeded. Verify the topic from the paired account." },
          { id: "replacement", label: "Create a replacement", description: "May leave a duplicate in Telegram." });
      } else if (!replacing && !link?.deletion) {
        const destination = (link ? "Reuse " : "Create ") + oneLine(pending?.title ?? telegramTopicTitle(b, snapshot));
        rows.push({ id: "connect", label: switching ? "Switch to this bot" : "Connect this session",
          description: destination + (link ? "\n" + topicLink(current.username, link.topicId) : "") +
            "\n" + (switching ? "Operator " + operator.chatId + " · Review switch ›" : effects(!!writes)) });
        if (writes) rows.push({ id: "connect-read-only", label: switching ? "Switch read-only" : "Connect read-only",
          description: "Messages & feedback, files and typing off.\n" + destination + " · Operator " + operator.chatId });
      }
      if (pending && !replacing && !pending.provisional) {
        rows.push({ id: "abandon", label: "Abandon topic creation", description: "Local only. No replacement or replay." });
      }
      if (!local && scope && link && link.managed === false && !link.rename && !link.unavailable &&
          !assignment?.provisional && !replacing &&
          (link.title === suggestedTitle(b, snapshot) || (assignment?.writesEnabled && !assignment.paused))) {
        rows.push({ id: "automatic-title", label: "Use automatic name", description: oneLine(suggestedTitle(b, snapshot)) });
      }
      if (repairable) {
        const repair = { id: "repair", label: replacing ? "Recover replacement" : link.unavailable ? "Topic unavailable" : "Topic missing?",
          description: replacing ? "Check the pending replacement. The old link is still in place." : "Create replacement topic ›" };
        if (link.deletion && !replacing) {
          repair.label = "Create distinct replacement";
          repair.description = "Topic #" + link.topicId + (link.deletion.status === "deleted" ? " deleted." :
            link.deletion.status === "rejected" ? " deletion failed. Review in Sessions." : " deletion uncertain. Check Telegram; no automatic retry.") +
            " Create a new topic, then connect separately.";
        }
        if (link.unavailable || replacing || link.deletion) rows.unshift(repair);
        else rows.push(repair);
      }
      const unresolved = snapshot.attempts.some(a => a.status === "pending");
      if (operator) rows.push({ id: "access", label: "Access", value: "1 operator ›",
        description: "User " + operator.chatId + " · Revoke access or change operator." });
      rows.push(await receptionRow(!!lock, !!assignment && prior?.config.assignmentId === assignment.assignmentId, true));
      const profile = profileRows(rows, current, locks);
      if (!local) rows.push(modeRow("shared"));
      if (lock) rows.push({ id: "release", label: "Recover receiver lock", description: "Bot-wide. Only if the receiver has stopped." });
      rows.push(replaceRow);
      rows.push(removeRow);
      const choice = accounts.topics.selection();
      const auto = accounts.topics.selected(snapshot, choice);
      const permission = (kind: "typing" | "files") => snapshot[kind] ? snapshot[kind].enabled ? "All topics" : "Off" :
        snapshot.links.some(l => l.assignment?.[kind === "typing" ? "typingEnabled" : "uploadsEnabled"]) ? "Some topics only" : "Off";
      const policy = [
        { id: "startup", label: "Auto-connect", value: auto ? auto.readOnly ? "Read-only" : "On" : "Off" },
        { id: "typing", label: "Typing indicator", value: permission("typing") },
        { id: "files", label: "Send local files", value: permission("files") },
        { id: "cleanup", label: "Topic cleanup", value: snapshot.cleanupSaved ? "Include saved quits" : snapshot.cleanup ? "Retirement only" : "Off" },
      ];
      const sessionIds = ["writes", "rename", "automatic-title", "typing", "uploads", "disconnect", "repair"];
      const direct = ["open", "lifecycle", "retry", "setup", "recover", "replacement", "connect", "connect-read-only", "abandon"];
      if (replacing || link?.unavailable || link?.deletion || !assignment) direct.push("repair");
      if (local) direct.push("replace", "disconnect");
      const home = rows.filter(r => direct.includes(r.id));
      if (assignment && !local) home.push({ id: "session", label: "This session", value: assignment.writesEnabled ? "Sends on ›" : "Read-only ›",
        description: (snapshot.cleanupSaved && link.cleanup === snapshot.cleanup ?
          "Saved quit may delete this topic if settled, writable and not paused. Otherwise it stays assigned." :
          "Saved quit keeps this assignment.") + " Disconnect ends it without automatic reconnection." });
      if (snapshot.links.some(l => l.deletion?.status !== "deleted") || unresolved) {
        const attention = unresolved || snapshot.links.some(l => l.assignment?.provisional || (l.deletion && l.deletion.status !== "deleted"));
        const assigned = snapshot.links.filter(l => l.assignment).length;
        const dormant = snapshot.links.filter(l => !l.assignment && l.retired?.length && !l.deletion).length;
        home.push({ id: "sessions", label: "Sessions", value: (attention ? "Check · " : "") + assigned + " assigned · " + dormant + " dormant ›",
          description: "Assigned includes offline sessions. Inspect assignments and disconnect individual sessions." });
      }
      if (operator && !local) home.push({ id: "policy", label: "Bot settings", value: auto ? "Auto-connect on ›" : "All sessions ›" });
      home.push({ id: "manage", label: "Manage bot", value: "Profile, access, token ›" });
      const visible = page === "policy" ? policy : page === "session" ? rows.filter(r => sessionIds.includes(r.id)) :
        page === "manage" ? rows.filter(r => !sessionIds.includes(r.id) && !direct.includes(r.id)) : home;
      const heading = page === "policy" ? "Bot settings › " + name + " · All sessions" : page === "session" ?
        "This session › " + name : page === "manage" ? "Manage bot › " + name : "Telegram › " + name + " · Shared" + (local ? " · Verify token" : "");
      const action = added && !local && !operator && !snapshot.accessRevision ? "setup" : await choose(heading, visible, selected);
      added = false;
      if (!action) {
        if (!page) return;
        selected = returnToSession ?? page;
        page = returnToSession ? "session" : "";
        returnToSession = undefined;
        continue;
      }
      selected = action;
      try {
        if (["session", "manage", "policy"].includes(action)) { page = action; selected = undefined; continue; }
        if (page === "session" && (action === "typing" || action === "uploads")) {
          returnToSession = action;
          page = "policy"; selected = action === "uploads" ? "files" : action; continue;
        }
        if (page === "policy" && operator && (action === "startup" || action === "files" || action === "typing" || action === "cleanup")) {
          const scopeText = name + " · Bot " + botId + " · User " + operator.chatId + " · All current and future sessions. " +
            "Auto-connect " + policy[0].value + "; typing " + permission("typing") + "; files " + permission("files") + "; cleanup " + policy[3].value + ". ";
          const resume = "After confirmed saved-quit deletion under Include saved quits, reopening that saved session may create a new topic and reconnect it only if Auto-connect selects this bot and operator. Disconnect never requests reconnection. ";
          const access = "The operator can prompt Pi and see project/session titles. ";
          const detail = action === "startup" ? "All eligible new Pi TUI projects in this profile. " + resume + access +
            "Connect permits outgoing messages unless blocked. Read-only blocks sends, files and typing. " +
            (choice && !auto ? "Replaces " + telegramBotLabel(accounts.list().find(a => a.botId === choice.botId) ?? choice, true) + " (bot " + choice.botId + ")." : "") :
            action === "typing" ? "Shows activity for all session work, including work started elsewhere. Telegram may show typing in the main chat." :
            action === "files" ? "Allows process-readable files even outside the workspace. Host must allow raw reads; Pi read-tool rules are not a sandbox. Profile and session files excluded except verified same-session receipts. Each disclosure still needs authorization." :
            "Only eligible new Pi-created topics under continuous opt-in. Changing scope excludes earlier topics. On owner disconnect or empty unsaved quit, permanently delete the entire Telegram topic and all messages, including possible sole copies. Saved Pi history remains. No undo. Other owners require manual deletion. ";
          const options: SettingsRow[] = [];
          if (action !== "startup" && action !== "cleanup" ? permission(action) !== "Off" : action === "startup" ? auto : snapshot.cleanup)
            options.push({ id: "off", label: "Turn off", description: scopeText + "No recall of submitted requests or existing connections." });
          if (action === "cleanup") {
            if (!snapshot.cleanup || snapshot.cleanupSaved)
              options.push({ id: "on", review: true, label: "Retirement only", description: scopeText + detail + "Saved quits keep the assignment." });
            if (!snapshot.cleanupSaved)
              options.push({ id: "saved", review: true, label: "Include saved quits", description: scopeText + detail +
                "Also delete on orderly quit of a saved session, even after use. Pi may treat handled terminal closure, SIGHUP or SIGTERM as quit. " + resume + access });
          } else if (action === "startup") {
            options.push({ id: "on", review: true, label: "Connect", description: scopeText + detail },
              { id: "read", review: true, label: "Connect read-only", description: scopeText + detail });
          } else if (permission(action) !== "All topics") {
            options.push({ id: "on", review: true, label: "Enable for all topics", description: scopeText + detail });
          }
          const decision = await choose(policy.find(p => p.id === action)!.label + " › " + name, options);
          if (decision) {
            await accounts.topics.configure(snapshot, choice, action, action === "cleanup" && decision === "saved" ? "saved" : decision !== "off", administrationCurrent, decision === "read");
            if (scope) await refreshTopicPolicy(b);
          }
          continue;
        }
        if (action === "setup") {
          if (!snapshot.accessRevision && !await confirm("Enable private topics for " + name + "?",
            "Telegram withholds 15% of Stars purchases while enabled, not a message fee. " +
            "One private account; no groups. Messages may queue while another session runs. " +
            "Pi requests the sidebar and message-based buttons." +
            (account.managedSetup ? " Pair Telegram user " + account.managedSetup.creatorId + "." : ""))) return;
          if (snapshot.generation !== accounts.topics.snapshot(botId).generation) throw new ConfigError("Bot changed. Review its settings again.");
          if (!await setupTelegramTopic(b, account, signal, snapshot)) return;
        }
        if (action === "mode" && await changeMode(botId, "shared")) return;
        if (action === "sessions") await linkedSessions(snapshot);
        if (action === "access") await sharedAccess(snapshot);
        await profile(action);
        if (action === "release" && lock) await recoverLock(lock);
        if (action === "replace") await recoverToken(current);
        if (action === "remove" && await removeBot(botId)) return;
        if (action === "abandon" && pending) await abandonInitial(snapshot, pending);
        if (action === "automatic-title" && link && scope) {
          const title = suggestedTitle(b, snapshot);
          if (await confirm("Use automatic name?", oneLine(link.title) + " → " + oneLine(title) +
              "\nFuture session name changes may update this topic.")) {
            await reclaimTelegramTopicTitle(b, scope, link, title, signal);
          }
        }
        if (action === "connect" || action === "connect-read-only") {
          const restricted = action === "connect-read-only";
          const history = historyDisclosure(snapshot);
          if ((switching || history) && !await confirm("Connect this session to " + name + (restricted ? " read-only?" : "?"),
            effects(!restricted && !!writes) + history)) continue;
          checkSource();
          await connectTelegramTopic(b, snapshot, signal, undefined, { readOnly: restricted, expectedWrites: !restricted && !!writes,
            ...(history && { allowHistory: true }) });
        }
        if (action === "repair" && repairable) {
          const title = truncateToWidth(oneLine(link.title), pending ? 16 : 26);
          const effects = title + " #" + link.topicId + " · Original kept if present. Deleted messages stay lost. Waiting work won’t move.";
          const ready = pending?.result && !pending.challenge && pending.generation === snapshot.generation;
          const options: SettingsRow[] = !pending
            ? [{ id: "create", label: "Create replacement topic", description: effects }]
            : [ready
              ? { id: "finish", label: "Finish replacement #" + pending.result, description: effects }
              : { id: "verify", label: "Verify replacement topic", description: "Use a code in the intended replacement. Check its link before accepting." },
              { id: "abandon", label: "Abandon replacement", description: "Keep the old link. A new topic may already exist. Creating another can leave a duplicate." }];
          const decision = await choose("@" + current.username, options);
          if (!decision) continue;
          checkSource();
          if (pending && decision === "abandon") {
            await b.coordinator.recoverTopic(b, snapshot, pending.attemptId, "replace", signal, link);
          } else if (pending && decision === "verify") {
            await recover(snapshot, pending.attemptId, effects, checkSource, link);
          } else {
            await replaceTelegramTopic(b, snapshot, link, signal, pending?.attemptId);
            selected = assignment ? "open" : "connect";
          }
        }
        if (pending && !replacing) {
          if (action === "recover") await recover(snapshot, pending.attemptId, effects(!!writes), checkSource, undefined, !!writes);
          const history = action === "replacement" ? historyDisclosure(snapshot) : "";
          if (action === "replacement" && await confirm("Create a replacement topic?",
            "The original may exist. It stays in Telegram without a connection. " + effects(!!writes) + history)) {
            checkSource();
            await b.coordinator.recoverTopic(b, snapshot, pending.attemptId, "replace", signal);
            checkSource();
            await connectTelegramTopic(b, snapshot, signal, undefined, { readOnly, expectedWrites: !!writes, ...(history && { allowHistory: true }) });
          }
        }
        if (!link || !assignment || !scope) continue;
        if (action === "open") ctx.ui.notify(topicLink(sharedIdentity(snapshot).username, link.topicId), "info");
        if (action === "rename") {
          if (assignment.paused || !assignment.writesEnabled || !b.coordinator.telegramLive(b)) {
            throw new ConfigError("Renaming requires an active connection with outgoing messages allowed.");
          }
          const title = await promptText(ctx, signal, "Rename Telegram topic · 1–128 characters", link.title, "Rename");
          guard();
          if (title && title.length > 128) throw new ConfigError("Use a topic title of at most 128 characters.");
          if (title && title !== link.title) await renameTelegramTopic(b, scope, title, signal);
        }
        if (action === "retry") startTelegram(b);
        const edit = async (changes: Parameters<typeof editTelegramTopic>[2]) => {
          if (!await editTelegramTopic(b, scope, changes, signal)) throw new ConfigError("Topic settings changed. Reopen this session.");
        };
        if (action === "lifecycle") await edit({ paused: !assignment.paused });
        if (action === "writes" && (assignment.writesEnabled || await choose("Writes in topic #" + link.topicId, [{
          id: "allow", label: "Allow messages & feedback",
          description: "Only here. No past feedback." +
            (assignment.uploadsEnabled ? " Files resume." : "") +
            (assignment.typingEnabled ? " Saved typing resumes when ready for all session work. Telegram may show typing in the main chat." : ""),
        }]))) {
          await edit({ writesEnabled: !assignment.writesEnabled });
        }
        if (action === "disconnect") {
          if (!assignment.provisional) await disconnectOne(name, botId, link, scope);
          else if (!local && link.cleanup && link.cleanup === snapshot.cleanup && !link.retired.length && assignment.writesEnabled && !assignment.paused) {
            if (await choose("Disconnect unfinished session?", [{ id: "delete", review: true, label: "Disconnect and delete if settled",
              description: name + " · User " + scope.chatId + " · Topic " + link.topicId + "\n" + sessionIdentity(link) +
                "\nPermanently delete this topic and all messages if settled. Unreceived messages may have no copy. Keep Pi history." }]))
              await disconnectTelegramTopic(b, scope, signal, link.cleanup);
          } else if (await confirm("Disconnect this unfinished session?",
              "Keep the topic and history. Waiting work won’t transfer. Submitted requests may finish.")) {
            const disconnect = local ? disconnectLocalTelegramTopic : disconnectTelegramTopic;
            if (!await disconnect(b, scope, signal)) throw new ConfigError("Check the topic connection. Reopen this session.");
          }
        }
      } catch (error) { report(error); }
    }
  };
  const botMenu = async (botId: string) => {
    let outgoing = false;
    let initialized = false;
    let selected: string | undefined;
    for (;;) {
      guard();
      let account: TelegramAccount | undefined;
      try { account = accounts.list().find(a => a.botId === botId && a.role === "agent"); }
      catch { /* Keep assignment repair available without a readable token. */ }
      if (account?.modePending) return finishMode(account);
      if (account?.tokenPending) return finishToken(account);
      if (account?.mode === "shared") return;
      const name = telegramBotLabel(account ?? { botId }, true);
      let snapshot: Snapshot | undefined;
      if (account && !account.needsAttention) {
        try {
          snapshot = initialized ? accounts.bindingSnapshot(botId) : await accounts.previewBinding(botId, signal);
          initialized = true;
        } catch (error) { report(error); }
      }
      guard();
      const reservation = snapshot ? snapshot.reservation : accounts.reservation(botId);
      if (!account && !reservation) return;
      const state = currentBinding(botId, reservation);
      const locks = accounts.staleLocks();
      const lock = locks.find(l => l.name === "runtime-" + botId);
      const blocked = !!lock && !(state && b.telegram.run);
      const moved = hasTelegram(b.state) && b.state.telegram.config.botId === botId && !state;
      const condition = await accountCondition(botId, account, reservation, state, blocked);
      const title = "Telegram › " + name + (condition ? " · " + condition : "");
      const rows: SettingsRow[] = [];
      const view = snapshot && !blocked && (!state || state.telegram.activatedAt) ? editor(snapshot) : undefined;
      if (outgoing && !view) {
        outgoing = false;
        selected = undefined;
      }
      if (outgoing && view && snapshot) {
        const { config } = view;
        rows.push(
          { id: "writes", label: "Send messages & feedback", value: outgoingPermissionLabel(config.writesEnabled),
            description: "Choose whether to allow messages, replies, 👀 delivery reactions and typing. Blocking retains typing and file settings." },
          { id: "activity", label: "Typing indicator scope", value: typingScopeLabel(config),
            description: "Share activity for the entire session in one confirmed private chat, or turn it off. Requires outgoing messages & feedback." },
          { id: "uploads", label: "Send local files", value: files(config, snapshot.configuration.policy),
            description: "Choose whether to allow readable local files, including outside the workspace. Requires outgoing messages & feedback." },
        );
      } else if (blocked && state && account && !account.needsAttention) {
        rows.push({ id: "retry-held", label: state.telegram.activatedAt ? "Retry connection" : "Finish setup",
          description: "Restore communication in this session." });
      } else if (blocked && (!reservation || !account || account.needsAttention)) {
        rows.push({ id: "recover", label: "Release bot lock", description: "Only if the owning operation has stopped." });
      } else if (state && account && !account.needsAttention) {
        if (!state.telegram.activatedAt) rows.push({ id: "finish", label: "Finish setup", description: telegramReady(state) ? "Start listening with saved access." : "Connect a private chat and start listening." });
        else {
          if (state.telegram.active && !b.telegram.run && telegramReady(state)) rows.push({ id: "retry", label: "Retry connection" });
          if (state.telegram.active || telegramReady(state)) rows.push({ id: "lifecycle", label: state.telegram.active ? "Pause bot" : "Resume bot",
            value: !state.telegram.active ? "Paused" : b.telegram.problem ? "Needs attention" : telegramLive(b, b.telegram.run) ? "Ready here" : "Not verified",
            description: "Control receiving and sending through this bot; keep configuration and history." });
        }
        if (snapshot) rows.push({ id: "disconnect", label: "Disconnect bot", description: "Stop listening; keep the registered bot and history." });
      } else if (snapshot && account && !account.needsAttention) {
        rows.push({ id: "use", label: sameSession(reservation) ? "Finish setup" : reservation ? "Move to this session" : "Connect bot",
          description: (reservation ? "The previous session keeps its history.\n" : "") +
            permissions(projectTelegramConfig(snapshot.configuration, ""), snapshot.configuration.policy) });
      }
      if (!outgoing && view) {
        const { config, assigned } = view;
        rows.splice(assigned ? 0 : 1, 0,
          { id: "chats", label: "Connected chats", value: Object.keys(config.chats).length + " ›",
            description: assigned ? "Manage private chats, groups and topic settings." : "Manage retained chats. Connect the bot to add chats." },
          { id: "senders", label: "Allowed senders", value: Object.keys(config.senders).length + " ›",
            description: assigned ? "Choose who can send requests to this bot." : "Remove retained senders. Connect the bot to add people." },
          { id: "outgoing", label: "Outgoing messages & feedback", value: "›",
            description: "Manage messages, delivery reactions, typing and local file permissions." });
      }
      if (!outgoing && snapshot && !state) rows.push({ id: "inspect", label: "View settings", description: reservation ? "Move here to edit." : "Inspect saved access and permissions." });
      if (!outgoing && account && reservation) rows.push({ id: "sessions", label: "Sessions", value: "1 connected ›",
        description: "Inspect assignments and disconnect individual sessions." });
      if (!outgoing && account && !account.needsAttention) rows.push(modeRow("dedicated"));
      if (!outgoing && account) rows.push(await receptionRow(!!lock, !!state, false));
      const profile = !outgoing && account ? profileRows(rows, account, locks) : undefined;
      if (!outgoing && account) rows.push(replaceRow);
      if (!outgoing && !blocked && !account && reservation && !state) rows.push({ id: "repair", label: "Recover incomplete connection" });
      if (!outgoing && moved && !sameSession(reservation)) rows.push({ id: "disconnect", label: "Remove old session connection", description: "Remove only this session's old connection." });
      if (!outgoing) rows.push(removeRow);
      const action = await choose(outgoing ? title + " › Outgoing messages & feedback" : title, rows, selected);
      if (!action) {
        if (outgoing) { outgoing = false; selected = "outgoing"; continue; }
        return;
      }
      if (action === "outgoing") { outgoing = true; selected = undefined; continue; }
      selected = action;
      try {
        if (action === "mode" && await changeMode(botId, "dedicated")) return;
        if (action === "recover" && lock) await recoverLock(lock);
        if (action === "retry-held" && lock && state && account &&
            await confirm("Restore " + telegramBotLabel(account, true) + " in this session?", "Close the previous connection and retry. Already-submitted requests may still complete.")) {
          if (!await b.coordinator.claimWriter(b) || b.telegram.run || !currentBinding(botId)) throw new ConfigError("Connection changed. Reopen settings.");
          accounts.recoverLock(lock, { sessionId: b.id, sessionFile: b.file, assignmentId: state.telegram.config.assignmentId });
          if (telegramReady(state)) await activateTelegram(b, signal);
          else await pair(account, "private");
        }
        if (action === "inspect" && snapshot) ctx.ui.notify(scope(snapshot, reservation?.assignmentId), "info");
        if (action === "sessions") await dedicatedSessions(botId, name);
        if (action === "use" && account && !await useBot(account, snapshot)) return;
        if (action === "finish" && account) {
          if (telegramReady(state)) await activateTelegram(b, signal);
          else await pair(account, "private");
          if (!telegramReady(currentBinding(botId))) return;
        }
        if ((action === "chats" || action === "senders") && account && view) await access(account, action === "chats", view.assigned);
        if (action === "lifecycle" || action === "retry") {
          if (action === "lifecycle" && state?.telegram.active) await b.coordinator.pauseBinding(b, signal, "telegram");
          else await activateTelegram(b, signal);
        }
        if (action === "activity" && view) await typingScope(view);
        if ((action === "uploads" || action === "writes") && view) {
          const { config, saveAccess } = view;
          const uploads = action === "uploads";
          const current = (uploads ? config.uploadsEnabled : config.writesEnabled) ? "allow" : "block";
          const choice = await choose(uploads ? "Send local files" : "Send messages & feedback", [
            ...(uploads || view.assigned || current === "allow" ? [{ id: "allow", label: "Allowed" }] : []),
            { id: "block", label: uploads ? "Not allowed" : "Blocked",
              description: !uploads && !view.assigned ? "Connect this bot here before enabling sends." : undefined },
          ], current);
          if (!choice || choice === current) continue;
          const enable = choice === "allow";
          if (uploads) {
            if (enable && !await allowUploads(name)) continue;
            await saveAccess(latest => {
              const next = { ...latest };
              if (enable) next.uploadGrant = { scope: "profile" };
              else delete next.uploadGrant;
              return next;
            });
          } else {
            if (enable && !await confirm("Enable outgoing messages & feedback?", "Allow sends, replies, 👀 feedback and configured typing for this dedicated connection. " +
              "This saved bot setting follows a later dedicated connection. Receiving is unchanged; no feedback is added for past deliveries." +
              (config.activityChatId ? "\nSaved private chat shows typing for work started elsewhere." : "") +
              (config.uploadsEnabled ? "\nSaved local file permission becomes active." : ""))) continue;
            await saveAccess(latest => ({ ...latest, writesEnabled: enable }));
          }
        }
        await profile?.(action);
        if (action === "replace" && account) await recoverToken(account);
        if (action === "disconnect" && (moved || snapshot) && await confirm(moved ? "Clear old connection?" : "Disconnect " + name + " from this session?",
          moved ? "Clear only this session's obsolete binding. The bot's new owner and this session's history are unchanged." :
            "Stop listening and retain this session's history. The bot and its settings stay registered.")) {
          if (!await unbindTelegram(b, signal, snapshot)) throw new ConfigError("Could not disconnect the bot. Reopen settings and retry.");
          return;
        }
        if (action === "remove" && await removeBot(botId)) return;
        if (action === "repair" && reservation) {
          if (await assignedTelegram(b, botId, reservation)) throw new ConfigError("The saved assignment still exists. Import its bot token or disconnect the original session.");
          if (await confirm("Release incomplete assignment?", "No matching saved binding was found. Confirm the original operation has stopped.")) {
            await accounts.recoverReservation(botId, reservation, async () => !(await assignedTelegram(b, botId, reservation)), signal);
            return;
          }
        }
      } catch (error) { report(error); }
    }
  };
  let selectedBot: string | undefined;
  for (;;) {
    if (signal.aborted || !b.coordinator.bound(b) || b.blocked) return;
    try {
      if (!await reconcileRemovedTelegram(b)) throw new ConfigError("Reopen this session to finish disconnecting the removed bot.");
      guard();
      let all: TelegramAccount[] = [];
      try { all = accounts.list(); }
      catch (error) { report(error); }
      const registered = all.filter(account => account.role === "agent");
      const reservations = accounts.reservations();
      const locks = accounts.staleLocks();
      const ids = [...new Set([...registered.map(account => account.botId), ...reservations.map(r => r.botId)])];
      const rows = await Promise.all(ids.map(async botId => {
        const account = registered.find(a => a.botId === botId);
        if (account?.modePending || account?.tokenPending) return { id: botId, rank: b.state?.telegram?.config.botId === botId ? 0 : 1,
          label: telegramBotLabel(account, true), value: account.modePending ? "Finish mode change ›" : "Resume token replacement ›" };
        if (account?.mode === "shared") {
          const here = b.state?.telegram?.config.botId === botId;
          let value = "Attention required";
          try {
            const target = account.needsAttention ? accounts.topics.disconnectSnapshot(botId) : accounts.topics.snapshot(botId);
            const links = target.links;
            const assigned = links.filter(link => link.assignment);
            const assignment = assigned.find(sameSession)?.assignment;
            value = (accounts.topics.selected(target) ? "Auto-connect · " : "") + (account.needsAttention ? "Verify token · " : "") +
              (assignment ? assignment.paused ? "Here paused · " : "Here · " : "") + assigned.length + " assigned";
          } catch { /* Keep token repair available. */ }
          return { id: botId, rank: here ? 0 : 1, label: telegramBotLabel(account, true), value: "Shared · " + value + " ›" };
        }
        const reservation = reservations.find(r => r.botId === botId)?.reservation;
        const state = currentBinding(botId, reservation);
        const held = locks.some(l => l.name === "runtime-" + botId) && !(state && b.telegram.run);
        const condition = await accountCondition(botId, account, reservation, state, held);
        return { id: botId, label: account ? listLabel(account, registered) : "Bot " + botId,
          rank: state ? 0 : condition === "Available" ? 1 : 2,
          value: (account ? "Dedicated · " : "") + (condition ?? (!state ? "Unknown" : !state.telegram.activatedAt ? "Finish setup" : state.telegram.active ? "Assigned here" : "Paused")) + " ›",
          description: account && "@" + account.username };
      }));
      rows.sort((a, b) => a.rank - b.rank);
      const action = await choose("Pi Bots settings › Telegram · Changes apply immediately", [
        ...rows, { id: "create", label: "Create bot", value: "›" },
        { id: "import", label: "Import bot", value: "›", description: "Register a bot using its token." },
        ...all.some(account => account.role === "manager") ? [{
          id: "creation-accounts", label: "Bot creation accounts", value: "›",
          description: "Manage accounts used to create bots, not to send agent messages.",
        }] : [],
        ...locks.filter(l => l.name === "registry.lock" || l.name === "management.lock").map(l => ({
          id: l.name, label: l.name === "registry.lock" ? "Release registry lock" : "Release bot creation lock",
        })),
      ], selectedBot ?? (hasTelegram(b.state) ? b.state.telegram.config.botId : ids.length ? undefined : "create"));
      if (!action) return;
      selectedBot = action;
      try {
        const selected = registered.find(a => a.botId === action);
        if (selected?.mode === "shared") await sharedMenu(selected);
        else if (ids.includes(action)) await botMenu(action);
        else if (action === "creation-accounts") await creationAccounts();
        else if (action === "create" || action === "import") {
          const mode = await choose(action === "create" ? "Telegram › Create bot" : "Telegram › Import bot", [
            { id: "dedicated", label: "Dedicated", description: "One session, private chats and groups." },
            { id: "shared", label: "Shared", description: sharedDisclosure },
          ]);
          if (mode !== "dedicated" && mode !== "shared") continue;
          let account: RegisteredTelegramAccount | undefined;
          let existing = false;
          try {
            account = action === "create" ? await createBot(mode) : await importAccount("agent", undefined, undefined, mode);
          } catch (error) {
            if (!(error instanceof TelegramAlreadyRegistered)) throw error;
            account = error.account;
            existing = true;
          }
          if (account) {
            selectedBot = account.botId;
            // Managed recovery can report an existing bot or a credential requiring repair.
            existing ||= !!account.needsAttention || registered.some(bot => bot.botId === selectedBot);
            if (account.mode === "shared") await sharedMenu(account, !existing);
            else if (existing || await useBot(account)) await botMenu(account.botId);
          }
        } else {
          const lock = locks.find(l => l.name === action);
          if (lock) await recoverLock(lock);
        }
      } catch (error) { report(error); }
    } catch (error) { report(error); return; }
  }
}
