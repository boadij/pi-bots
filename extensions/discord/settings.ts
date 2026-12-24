import { randomBytes } from "node:crypto";
import { shuffleAvatar } from "../core/avatar.ts";
import { matchesBotOwner } from "../core/bot-ownership.ts";
import { Inbox } from "../core/inbox.ts";
import { ConfigError, object } from "../core/model.ts";
import type { SessionRuntime } from "../core/session.ts";
import { discordName as clean } from "../presentation.ts";
import { promptSecret, waitForPairing, type selectSettingsAction, type SettingsRow } from "../settings.ts";
import { DiscordAccounts, type DiscordAccount, type DiscordSnapshot, type DiscordVerify, type DiscordIdentity } from "./accounts.ts";
import { discordAccess, discordConversation, type DiscordConversation } from "./access.ts";
import { generateDiscordAvatar } from "./avatar.ts";
import { isDiscordSnowflake, type DiscordPolicy, type DiscordGrant } from "./model.ts";

export type Participant = { id: string; name: string; dmId: string };
export type DiscordControls = {
  verify(botId?: string): DiscordVerify;
  get(snapshot: DiscordSnapshot, path: string): Promise<unknown>;
  // Resolve only after verified READY. No challenge traffic goes to the inbox.
  challenge(snapshot: DiscordSnapshot, code: string): Promise<{
    receive(signal: AbortSignal): Promise<Participant>;
    close(): Promise<void>;
  }>;
  avatar(snapshot: DiscordSnapshot, dataUri: string): Promise<void>;
  apply(snapshot: DiscordSnapshot, active: boolean): Promise<void>;
  disconnect(snapshot: DiscordSnapshot): Promise<void>;
  resume(): Promise<void>;
};
export type DiscordLifecycle = Pick<DiscordControls, "apply" | "disconnect" | "resume">;
export type DiscordLifecycleFactory = (b: SessionRuntime, signal: AbortSignal) => DiscordLifecycle;

const label = (s: { username: string; botId: string }) => clean(s.username) + " · #" + s.botId;
const listLabel = (bot: DiscordAccount, peers: readonly DiscordAccount[]) => {
  const name = clean(bot.username);
  if (!name) return "#" + bot.botId;
  return peers.some(peer => peer.botId !== bot.botId && clean(peer.username) === name) ? label(bot) : name;
};
const modeLabel = (mode: DiscordGrant["mode"]) => mode === "all" ? "Entire conversation" : "Addressed only";
const contentWarning = "Message Content unavailable. Expect DMs and explicit mentions, not full conversations.";
const installPermissions = [6n, 10n, 11n, 15n, 16n, 38n].reduce((bits, bit) => bits | (1n << bit), 0n);

