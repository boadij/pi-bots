import { suggestBotName } from "../core/bot-name.ts";
import { BotStorageError, matchesBotOwner } from "../core/bot-ownership.ts";
import { Inbox } from "../core/inbox.ts";
import { ConfigError } from "../core/model.ts";
import type { SessionCoordinator, SessionRuntime } from "../core/session.ts";
import { oneLine, slackBotLabel } from "../presentation.ts";
import { promptSecret, promptText, waitForPairing, type selectSettingsAction, type SettingsRow } from "../settings.ts";
import { SlackAccounts, type SlackSnapshot } from "./accounts.ts";
import { isSlackAppId, isSlackUserId, slackAccountKey, type SlackPolicy } from "./model.ts";
import { SlackProvision, slackManagerManifest, type SlackIntent } from "./provision.ts";

export type SlackControls = ReturnType<SessionCoordinator["slackControls"]>;
const clean = (name: string) => oneLine(name).replace(/\p{Bidi_Control}/gu, "");
const link = (team: string, channel: string) => "https://app.slack.com/client/" + team + "/" + channel;
const switches = {
  writesEnabled: ["Outgoing messages & feedback", "Allow publishing in authorized Slack conversations."],
  uploadsEnabled: ["Send local files", "Allow local file uploads when outgoing messages are enabled."],
  activityEnabled: ["Share activity", "Allow Slack working status while handling requests."],
} as const;
const keys = Object.keys(switches) as (keyof typeof switches)[];

