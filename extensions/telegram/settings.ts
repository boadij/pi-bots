import { isDeepStrictEqual } from "node:util";
import { hasTelegram, type BoundTelegramState, ConfigError } from "../core/model.ts";
import {
  conversationSince, disconnectTelegramChat, eligibleActivityChat, telegramPeerSince, updateConversationSenders,
  updateConversationReception, type TelegramConfig, type TelegramReceptionSelection, pruneTelegramMetadata,
} from "./model.ts";
import {
  TelegramAccounts, TelegramLockCleanupError, TelegramOwnershipError, matchesTelegramOwner,
  type TelegramAccount, type RegisteredTelegramAccount, type TelegramOwner,
} from "./accounts.ts";
import { TelegramError } from "./telegram.ts";
import { promptSecret, selectSettingsAction, type SettingsRow } from "../settings.ts";
import type { SessionRuntime } from "../core/session.ts";
import {
  telegramOwner, telegramLive, startTelegram, editTelegramBinding, telegramReady, assignedTelegram,
  linkTelegram, telegramDisclosure, telegramReceptionDisclosure, pairTelegram, registerManaged, unbindTelegram, removeTelegram,
  activateTelegram,
} from "./runtime.ts";
import {
  oneLine, peerLabel, receptionLabel, followedSendersLabel, telegramScopeLabel, telegramChatLabel,
  telegramSenderLabel, settingsStatus, outgoingPermissionLabel, typingScopeLabel, fileSendingLabel, peerMessagesLabel,
} from "../presentation.ts";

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
      error instanceof ConfigError || error instanceof TelegramError || error instanceof TelegramOwnershipError || error instanceof TelegramLockCleanupError ? error.message :
        "Telegram operation failed. Check the token, authorization and local ownership, then retry.", "warning");
  };
  const importAccount = async (role: TelegramAccount["role"], replacement?: TelegramAccount, title = "Telegram bot token") => {
    const token = await promptSecret(ctx, signal, replacement ? "New token for @" + replacement.username : title);
    if (!token) return;
    guard();
    const account = await accounts.importToken(token, { signal, replaceBotId: replacement?.botId, role });
    ctx.ui.notify("Verified @" + account.username + ".", "info");
    return account;
  };
  const currentBinding = (botId: string, reservation = accounts.reservation(botId)) =>
    hasTelegram(b.state) && b.state.telegram.config.botId === botId && matchesTelegramOwner(reservation, telegramOwner(b)) ? b.state : undefined;
  const sameSession = (assignment: TelegramOwner | undefined) => !!assignment && assignment.sessionId === b.id &&
    (!assignment.sessionFile || assignment.sessionFile === b.file);
  const accountStatus = (account: TelegramAccount | undefined, reservation: TelegramOwner | undefined,
    state: BoundTelegramState | undefined, held: boolean) =>
    !account ? "Token missing" : account.needsAttention ? "Token needs verification" :
      state ? held ? "Connection interrupted" : settingsStatus(b, "telegram") : sameSession(reservation) ? "Setup incomplete" :
        reservation ? "Assigned elsewhere" : held ? "In use" : "Available";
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
  const useBot = async (account: RegisteredTelegramAccount) => {
    const snapshot = accounts.bindingSnapshot(account.botId);
    const observed = snapshot.reservation;
    const current = currentBinding(account.botId, observed);
    const setup = account.managedSetup;
    if (setup && observed) throw new ConfigError("This registered bot already has an assignment. Select it from Telegram settings to manage or move it.");
    if (current) {
      if (!telegramReady(current)) await pairTelegram(b, account, "private", signal);
      return telegramReady(currentBinding(account.botId));
    }
    let reuse: BoundTelegramState | undefined;
    const previous = b.state;
    const replaces = hasTelegram(previous) && matchesTelegramOwner(accounts.reservation(previous.telegram.config.botId), telegramOwner(b));
    if (setup) {
      if (!await confirm("Connect @" + account.username + "?",
        "Your Telegram user: " + setup.creatorId + "\n\n" + telegramDisclosure +
        (replaces ? "\nThe current bot will be disconnected; its history stays here." : ""))) return;
    } else if (observed) {
      let saved: BoundTelegramState | undefined;
      try { saved = await assignedTelegram(b, account.botId, observed); }
      catch { /* The assignment may be moved, but unreadable access cannot be inherited. */ }
      if (saved && telegramReady(saved)) {
        const method = await choose("Move @" + account.username + " › Access", [
          { id: "reuse", label: "Keep previous chats & senders", description: "Confirm the previous chats and senders, then start listening." },
          { id: "pair", label: "Set up new access", description: "Do not inherit previous authorization." },
        ]);
        if (!method) return;
        if (method === "reuse") reuse = saved;
      }
      const scope = reuse ? "\nAuthorized chats: " + telegramScopeLabel(reuse.telegram.config, true) +
        Object.keys(reuse.telegram.config.conversationReception ?? {}).map(id => "\nFollowing in " + telegramChatLabel(reuse!.telegram.config, id) + ": " + followedSendersLabel(reuse!.telegram.config, id)).join("") +
        "\n" + telegramReceptionDisclosure +
        "\nPassive peer context uses fresh cutoffs and preserves existing mutes." +
        "\nAuthorized senders: " + telegramScopeLabel(reuse.telegram.config, false) +
        "\nOutgoing messages & feedback: " + outgoingPermissionLabel(reuse.telegram.config.writesEnabled) : "\nConnect and confirm a private chat again.";
      if (!await confirm(sameSession(observed) ? "Finish setup for @" + account.username + "?" :
        "Move @" + account.username + " to this session?", "Previous assignment: " +
        oneLine(observed.sessionFile ?? observed.sessionId) + ". Telegram communication will switch to this session. The previous session can continue running; its history stays there. Already-submitted requests may still complete. New requests use a fresh reception cutoff." +
        (replaces ? " This session's previous binding will stop." : "") + scope)) return;
    } else if (replaces && !await confirm("Use @" + account.username + " for this session?",
      "Replace the current binding; its inbox and reply history stay here. Connect a chat to start listening.")) return;
    guard();
    if (hasTelegram(b.state) && matchesTelegramOwner(accounts.reservation(b.state.telegram.config.botId), telegramOwner(b)) &&
        !await unbindTelegram(b, signal)) throw new ConfigError("Could not disconnect the current bot. Reopen settings and retry.");
    guard();
    // A direct replacement keeps the current write policy; explicit removal clears it.
    if (await linkTelegram(b, account, signal, previous?.telegram?.config.writesEnabled ?? true, snapshot, reuse, setup)) {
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
          id: account.botId, label: "@" + account.username, value: managerStatus(account) + " ›",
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
      const action = await choose("Creation account @" + manager.username, [
        { id: "replace", label: "Replace bot token" },
        ...(!manager.managerCreatorId && !manager.needsAttention ? [{ id: "pair", label: "Verify account ownership" }] : []),
        { id: "remove", label: "Remove creation account" },
      ]);
      if (action === "replace") await importAccount("manager", manager);
      if (action === "pair") await pairTelegram(b, manager, "private", signal);
      if (action === "remove" && await confirm("Remove creation account?", "Remove its local token only; existing bots stay registered.")) accounts.remove(manager.botId);
    }
  };
  const createBot = async (): Promise<RegisteredTelegramAccount | undefined> => {
    const manual = { id: "manual", label: "Create with BotFather", description: "Create a bot and paste its token." };
    const botFather = () => importAccount("agent", undefined, "Open https://t.me/BotFather and use /newbot.\nPaste the new bot token:");
    let retry = false;
    for (;;) {
      const managers = accounts.list().filter(account => account.role === "manager");
      const verified = managers.filter(account => account.managerCreatorId && !account.needsAttention);
      if (retry || !verified.length) {
        const method = await choose(retry ? "Telegram › Bot creation failed" : "Telegram › Create new bot", [
          { id: "managed", label: retry ? "Retry in Telegram" : "Create directly in Telegram",
            description: managers.length ? "Verify or repair a bot creation account." : "Set up a reusable bot creation account." },
          manual,
        ]);
        if (method === "manual") return botFather();
        if (method !== "managed") return;
      }
      let manager: TelegramAccount | undefined = verified[0] ?? managers[0];
      if (managers.length > 1) {
        const id = await choose("Select bot creation account", managers.map(account => ({ id: account.botId, label: "@" + account.username,
          value: managerStatus(account) })), manager.botId);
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
        const registered = await registerManaged(b, manager, signal);
        // A recovered event still requires approval of the exact account and creator in useBot.
        return registered?.managedSetup && !registered.needsAttention ? registered : undefined;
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
  const saveAccess = async (change: (config: TelegramConfig) => TelegramConfig) => {
    try {
      if (!await editTelegramBinding(b, latest => ({ ...latest, telegram: { ...latest.telegram,
        config: change(latest.telegram.config) } }), signal)) throw new ConfigError("Access changed or could not be saved. Reopen settings.");
      b.coordinator.schedulePump(b);
    } finally { if (!signal.aborted && b.state?.telegram?.active) startTelegram(b); }
  };
  const reception = async (config: TelegramConfig, id: string) => {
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
      if (latest.assignmentId !== config.assignmentId || latest.chats[id] !== config.chats[id] ||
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
  const following = async (config: TelegramConfig, id: string) => {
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
      if (latest.assignmentId !== config.assignmentId || latest.chats[id] !== config.chats[id] ||
          !isDeepStrictEqual(latest.conversationReception?.[id], previous) ||
          ids.some(sender => latest.senders[sender] !== config.senders[sender])) {
        throw new ConfigError("Group reception changed; reopen settings.");
      }
      return { ...latest, conversationReception: { ...latest.conversationReception,
        [id]: updateConversationSenders(previous, ids, new Date().toISOString()) } };
    });
  };
  const typingScope = async (config: TelegramConfig) => {
    const { botId, assignmentId, activityChatId } = config;
    const chats = Object.keys(config.chats).filter(id => eligibleActivityChat(config, id));
    const selected = await choose("Typing indicator scope", [
      { id: "off", label: "Request chats only", description: chats.length ? "Show typing in the chat or topic whose direct request Pi is processing." : "Connect an allowed private chat to show activity for the entire session." },
      ...chats.map(id => ({ id, label: "Entire session: " + telegramChatLabel(config, id), description: "Also show typing in " + telegramChatLabel(config, id) + " for work started in GitHub or the Pi terminal." })),
    ], activityChatId ?? "off");
    if (!selected || selected === (activityChatId ?? "off")) return;
    if (selected !== "off" && !await confirm("Show typing for the entire session in " + telegramChatLabel(config, selected) + "?", telegramChatLabel(config, selected) +
      " will see typing whenever this Pi session is working, including work started elsewhere. Request chats still show typing for their own direct requests.")) return;
    await saveAccess(latest => {
      if (latest.botId !== botId || latest.assignmentId !== assignmentId || latest.activityChatId !== activityChatId ||
          (selected !== "off" && !eligibleActivityChat(latest, selected))) throw new ConfigError("Telegram binding changed; reopen settings.");
      const next = { ...latest };
      if (selected === "off") delete next.activityChatId;
      else next.activityChatId = selected;
      return next;
    });
  };
  const removeAccess = async (config: TelegramConfig, item: string, chats: boolean) => {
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
    if (chats && hasTelegram(b.state) && !Object.hasOwn(b.state.telegram.config.chats, item)) {
      b.telegram.feedbackProblems?.delete(item);
      b.telegram.unsupported?.delete(item);
    }
    return true;
  };
  const access = async (account: TelegramAccount, chats: boolean) => {
    let selected: string | undefined;
    const title = "Telegram › @" + account.username + (chats ? " › Connected chats" : " › Allowed senders");
    const privateRow: SettingsRow = { id: "private", label: "Connect private chat & sender",
      description: "Verify the person in Telegram and authorize both their private chat and incoming requests. Bot: https://t.me/" + account.username };
    const label = (config: TelegramConfig, id: string) => chats ? telegramChatLabel(config, id, false) : telegramSenderLabel(config, id, false);
    for (;;) {
      const state = currentBinding(account.botId);
      if (!state) return;
      const config = state.telegram.config;
      const entries = Object.keys(chats ? config.chats : config.senders);
      const names = entries.map(id => label(config, id));
      const item = await choose(title, [
        ...entries.map((id, index) => {
          const kind = chats ? id.startsWith("-") ? config.metadata?.chats[id]?.isForum ? "Forum" : "Group" : "Private chat" : "";
          const duplicate = names.filter(name => name === names[index]).length > 1;
          return { id, label: names[index], value: [kind, duplicate ? id : "", "›"].filter(Boolean).join(" "),
            description: (chats ? "Manage this chat." : "Manage this sender’s request authorization.") + " Telegram ID: " + id };
        }),
        chats ? { id: "connect", label: "Connect new chat", value: "›", description: "Connect a private chat, add the bot to a group or recover a missed group connection." } : privateRow,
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
        const config = currentBinding(account.botId)?.telegram.config;
        if (!config || !Object.hasOwn(chats ? config.chats : config.senders, item)) break;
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
        if (action === "reception") await reception(config, item);
        if (action === "follow") await following(config, item);
        if (action === "peers") {
          const enable = telegramPeerSince(config, item) === undefined;
          await saveAccess(latest => {
            if (!Object.hasOwn(latest.chats, item)) throw new ConfigError("Group changed; reopen settings.");
            return { ...latest, peerReception: { ...latest.peerReception, chats: { ...latest.peerReception?.chats,
              [item]: enable ? new Date().toISOString() : false } } };
          });
        }
        if (action === "remove" && await removeAccess(config, item, chats)) break;
      }
    }
  };
  const botMenu = async (botId: string) => {
    let outgoing = false;
    let selected: string | undefined;
    for (;;) {
      guard();
      let account: TelegramAccount | undefined;
      try { account = accounts.list().find(a => a.botId === botId && a.role === "agent"); }
      catch { /* Keep assignment repair available without a readable token. */ }
      const name = account ? "@" + account.username : "Bot " + botId;
      const reservation = accounts.reservation(botId);
      let removal: ReturnType<TelegramAccounts["removalSnapshot"]> | undefined;
      try { removal = accounts.removalSnapshot(botId); } catch { /* Invalid storage remains fail-closed. */ }
      const state = currentBinding(botId, reservation);
      const lock = accounts.staleLocks().find(l => l.name === "runtime-" + botId);
      const blocked = !!lock && !(state && b.telegram.run);
      const moved = hasTelegram(b.state) && b.state.telegram.config.botId === botId && !state;
      const title = "Telegram › " + name + " · " + accountStatus(account, reservation, state, blocked);
      const rows: SettingsRow[] = [];
      if (outgoing && (blocked || !state?.telegram.activatedAt || !account || account.needsAttention)) {
        outgoing = false;
        selected = undefined;
      }
      if (outgoing && state) {
        const config = state.telegram.config;
        rows.push(
          { id: "writes", label: "Send messages & feedback", value: outgoingPermissionLabel(config.writesEnabled),
            description: config.writesEnabled ? "Block messages, replies, 👀 reactions, typing and uploads. Keep receiving requests and retain typing and file settings." :
              "Allow messages, replies, 👀 delivery reactions and typing. Receiving requests is unchanged." },
          { id: "activity", label: "Typing indicator scope", value: typingScopeLabel(config),
            description: "Show typing for direct requests, optionally also for the entire session in one private chat. Requires outgoing messages & feedback." },
          { id: "uploads", label: "Send local files", value: fileSendingLabel(config),
            description: config.uploadsEnabled ? "Revoke file sending only. Text messages, replies and feedback do not change." :
              "Permit sending readable local files, including outside the workspace. Requires outgoing messages & feedback." },
        );
      } else if (blocked && state && account && !account.needsAttention) {
        rows.push({ id: "retry-held", label: state.telegram.activatedAt ? "Retry connection" : "Finish setup",
          description: "Restore communication in this session." });
      } else if (blocked && (!reservation || !account || account.needsAttention)) {
        rows.push({ id: "recover", label: "Release bot lock", description: "Only if the owning operation has stopped." });
      } else if (state && account && !account.needsAttention) {
        if (!state.telegram.activatedAt) rows.push({ id: "finish", label: "Finish setup", description: "Connect a private chat and start listening." });
        else {
          rows.push({ id: "chats", label: "Connected chats", value: Object.keys(state.telegram.config.chats).length + " ›", description: "Manage private chats, groups and topic settings." },
            { id: "senders", label: "Allowed senders", value: Object.keys(state.telegram.config.senders).length + " ›", description: "Choose who can send requests to this bot." },
            { id: "outgoing", label: "Outgoing messages & feedback", value: "›",
              description: "Manage messages, delivery reactions, typing and local file permissions." });
          if (state.telegram.active && !b.telegram.run && telegramReady(state)) rows.push({ id: "retry", label: "Retry connection" });
          if (state.telegram.active || telegramReady(state)) rows.push({ id: "lifecycle", label: state.telegram.active ? "Pause communication" : "Resume communication", description: "Control receiving and sending through this bot; keep configuration and history." });
        }
        if (!lock) rows.push({ id: "replace", label: "Replace bot token", description: "Verify a new token for this same Telegram bot." });
        rows.push({ id: "disconnect", label: "Disconnect from session", description: "Stop listening; keep the registered bot and history." },
          { id: "remove", label: "Remove from Pi Bots", description: "Disconnect and remove the local token, not the Telegram bot or history." });
      } else if (account && !account.needsAttention) {
        rows.push({ id: "use", label: sameSession(reservation) ? "Finish setup" : reservation ? "Move to this session" : "Connect to this session",
          description: reservation ? "The previous session keeps its history." : undefined });
      }
      if (reservation && !state) rows.push({ id: "assignment", label: "Show assigned session", value: oneLine(reservation.sessionId), description: "Show the full session path." });
      if (!blocked && (!state || !account || account.needsAttention)) {
        if (account && !lock) rows.push({ id: "replace", label: "Replace bot token" });
        if (state) rows.push({ id: "disconnect", label: "Disconnect from session", description: "Stop listening; keep the registered bot and history." });
        if (!account && reservation && !state) rows.push({ id: "repair", label: "Recover incomplete connection" });
      }
      if (moved && !sameSession(reservation)) rows.push({ id: "disconnect", label: "Remove old session connection", description: "Remove only this session's old connection." });
      if (!blocked && (!state || !account || account.needsAttention)) rows.push({ id: "remove", label: "Remove from Pi Bots", description: "Remove the local token, not the Telegram bot or history." });
      const action = await choose(outgoing ? title + " › Outgoing messages & feedback" : title, rows, selected);
      if (!action) {
        if (outgoing) { outgoing = false; selected = "outgoing"; continue; }
        return;
      }
      if (action === "outgoing") { outgoing = true; selected = undefined; continue; }
      selected = action;
      try {
        if (action === "recover" && lock) await recoverLock(lock);
        if (action === "retry-held" && lock && state && account &&
            await confirm("Restore @" + account.username + " in this session?", "Close the previous connection and retry. Already-submitted requests may still complete.")) {
          if (!await b.coordinator.claimWriter(b) || b.telegram.run || !currentBinding(botId)) throw new ConfigError("Connection changed. Reopen settings.");
          accounts.recoverLock(lock, { sessionId: b.id, sessionFile: b.file, assignmentId: state.telegram.config.assignmentId });
          if (telegramReady(state)) await activateTelegram(b, signal);
          else await pair(account, "private");
        }
        if (action === "assignment" && reservation) ctx.ui.notify("Assigned session: " + oneLine(reservation.sessionFile ?? reservation.sessionId), "info");
        if (action === "use" && account && !await useBot(account)) return;
        if (action === "finish" && account) {
          await pair(account, "private");
          if (!telegramReady(currentBinding(botId))) return;
        }
        if (action === "chats" || action === "senders") { if (account) await access(account, action === "chats"); }
        if (action === "lifecycle" || action === "retry") {
          if (action === "lifecycle" && state?.telegram.active) await b.coordinator.pauseBinding(b, signal, "telegram");
          else await activateTelegram(b, signal);
        }
        if (action === "activity" && state) await typingScope(state.telegram.config);
        if (action === "uploads" && state) {
          const { assignmentId, uploadsEnabled } = state.telegram.config;
          const enable = !uploadsEnabled;
          if (!enable || await confirm("Enable sending local files for " + name + "?",
            "Allow bot_send to read local files with process permissions and send raw bytes to Telegram, including files outside the workspace. " +
            "Pi profile and session data are excluded except for verified attachments received in this session.\n" +
            "Restrictions on Pi’s read tool do not apply. Enable only if host policy explicitly permits these reads and uploads.")) {
            await saveAccess(latest => {
              if (latest.botId !== botId || latest.assignmentId !== assignmentId || latest.uploadsEnabled !== uploadsEnabled) {
                throw new ConfigError("Telegram binding changed; reopen settings.");
              }
              const config = { ...latest };
              if (enable) config.uploadsEnabled = true;
              else delete config.uploadsEnabled;
              return config;
            });
          }
        }
        if (action === "writes" && state) {
          const writesEnabled = !state.telegram.config.writesEnabled;
          if (!writesEnabled || await confirm("Enable outgoing messages & feedback?", "Controls new messages, replies, 👀 delivery reactions and typing. Local file sending also requires this permission. Receiving requests does not change; typing scope and file permission are retained.")) {
            try { await editTelegramBinding(b, latest => ({ ...latest, telegram: { ...latest.telegram, config: { ...latest.telegram.config, writesEnabled } } }), signal); }
            finally { if (!signal.aborted && b.state?.telegram?.active) startTelegram(b); }
          }
        }
        if (action === "replace" && account && await importAccount("agent", account)) {
          if (currentBinding(botId)?.telegram.active) startTelegram(b);
        }
        if (action === "disconnect" && await confirm(moved ? "Clear old connection?" : "Disconnect " + name + " from this session?",
          moved ? "Clear only this session's obsolete binding. The bot's new owner and this session's history are unchanged." :
            "Stop listening and retain this session's history. The bot itself stays registered.")) {
          if (!await unbindTelegram(b, signal)) throw new ConfigError("Could not disconnect the bot. Reopen settings and retry.");
          return;
        }
        if (action === "remove") {
          if (!removal) throw new ConfigError("Cannot verify the local registration. Check storage before retrying.");
          const assignment = removal.reservation;
          const elsewhere = assignment && !sameSession(assignment);
          if (await confirm("Remove " + name + " from Pi Bots?", (elsewhere ?
            "Disconnect the bot from " + oneLine(assignment.sessionFile ?? assignment.sessionId) + ". " :
            state ? "Stop listening and disconnect from this session. " : "") + "Remove the local token; the Telegram bot and history stay intact.")) {
            if (!await removeTelegram(b, botId, removal, signal)) throw new ConfigError("Removal was not completed. Reopen settings and retry.");
            ctx.ui.notify("Removed " + name + " from Pi Bots.", "info");
            return;
          }
        }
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
      let registered: TelegramAccount[] = [];
      try { registered = accounts.list().filter(account => account.role === "agent"); }
      catch (error) { report(error); }
      const reservations = accounts.reservations();
      const locks = accounts.staleLocks();
      const ids = [...new Set([...registered.map(account => account.botId), ...reservations.map(r => r.botId),
        ...(hasTelegram(b.state) ? [b.state.telegram.config.botId] : [])])];
      const rows = ids.map(botId => {
        const account = registered.find(a => a.botId === botId);
        const reservation = reservations.find(r => r.botId === botId)?.reservation;
        const state = currentBinding(botId, reservation);
        const held = locks.some(l => l.name === "runtime-" + botId) && !(state && b.telegram.run);
        return { id: botId, label: account ? "@" + account.username : "Bot " + botId,
          value: accountStatus(account, reservation, state, held) + " ›" };
      });
      const action = await choose("Pi Bots settings › Telegram · Changes apply immediately", [
        ...rows, { id: "create", label: "Create new bot" },
        { id: "import", label: "Import existing bot", description: "Register a bot using its token, then connect it to this session." },
        { id: "creation-accounts", label: "Bot creation accounts", value: "›", description: "Manage accounts used to create bots, not to send agent messages." },
        ...locks.filter(l => l.name === "registry.lock" || l.name === "management.lock").map(l => ({
          id: l.name, label: l.name === "registry.lock" ? "Release registry lock" : "Release bot creation lock",
        })),
      ], selectedBot ?? (hasTelegram(b.state) ? b.state.telegram.config.botId : ids.length ? undefined : "create"));
      if (!action) return;
      selectedBot = action;
      try {
        if (ids.includes(action)) await botMenu(action);
        else if (action === "creation-accounts") await creationAccounts();
        else if (action === "create" || action === "import") {
          const account = action === "create" ? await createBot() : await importAccount("agent");
          if (account) {
            selectedBot = account.botId;
            if (await useBot(account)) await botMenu(account.botId);
          }
        } else {
          const lock = locks.find(l => l.name === action);
          if (lock) await recoverLock(lock);
        }
      } catch (error) { report(error); }
    } catch (error) { report(error); return; }
  }
}