export async function discordSettings(select: typeof selectSettingsAction, b: SessionRuntime, signal: AbortSignal, controls: DiscordControls) {
  const { ctx, coordinator } = b;
  const accounts = new DiscordAccounts(coordinator.agentDir());
  const guard = () => {
    signal.throwIfAborted();
    if (!coordinator.bound(b) || b.blocked) throw new ConfigError("Session changed. Reopen /bot-config.");
  };
  const choose = async (title: string, rows: SettingsRow[], selected?: string) => {
    guard();
    const choice = await select(ctx, signal, "Discord › " + title, rows, selected);
    guard();
    return rows.some(r => r.id === choice) ? choice : undefined;
  };
  const confirm = async (title: string, detail: string) => {
    guard();
    const ok = await ctx.ui.confirm(title, detail, { signal });
    guard();
    return ok;
  };
  const get = async (s: DiscordSnapshot, path: string) => {
    guard();
    const result = await controls.get(s, path);
    guard();
    return result;
  };
  async function challenge(s: DiscordSnapshot) {
    const code = "pi-" + randomBytes(8).toString("hex");
    const listener = await controls.challenge(s, code);
    try {
      guard();
      let participant: Participant | undefined;
      const expired = await waitForPairing(ctx, signal, "Send this direct message to " + label(s) + ":\n" + code,
        async cancelled => {
          const user = await listener.receive(cancelled);
          if (!cancelled.aborted && isDiscordSnowflake(user.id) && user.id !== s.botId && isDiscordSnowflake(user.dmId)) participant = user;
        }, 120_000);
      guard();
      if (expired) ctx.ui.notify("Discord pairing expired. Try again.", "warning");
      else return participant;
    } finally { await listener.close(); }
  }

  async function guilds(s: DiscordSnapshot) {
    const result = new Map<string, string>();
    let after = "0";
    for (;;) {
      const previous = after;
      const page = await get(s, "/users/@me/guilds?limit=200&after=" + after);
      if (!Array.isArray(page)) throw new ConfigError("Unable to list Discord servers.");
      for (const guild of page) {
        if (!object(guild) || !isDiscordSnowflake(guild.id) || typeof guild.name !== "string") throw new ConfigError("Invalid Discord server list.");
        result.set(guild.id, clean(guild.name));
        if (BigInt(guild.id) > BigInt(after)) after = guild.id;
      }
      if (page.length < 200) return result;
      if (after === previous) throw new ConfigError("Incomplete Discord server list.");
    }
  }

  async function conversation(s: DiscordSnapshot, guildId: string, name: string, policy?: DiscordPolicy) {
    const list = await get(s, "/guilds/" + guildId + "/channels");
    const active = await get(s, "/guilds/" + guildId + "/threads/active");
    if (!Array.isArray(list) || !object(active) || !Array.isArray(active.threads)) throw new ConfigError("Unable to list Discord conversations.");
    const channels = new Map<string, DiscordConversation>();
    for (const item of [...list, ...active.threads]) {
      const channel = discordConversation(item, guildId);
      if (channel) channels.set(channel.channelId, channel);
    }
    const choices = [...channels.values()].filter(c => c.type !== 4).map(c => {
      const parent = c.parentId && channels.get(c.parentId);
      const group = parent && parent.parentId && channels.get(parent.parentId);
      const path = [group && group.name, parent && parent.name, c.name].filter(Boolean).join(" › ");
      const saved = policy?.channels.find(g => g.channelId === c.channelId);
      const inherited = (c.type === 10 || c.type === 11) && policy?.channels.find(g => g.channelId === c.parentId);
      return { id: c.channelId, label: clean(path), description: "#" + c.channelId,
        value: saved ? modeLabel(saved.mode) : inherited ? "Inherited: " + modeLabel(inherited.mode) : "Not followed" };
    }).sort((a, b) => a.label.localeCompare(b.label));
    if (!choices.length) ctx.ui.notify("No channels found. Check the bot’s server access.", "warning");
    const id = await choose(name, choices);
    if (!id) return;
    const channel = channels.get(id);
    if (!channel) return;
    const prior = policy?.channels.find(g => g.channelId === id);
    const title = name + " › " + clean(channel.name ?? "") + " · #" + id;
    const mode = await choose(title, [
      { id: "addressed", label: "Addressed only", description: "Eligible mentions and replies" },
      { id: "all", label: "Entire conversation", description: "Include ordinary human messages and passive peer context" },
    ], prior?.mode);
    if (!mode || mode === prior?.mode || (mode !== "addressed" && mode !== "all")) return;
    const grant = { channelId: id, guildId, mode } satisfies DiscordGrant;
    const parent = [0, 5, 15, 16].includes(channel.type);
    return { grant, detail: title + " · " + modeLabel(mode) + (parent ? "\nIncludes accessible public threads, not private threads." : "") };
  }

  async function scope(s: DiscordSnapshot, identity: DiscordIdentity, policy?: DiscordPolicy) {
    const link = "https://discord.com/oauth2/authorize?client_id=" + identity.applicationId + "&scope=bot&permissions=" + installPermissions;
    const install = () => choose("Install on the missing server\n" + link, [{ id: "refresh", label: "Refresh servers" }]);
    let servers = await guilds(s);
    let operatorId = policy?.operatorId ?? identity.ownerId;
    let user: Participant | undefined;
    if (!operatorId) {
      while (!servers.size) {
        const choice = await choose("Verify operator", [{ id: "pair", label: "Verify by direct message" }, { id: "install", label: "Server missing?" }]);
        if (choice === "pair") break;
        if (!choice || !await install()) return;
        servers = await guilds(s);
      }
      user = await challenge(s);
      if (!user) return;
      operatorId = user.id;
    }
    for (;;) {
      const operator = user ? clean(user.name) + " · #" + user.id : "#" + operatorId;
      const choice = await choose("Conversations · Operator " + operator, [
        ...(!policy?.channels.some(c => !c.guildId) ? [{ id: "dm", label: "Direct messages", value: user ? operator : "Verify by DM" }] : []),
        ...(!policy ? [{ id: "other", label: "Use a different operator", value: "Verify by DM" }] : []),
        ...Array.from(servers, ([id, name]) => ({ id, label: name, description: "Server #" + id, value: "›" })),
        { id: "install", label: "Server missing?" },
      ]);
      if (!choice) return;
      if (choice === "install") {
        if (!await install()) return;
        servers = await guilds(s);
        continue;
      }
      if (choice === "other" || (choice === "dm" && !user)) {
        if (policy && b.state?.discord?.active) {
          ctx.ui.notify("Pause Discord first so the verification DM cannot enter the session.", "warning");
          return;
        }
        user = await challenge(s);
        if (!user) return;
        if (policy && user.id !== policy.operatorId) throw new ConfigError("Pair from the configured Discord operator account.");
        operatorId = user.id;
        if (choice === "other") continue;
      }
      const selection = choice === "dm" && user ? {
        grant: { channelId: user.dmId, mode: "all" } satisfies DiscordGrant, detail: "Direct messages · #" + user.dmId,
      } : await conversation(s, choice, servers.get(choice)!, policy);
      if (!selection) continue;
      const { grant, detail } = selection;
      const access = await discordAccess(path => get(s, path), { botId: s.botId, channels: [grant] }, grant.channelId);
      if (!access || (!access.guildId && access.recipientId !== operatorId)) throw new ConfigError("Cannot verify Discord conversation access. Check membership and permissions.");
      const prior = policy?.channels.find(c => c.channelId === grant.channelId);
      const next = policy ?? { operatorId, senderIds: [], channels: [], writesEnabled: true, uploadsEnabled: false, activityEnabled: false };
      const actor = user ? clean(user.name) + " · #" + user.id : "#" + operatorId;
      if (!prior || grant.mode === "all") {
        if (!await confirm("Authorize " + label(s) + "?", "Operator: " + actor + "\n" + detail +
          (next.senderIds.length ? "\nAdditional senders: " + next.senderIds.join(", ") : "") +
          (next.writesEnabled ? "\nAllow outgoing messages and feedback." : "") + (!access.canSend ? " Native sending unavailable here." : "") +
          (next.uploadsEnabled ? "\nLocal file uploads allowed." : ""))) return;
      }
      return { ...next, channels: [...next.channels.filter(c => c.channelId !== grant.channelId), grant] };
    }
  }

  async function inspect(s: DiscordSnapshot) {
    const identity = await accounts.inspect(s, controls.verify(s.botId), signal);
    guard();
    if (!identity.messageContent) ctx.ui.notify(contentWarning, "warning");
    if (identity.externalInteractions) ctx.ui.notify("Clear the Interactions Endpoint URL in Discord Developer Portal for Gateway buttons.", "warning");
    return identity;
  }

  async function connect(s: DiscordSnapshot) {
    if (b.state?.discord && b.state.discord.config.botId !== s.botId) throw new ConfigError("Disconnect the current Discord bot before selecting another.");
    const identity = await inspect(s);
    const saved = s.configuration.policy;
    if (s.reservation && saved && !await confirm("Move " + label(s) + " here?", "Stop the previous assignment. Keep both sessions’ history and the bot’s permissions." +
      "\nOperator #" + saved.operatorId + " · Conversations: " + saved.channels.length + " · Additional senders: " + saved.senderIds.length +
      (saved.writesEnabled ? "\nOutgoing messages enabled." : "") + (saved.uploadsEnabled ? " Local file uploads allowed." : "") +
      (saved.activityEnabled ? " Session-wide activity shared." : ""))) return;
    const policy = saved ?? await scope(s, identity);
    if (!policy) return;
    guard();
    const claimed = await accounts.claimBinding(s, { sessionId: b.id, sessionFile: b.file ?? ctx.sessionManager.getSessionFile() }, policy, signal);
    guard();
    await controls.apply(claimed, true);
  }

  async function token(s?: DiscordSnapshot) {
    const secret = await promptSecret(ctx, signal, s ? "Replace Discord token · " + label(s) : "Import Discord bot token");
    guard();
    if (!secret) return;
    try {
      const identity = await accounts.importToken(secret, controls.verify(s?.botId), { replaceBotId: s?.botId, signal });
      guard();
      return accounts.bindingSnapshot(identity.botId);
    } catch {
      throw new ConfigError("Discord token not applied. Check the bot token and network. For a registered bot, pause it and use Replace token.");
    }
  }

  async function senders(s: DiscordSnapshot, p: DiscordPolicy) {
    const choice = await choose("Additional senders", [
      ...p.senderIds.map(id => ({ id, label: "Remove #" + id })), { id: "add", label: "Add a person", value: "Discord user mention or ID" },
    ]);
    if (!choice) return;
    if (choice !== "add") return { ...p, senderIds: p.senderIds.filter(id => id !== choice) };
    const input = await ctx.ui.input("Discord user mention or ID", "<@…>", { signal });
    guard();
    if (!input) return;
    const id = input.trim().replace(/^<@!?(\d+)>$/, "$1");
    if (!isDiscordSnowflake(id)) throw new ConfigError("Use a Discord user mention or user ID.");
    if (p.operatorId === id || p.senderIds.includes(id)) return;
    const user = await get(s, "/users/" + id);
    if (!object(user) || user.id !== id || user.bot || user.system || typeof user.username !== "string") throw new ConfigError("Cannot verify this Discord user.");
    if (await confirm("Allow " + clean(user.username) + " · #" + id + "?", "This person can send requests in authorized conversations for " + label(s) + ".")) {
      return { ...p, senderIds: [...p.senderIds, id] };
    }
  }

  async function edit(s: DiscordSnapshot, p: DiscordPolicy, active: boolean) {
    const switches = {
      writesEnabled: ["Outgoing messages & feedback", "Allow the bot to publish to authorized conversations."],
      uploadsEnabled: ["Send local files", "Allow local files to be sent to authorized Discord conversations when publishing is allowed."],
      activityEnabled: ["Share session activity", "Show Working in Pi during any session activity, including unrelated local and other provider work."],
    } as const;
    const keys = Object.keys(switches) as (keyof typeof switches)[];
    const status = b.discord?.status();
    const action = await choose(label(s), [
      { id: "scope", label: "Conversations", value: String(p.channels.length) + " ›",
        description: status?.restricted && status.identity?.botId === s.botId ? contentWarning : undefined },
      { id: "senders", label: "Additional senders", value: String(p.senderIds.length) + " ›", description: "Operator #" + p.operatorId },
      ...keys.map(id => ({ id, label: switches[id][0], description: switches[id][1], value: p[id] ? "Allowed" : "Blocked" })),
      { id: "avatar", label: "Generate π avatar" },
      { id: "shuffle-avatar", label: "Shuffle avatar" },
      { id: "toggle", label: active ? "Pause bot" : "Resume bot" },
      ...(!active ? [{ id: "token", label: "Replace token" }] : []),
      { id: "disconnect", label: "Disconnect bot" },
    ]);
    if (!action) return false;
    let next: DiscordPolicy | undefined;
    if (action === "scope") {
      const id = await choose("Conversations", [
        { id: "browse", label: "Browse servers", value: "Add or edit ›" },
        ...p.channels.map(c => ({ id: c.channelId, label: "Remove #" + c.channelId, value: modeLabel(c.mode) })),
      ]);
      if (id === "browse") next = await scope(s, await inspect(s), p);
      else if (id && await confirm("Remove #" + id + "?", "An accessible public thread can still inherit its parent’s reception mode.")) {
        next = { ...p, channels: p.channels.filter(c => c.channelId !== id) };
      }
    } else if (action === "senders") next = await senders(s, p);
    else if (action === "avatar" || action === "shuffle-avatar") {
      const shuffle = action === "shuffle-avatar";
      if (await confirm("Replace avatar for " + label(s) + "?", shuffle
        ? "Overwrite the current Discord profile picture with a new random generated π avatar."
        : "Overwrite the current Discord profile picture with a generated π avatar.")) {
        await controls.avatar(s, "data:image/jpeg;base64," + (shuffle ? shuffleAvatar() : generateDiscordAvatar(s.botId)).toString("base64"));
      }
    } else if (action === "toggle") {
      if (active) await coordinator.pauseBinding(b, signal, "discord");
      else await controls.resume();
    } else if (action === "disconnect") {
      if (await confirm("Disconnect " + label(s) + "?", "Stop communication. Keep the saved bot, settings and session history.")) {
        await controls.disconnect(s);
        return false;
      }
    } else if (action === "token") {
      const updated = await token(s);
      if (updated) await controls.apply(updated, false);
    } else {
      const key = keys.find(k => k === action);
      if (key && (p[key] || await confirm(switches[key][0] + "?", switches[key][1]))) next = { ...p, [key]: !p[key] };
    }
    if (next) {
      guard();
      const saved = await accounts.savePolicy(s, next, signal);
      guard();
      await controls.apply(saved, active);
    }
    return true;
  }

  async function manage() {
    const available = accounts.list().filter(a => !accounts.reservation(a.botId));
    const id = await choose("Disconnected bots", available.map(a => ({ id: a.botId, label: listLabel(a, available) })));
    if (!id) return;
    const s = accounts.bindingSnapshot(id);
    if (s.reservation) return;
    const action = await choose(label(s), [{ id: "token", label: "Replace token" }, { id: "remove", label: "Remove registration" }]);
    if (action === "token") await token(s);
    if (action === "remove" && await confirm("Remove " + label(s) + "?", "Delete the local token and permissions. Session history and the native Discord bot are kept.")) {
      await accounts.remove(s, signal);
    }
  }

  let selectedBot: string | undefined;
  try {
    for (;;) {
      guard();
      const current = b.state?.discord;
      if (current) {
        const s = accounts.bindingSnapshot(current.config.botId);
        if (matchesBotOwner(s.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: current.config.assignmentId }) && s.configuration.policy) {
          if (!await edit(s, s.configuration.policy, current.active)) return;
          continue;
        }
        const action = await choose(label(s), [{ id: "move", label: "Reconnect here" }, { id: "forget", label: "Forget stale session binding" }]);
        if (action === "move") await connect(s);
        if (action === "forget") await controls.disconnect(s);
        return;
      }
      const bots = accounts.list();
      const locks = (() => { try { return accounts.staleLocks(true); } catch { return undefined; } })();
      const rows = await Promise.all(bots.map(async a => {
        const id = a.botId;
        const reservation = () => accounts.reservation(id, { readOnly: true });
        const value = locks ? await Inbox.botAvailability(coordinator.agentDir(), "discord", id, reservation(), reservation,
          locks.some(lock => lock.name === "runtime-" + id)) : "Unknown";
        return { id, label: listLabel(a, bots), value };
      }));
      rows.sort((a, b) => Number(b.value === "Available") - Number(a.value === "Available"));
      const id = await choose("Bots", [
        ...rows,
        { id: "import", label: "Import bot", description: "Create a bot in Discord Developer Portal and enable Message Content for full reception." },
        ...(bots.some(a => !accounts.reservation(a.botId)) ? [{ id: "manage", label: "Manage disconnected bots" }] : []),
      ], selectedBot);
      if (!id) return;
      selectedBot = id;
      if (id === "manage") { await manage(); continue; }
      const s = id === "import" ? await token() : accounts.bindingSnapshot(id);
      if (s) await connect(s);
      if (b.state?.discord) return;
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("Discord settings could not be completed. Check bot access, registration and assignment in /bot-config.");
  }
}