export async function slackSettings(select: typeof selectSettingsAction, b: SessionRuntime, signal: AbortSignal, controls: SlackControls) {
  const { ctx, coordinator } = b;
  const dir = coordinator.agentDir();
  const accounts = new SlackAccounts(dir);
  const provision = new SlackProvision(dir, accounts);
  const guard = () => {
    signal.throwIfAborted();
    if (!coordinator.bound(b) || b.blocked) throw new ConfigError("Session changed. Reopen /bot-config.");
  };
  const label = (s: SlackSnapshot) => slackBotLabel(b, s) + " · " + s.teamId + " / " + s.appId;
  async function choose(title: string, rows: SettingsRow[], selected?: string) {
    guard();
    const id = await select(ctx, signal, "Slack › " + title, rows, selected);
    guard();
    return rows.find(row => row.id === id)?.id;
  }
  async function confirm(title: string, detail: string) {
    guard();
    const ok = await ctx.ui.confirm(title, detail, { signal });
    guard();
    return ok;
  }
  async function input(title: string) {
    guard();
    const value = await ctx.ui.input(title, undefined, { signal });
    guard();
    return value?.trim();
  }
  async function secret(title: string) {
    guard();
    const value = await promptSecret(ctx, signal, title);
    guard();
    return value?.trim();
  }
  async function workspaceManager() {
    const { manager } = provision.status();
    if (manager) {
      const target = manager.teamId + " · " + manager.userId;
      const action = await choose("Workspace manager · " + target, [
        { id: "replace", label: "Replace manager token", description: "Restore or update access for this workspace and user." },
        { id: "forget", label: "Forget manager token", description: "Remove the saved token from this Pi profile." },
      ]);
      if (!action) return;
      if (action === "forget") {
        if (!await confirm("Forget manager token for " + target + "?", "Remove only the manager token from this Pi profile. No Slack apps or tokens will be revoked. Existing bots and assignments stay unchanged. Replace the token to manage apps again.")) return;
        await provision.forget(signal);
        guard();
        ctx.ui.notify("Manager token removed from this Pi profile. Existing bots are unchanged.", "info");
        return;
      }
    } else if (!await choose("Create a manager at https://api.slack.com/apps", [{ id: "ready", label: "Verify workspace manager",
      description: "Enable manager support and install with User Token Scopes: " + slackManagerManifest.oauth_config.scopes.user.join(", ") }])) return;
    const token = await secret("Slack manager user token (xoxp) · " + (manager ? manager.teamId + " · Replace in Pi profile" : "Verify before saving"));
    if (!token) return;
    const saved = await provision.configure(manager, token, ({ teamId, userId, name, url }) => {
      const workspace = clean(name).trim(), address = clean(url).trim();
      if (!workspace || !address) throw new ConfigError("Slack did not identify the workspace name and URL.");
      return confirm(manager ? "Replace manager token in Pi profile?" : "Save manager token in Pi profile?", "Workspace: " + workspace + "\nURL: " + address +
        "\nWorkspace ID: " + teamId + "\nOperator: " + userId);
    }, signal);
    if (!saved) return;
    guard();
    ctx.ui.notify("Manager verified and token saved in this Pi profile. Slack checks manager eligibility on creation.", "info");
  }

  async function recover(team: string, pending: SlackIntent) {
    const deleting = pending.phase === "deleting";
    const register = pending.phase === "install" || pending.phase === "register";
    const target = clean(pending.name) + " · " + team + (pending.appId ? " / " + pending.appId : "");
    const inspect = pending.phase === "approval" ? "After admin approval: https://api.slack.com/apps/" + pending.appId + "/oauth" :
      "Check the outcome at https://api.slack.com/apps";
    const action = await choose(target + " · " + inspect, [
      deleting ? { id: "retained", label: "App still exists", description: "Keep registration. Do not retry deletion." } :
        { id: "recover", label: register ? "Resume registration" : "Resume installation", description: register ?
          "Use saved credentials. If missing, verify installation and import this app’s tokens first." : "Verify the existing app; never create another." },
      ...(register ? [{ id: "import", label: "Import this app’s tokens", value: pending.appId }] : []),
      { id: "gone", label: "Confirmed app absent" },
    ]);
    if (!action) return;
    if (action === "import" && pending.appId) {
      if (await credentials(undefined, { teamId: team, appId: pending.appId })) ctx.ui.notify("Tokens verified. Resume registration.", "info");
      return;
    }
    if (action !== "recover") {
      const retained = action === "retained";
      if (await confirm(retained ? "Verified app still exists?" : "Verified app is absent?", target +
        (deleting && !retained ? "\nRemove local credentials and permissions." : "\nClear pending operation only. No Slack changes."))) {
        await provision.resolve(pending, signal, retained);
      }
      return;
    }
    const app = pending.appId ?? await input("Existing managed Slack app ID for " + target);
    if (!app) return;
    if (!isSlackAppId(app)) throw new ConfigError("Use the existing Slack application ID beginning with A.");
    return provision.recover(pending, signal, app);
  }

  async function removeApp(team: string, managed: string[]) {
    const bots = accounts.list().filter(a => a.teamId === team);
    const app = await choose("Delete managed app · " + team, managed.map(id => {
      const bot = bots.find(a => a.appId === id);
      return { id, label: bot ? clean(bot.name) : "No local registration", value: id };
    }));
    if (!app) return;
    if (accounts.reservation(slackAccountKey({ teamId: team, appId: app }))) throw new ConfigError("Disconnect this bot first.");
    if (!await confirm("Permanently delete Slack app " + app + "?", "Workspace " + team + " · Delete the native app for everyone and remove local credentials and permissions. This cannot be undone.")) return;
    await provision.delete(app, signal);
  }

  async function credentials(replace?: SlackSnapshot, expected?: { teamId: string; appId: string }) {
    const bot = await secret("Slack bot token (xoxb)" + (replace ? " · " + label(replace) : ""));
    if (!bot) return;
    const app = await secret("Slack app-level token (xapp) · connections:write");
    if (!app) return;
    const account = await accounts.importTokens(bot, app, { signal, replace, expected, fence: guard });
    guard();
    return accounts.bindingSnapshot(slackAccountKey(account));
  }

  async function challenge(s: SlackSnapshot) {
    let show!: (code: string) => void;
    const ready = new Promise<string>(resolve => { show = resolve; });
    const stop = new AbortController();
    const pairing = accounts.pair(s, show, AbortSignal.any([signal, stop.signal]));
    try {
      const code = await Promise.race([ready, pairing]);
      guard();
      if (typeof code !== "string") return;
      let policy: SlackPolicy | undefined;
      const expired = await waitForPairing(ctx, signal, "DM " + label(s) + " in Slack Messages:\nhttps://slack.com/app_redirect?app=" +
        s.appId + "&team=" + s.teamId + "\n" + code, async cancelled => {
        cancelled.addEventListener("abort", () => stop.abort(cancelled.reason), { once: true });
        if (cancelled.aborted) stop.abort(cancelled.reason);
        const candidate = await pairing;
        if (!cancelled.aborted) policy = candidate;
      }, 120_000);
      guard();
      if (expired) ctx.ui.notify("Slack pairing expired. Select the bot to try again.", "warning");
      else return policy;
    } finally {
      stop.abort();
      await pairing.catch(() => undefined);
    }
  }

  async function connect(s: SlackSnapshot) {
    const { manager, managed, pending } = provision.status();
    if (manager?.teamId === s.teamId && pending?.appId === s.appId) throw new ConfigError("Resolve this app’s pending operation before connecting.");
    const saved = s.configuration.policy;
    if (saved) await accounts.inspect(s, signal);
    guard();
    const policy = saved ?? (manager?.teamId === s.teamId && managed.includes(s.appId) ?
      await accounts.pair(s, manager.userId, signal) : await challenge(s));
    if (!policy) return;
    const detail = (s.reservation ? "Stop the previous assignment. Keep both sessions’ history.\n" : "") +
      "Operator: " + policy.operatorId + (policy.senderIds.length ? " · Additional senders: " + policy.senderIds.join(", ") : "") +
      "\nConversations: " + (policy.channels.map(c => c.channelId + " (" + c.mode + ")").join(", ") || "none") +
      "\nAllowed: " + (keys.filter(key => policy[key]).map(key => switches[key][0]).join(", ") || "receive only");
    if (!await confirm((s.reservation ? "Move " : "Connect ") + label(s) + " here?", detail)) return;
    const claimed = await accounts.claimBinding(s, { sessionId: b.id, sessionFile: b.file ?? ctx.sessionManager.getSessionFile() }, policy, signal);
    guard();
    await controls.apply(claimed, true);
    guard();
    const dm = policy.channels.find(c => c.channelId.startsWith("D"));
    if (dm) ctx.ui.notify("Slack Messages · " + link(s.teamId, dm.channelId), "info");
  }

  async function browse(s: SlackSnapshot) {
    const cursors = [""];
    for (;;) {
      guard();
      const { channels, next } = await accounts.listChannels(s, cursors.at(-1)!, signal);
      const more = next && !cursors.includes(next);
      if (!channels.length && !more && cursors.length === 1) throw new ConfigError("No available Slack channels. Invite the bot to a channel and try again.");
      const id = await choose("Channels · " + s.teamId, [
        ...channels.map(c => ({ id: c.id, label: c.id.startsWith("D") ? c.name : "#" + clean(c.name),
          value: c.join ? "Join" : c.private ? "Private" : "Joined", description: c.id })),
        ...(more ? [{ id: "next", label: "Next page" }] : []),
        ...(cursors.length > 1 ? [{ id: "back", label: "Previous page" }] : []),
      ]);
      if (id === "next" && next) cursors.push(next);
      else if (id === "back") cursors.pop();
      else return channels.find(c => c.id === id);
    }
  }

  async function conversations(s: SlackSnapshot, p: SlackPolicy): Promise<SlackPolicy | undefined> {
    const id = await choose("Conversations", [
      ...p.channels.map(c => ({ id: c.channelId, label: c.channelId, value: c.channelId.startsWith("D") ? "Operator DM" : c.mode,
        description: link(s.teamId, c.channelId) })),
      { id: "add", label: "Add conversation", description: "Browse Slack channels. Invite the bot to private channels first." },
    ]);
    if (!id) return;
    const selected = id === "add" ? await browse(s) : undefined;
    const channelId = id === "add" ? selected?.id : id;
    if (!channelId) return;
    const prior = p.channels.find(c => c.channelId === channelId);
    const dm = channelId.startsWith("D");
    const title = selected && !dm ? "#" + clean(selected.name) + " · " + channelId : link(s.teamId, channelId);
    const mode = await choose(title, [
      { id: "addressed", label: dm ? "Operator DM" : "Addressed only" },
      ...(!dm ? [{ id: "all", label: "Entire conversation", description: "Include ordinary eligible messages and passive peer context." }] : []),
      ...(prior ? [{ id: "remove", label: "Remove conversation" }] : []),
    ], prior?.mode);
    if (!mode || (mode === prior?.mode && !selected?.join)) return;
    const channels = p.channels.filter(c => c.channelId !== channelId);
    if (mode === "remove") return { ...p, channels };
    if (mode !== "addressed" && mode !== "all") return;
    const question = (selected?.join ? "Join and authorize " : "Authorize ") + (selected ? title : channelId) + " for " + label(s) + "?";
    if (!await confirm(question, (mode === "all" ? "Entire conversation" : dm ? "Operator DM" : "Addressed only") +
      " · Senders: " + [p.operatorId, ...p.senderIds].join(", ") + (p.writesEnabled ? "\nOutgoing messages enabled." : "") +
      (p.uploadsEnabled ? " Local file uploads allowed." : ""))) return;
    if (selected?.join) {
      const receiver = b.slack;
      await accounts.joinPublic(s, channelId, signal, () => {
        guard();
        const config = b.state?.slack?.config;
        return !!config && slackAccountKey(config) === slackAccountKey(s) && config.assignmentId === s.reservation?.assignmentId &&
          config.policyRevision === s.configuration.revision && config.credentialGeneration === s.generation &&
          (!s.lock || (b.slack === receiver && !!receiver?.live()));
      });
      if (mode === prior?.mode) return;
    }
    return { ...p, channels: [...channels, { channelId, mode }] };
  }

  async function senders(s: SlackSnapshot, p: SlackPolicy) {
    const action = await choose("Additional senders", [
      ...p.senderIds.map(id => ({ id, label: "Remove " + id })), { id: "add", label: "Add person by Slack member ID" },
    ]);
    if (!action) return;
    if (action !== "add") return { ...p, senderIds: p.senderIds.filter(id => id !== action) };
    const id = await input("Slack member ID · " + s.teamId);
    if (!id) return;
    if (!isSlackUserId(id)) throw new ConfigError("Use a Slack member ID beginning with U or W.");
    if (id !== p.operatorId && !p.senderIds.includes(id) && await confirm("Allow " + id + "?", "Allow requests in authorized channels for " + label(s) + ".")) {
      return { ...p, senderIds: [...p.senderIds, id] };
    }
  }

  async function edit(s: SlackSnapshot, p: SlackPolicy, active: boolean) {
    const action = await choose(label(s), [
      { id: "scope", label: "Conversations", value: p.channels.length + " ›" },
      { id: "senders", label: "Additional senders", value: p.senderIds.length + " ›", description: "Operator " + p.operatorId },
      ...keys.map(id => ({ id, label: switches[id][0], description: switches[id][1], value: p[id] ? "Allowed" : "Blocked" })),
      { id: "toggle", label: active ? "Pause bot" : "Resume bot" },
      ...(!active ? [{ id: "tokens", label: "Replace tokens" }] : []),
      { id: "disconnect", label: "Disconnect bot" },
      { id: "manager", label: "Workspace manager" },
    ]);
    if (!action) return false;
    let next: SlackPolicy | undefined;
    if (action === "manager") await workspaceManager();
    else if (action === "scope") next = await conversations(s, p);
    else if (action === "senders") next = await senders(s, p);
    else if (action === "toggle") {
      if (active) await coordinator.pauseBinding(b, signal, "slack");
      else await controls.resume();
    } else if (action === "tokens") {
      const updated = await credentials(s);
      if (updated) await controls.apply(updated, false);
    } else if (action === "disconnect") {
      if (await confirm("Disconnect " + label(s) + "?", "Stop communication. Keep the bot, settings and session history.")) {
        await controls.disconnect(s);
        return false;
      }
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

  async function create(team: string) {
    guard();
    const name = await promptText(ctx, signal, "New Slack app · " + team + " · Message, file and reaction access\nBot name (1–35 characters)",
      suggestBotName(" - ").displayName, "Create and install");
    guard();
    if (!name) return;
    if (name.length > 35 || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(name)) throw new ConfigError("Use a printable Slack name of up to 35 characters.");
    return provision.create(name, signal);
  }

  let selectedBot: string | undefined;
  try {
    for (;;) {
      guard();
      const current = b.state?.slack;
      const bots = accounts.list();
      if (current) {
        const key = slackAccountKey(current.config);
        if (!bots.some(a => slackAccountKey(a) === key)) {
          if (accounts.reservation(key)) throw new ConfigError("Slack registration missing but still assigned. Check ownership before continuing.");
          if (await choose(key, [{ id: "forget", label: "Forget stale session binding", description: "Registration removed. Keep session history." }])) {
            await controls.disconnect(undefined);
          }
          return;
        }
        const s = accounts.bindingSnapshot(key);
        if (matchesBotOwner(s.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: current.config.assignmentId }) && s.configuration.policy) {
          if (!await edit(s, s.configuration.policy, current.active)) return;
          continue;
        }
        const action = await choose(label(s), [{ id: "move", label: "Reconnect here" }, { id: "forget", label: "Forget stale session binding" }]);
        if (action === "move") await connect(s);
        if (action === "forget") await controls.disconnect(s);
        return;
      }
      const { manager, managed, pending } = provision.status();
      const locks = (() => { try { return accounts.staleLocks(true); } catch { return undefined; } })();
      const rows = await Promise.all(bots.map(async a => {
        const id = slackAccountKey(a);
        const reservation = () => accounts.reservation(id, { readOnly: true });
        const value = locks ? await Inbox.botAvailability(dir, "slack", id, reservation(), reservation,
          locks.some(lock => lock.name === "runtime-" + id)) : "Unknown";
        return { id, label: clean(a.name), description: a.teamId + " / " + a.appId, value };
      }));
      rows.sort((a, b) => Number(b.value === "Available") - Number(a.value === "Available"));
      const id = await choose("Bots", [
        ...rows,
        ...(pending ? [{ id: "recover", label: pending.phase === "approval" ? "Review approval" : "Resolve pending operation", value: clean(pending.name) }] :
          manager ? [{ id: "create", label: "Create bot", value: manager.teamId }] : []),
        { id: "manager", label: manager ? "Workspace manager" : "Configure workspace manager", value: manager?.teamId },
        { id: "import", label: "Import bot", description: "Use bot and app-level tokens for a Socket Mode app." },
        ...(!pending && managed.length ? [{ id: "delete", label: "Delete managed Slack app" }] : []),
      ], selectedBot);
      if (!id) return;
      selectedBot = id;
      if (id === "manager") { await workspaceManager(); continue; }
      if (id === "delete" && manager) { await removeApp(manager.teamId, managed); continue; }
      let snapshot: SlackSnapshot | undefined;
      if (manager && (id === "create" || id === "recover")) {
        const result = pending ? await recover(manager.teamId, pending) : await create(manager.teamId);
        guard();
        if (!result) continue;
        if (!result.icon) ctx.ui.notify("Slack bot registered. Generated π icon not confirmed; check its profile in Slack.", "warning");
        snapshot = accounts.bindingSnapshot(slackAccountKey(result.account));
      } else if (id === "import") {
        snapshot = await credentials();
        if (snapshot && snapshot.teamId === manager?.teamId && snapshot.appId === pending?.appId) continue;
      } else {
        snapshot = accounts.bindingSnapshot(id);
        if (!snapshot.reservation) {
          const action = await choose(label(snapshot), [{ id: "connect", label: "Connect bot" }, { id: "tokens", label: "Replace tokens" },
            { id: "remove", label: "Remove local registration" }]);
          if (action === "tokens") await credentials(snapshot);
          if (action === "remove" && await confirm("Remove " + label(snapshot) + "?", "Delete local tokens and permissions. Keep the Slack app and session history.")) {
            await accounts.remove(snapshot, signal);
          }
          if (action !== "connect") continue;
        }
      }
      if (snapshot) await connect(snapshot);
      if (b.state?.slack) return;
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof ConfigError) throw error;
    let pending: SlackIntent | undefined;
    try { pending = provision.status().pending; }
    catch (statusError) {
      if (statusError instanceof BotStorageError) throw new ConfigError(statusError.message);
      throw new ConfigError("Check access to the private Slack registration directory.");
    }
    if (pending?.phase === "install" || pending?.phase === "register") throw new ConfigError("Verify installation for " + pending.appId +
      " in Slack. Resume registration or import that app’s bot and app tokens under Resolve pending operation. Do not reinstall.");
    if (pending?.phase === "approval") throw new ConfigError("Review workspace approval at https://api.slack.com/apps/" + pending.appId + "/oauth then resume via Review approval.");
    if (pending) throw new ConfigError("Check the app at https://api.slack.com/apps before resolving the pending Slack operation in /bot-config.");
    if (error instanceof BotStorageError) throw new ConfigError(error.message);
    throw new ConfigError("Slack settings could not be completed. Check tokens, scopes, conversation membership and bot assignment.");
  }
}
