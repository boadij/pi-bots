import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordClient } from "../extensions/discord/discord.ts";
import { discordControls } from "../extensions/discord/setup.ts";
import { DiscordAccounts, discordConfig } from "../extensions/discord/accounts.ts";
import { discordSettings, type DiscordControls } from "../extensions/discord/settings.ts";
import { botVersion } from "../extensions/version.ts";
import { configurationNotice, operationalStatus, renderStatus, statusDetails } from "../extensions/presentation.ts";
import type { SessionRuntime } from "../extensions/core/session.ts";
import type { TelegramBotPolicy, TelegramConfig } from "../extensions/telegram/model.ts";
import { telegramSettings } from "../extensions/telegram/settings.ts";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, isFocusable, type Component } from "@earendil-works/pi-tui";
import { editDisplayName, editSettings, promptSecret, selectSettingsAction, waitForTelegram, type DisplayNameEditorDeps, type EditorSnapshot, type SettingsDraft } from "../extensions/settings.ts";
import { displayNameHelpLines } from "../extensions/core/display-name.ts";

initTheme("dark");

async function loadVersion(dir: string) {
  mkdirSync(join(dir, "extensions"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", name: "pi-bots", version: "1.2.3-beta.1" }));
  const module = join(dir, "extensions/version.ts");
  copyFileSync(new URL("../extensions/version.ts", import.meta.url), module);
  return (await import(pathToFileURL(module).href)).botVersion;
}

test("version uses the linked worktree's HEAD but never an installed package's ancestor", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-bots-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "linked");
  const revision = git("rev-parse", "HEAD").slice(0, 8);
  git("worktree", "add", "-q", "--detach", "linked");
  git("commit", "-q", "--allow-empty", "-m", "main");
  assert.equal(await loadVersion(join(dir, "linked")), "v1.2.3-beta.1 · " + revision);
  assert.equal(await loadVersion(join(dir, "installed")), "v1.2.3-beta.1");
});

test("Discord history stays out of Telegram group observations and keeps bot-bound destinations", () => {
  const target = { botId: "101", channelId: "202", messageId: "303" };
  const b = {
    github: {}, telegram: {}, holds: new Map(),
    state: {
      discord: { active: true, config: { botId: target.botId, operatorId: "404", senderIds: [],
        channels: [{ channelId: target.channelId, mode: "addressed" }], writesEnabled: true, uploadsEnabled: false } },
      messages: { incoming: { status: "uncertain", source: { provider: "discord", target } } },
      replies: { outgoing: { provider: "discord", target, status: "uncertain" } },
    },
  } as unknown as SessionRuntime;
  const ctx = { sessionManager: { buildSessionProjection: () => ({ messages: [] }) } } as unknown as ExtensionContext;
  const notice = configurationNotice(b, ctx)?.message.content ?? "";
  assert.match(notice, /"reference":"discord:101:202"/);
  assert.doesNotMatch(notice, /telegramConversation/);
  const status = operationalStatus(b);
  assert.equal(status.telegram.history, undefined);
  assert.equal(status.uncertainReplies.discord, 1);
  assert.match(status.discord.history ?? "", /1 delivery, 1 send/);
});

const theme = { fg: (_token: string, value: string) => value, bold: (value: string) => value } as Theme;
const esc = String.fromCharCode(27);
const down = esc + "[B";
const up = esc + "[A";
const enter = String.fromCharCode(13);
const keys = (...data: string[]) => (component: Component) => data.forEach(key => component.handleInput?.(key));

function fixture(views: ((component: Component) => void)[], answers: boolean[] = [], terminalRows = 24) {
  const draft: SettingsDraft = {
    botDirty: false, globalDirty: false, defaults: {}, account: { kind: "cli" }, accountEdited: false,
    handle: "@bot", sources: ["issue"], pollIntervalSeconds: "30", writesEnabled: true, contextEnabled: false,
    repositories: [{ id: "R_1", nameWithOwner: "owner/repo" }], authors: [{ id: "42", login: "sender" }],
  };
  const controller = new AbortController();
  const completions: unknown[] = [];
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
  const terminal = { rows: terminalRows };
  const ui = {
    custom<T>(factory: (tui: unknown, theme: Theme, keys: KeybindingsManager, done: (value: T) => void) => Component) {
      const interact = views.shift();
      assert.ok(interact, "unexpected custom view");
      const results: T[] = [];
      const component = factory({ terminal, requestRender() {} }, theme, keybindings, result => {
        results.push(result);
        completions.push(result);
      });
      interact(component);
      assert.equal(results.length, 1, "scripted keys should close each component exactly once");
      return Promise.resolve(results[0]);
    },
    confirm: () => {
      assert.ok(answers.length, "unexpected discard confirmation");
      return Promise.resolve(answers.shift());
    },
  };
  return { draft, controller, completions, terminal, ctx: { ui } as unknown as ExtensionContext };
}

function discordSetup(t: TestContext, owner = true) {
  const dir = mkdtempSync(join(tmpdir(), "pi-discord-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accounts = new DiscordAccounts(dir);
  const { ctx, completions, controller } = fixture([keys(..."fixture-token", enter)]);
  const prompts: string[] = [];
  let accept = false;
  ctx.ui.confirm = async (title, body) => { prompts.push(title + " " + body); return accept; };
  const b = { id: "local", state: {}, ctx: { ...ctx, sessionManager: { getSessionFile: () => undefined } },
    coordinator: { bound: () => true, agentDir: () => dir } } as unknown as SessionRuntime;
  const controls: DiscordControls = {
    verify: () => async () => ({ user: { id: "101", username: "Bot", bot: true },
      application: { id: "102", owner: owner ? { id: "103" } : undefined, flags: 1 << 19 } }),
    async get(_s, path) {
      const channel = { id: "201", type: 0, name: "bot", parent_id: "202", guild_id: "200" };
      if (path.startsWith("/users/@me/guilds?")) return [{ id: "200", name: "Server" }];
      if (path === "/guilds/200/channels") return [{ id: "202", type: 4, name: "Work" }, channel];
      if (path === "/guilds/200/threads/active") return { threads: [] };
      if (path === "/channels/201") return channel;
      if (path === "/channels/201/permissions/member/101") return { permissions: "3072" };
      throw new Error("Unexpected access");
    },
    async apply(s, active) { b.state!.discord = { config: discordConfig(s), active }; },
    async disconnect(s) { await accounts.release(s); delete b.state!.discord; },
    async challenge() { throw new Error("Unexpected pairing"); },
    async avatar() { throw new Error("Unexpected avatar"); }, async resume() { throw new Error("Unexpected activation"); },
  };
  const run = (...actions: string[]) => discordSettings(async (_ctx, _signal, _title, rows) => {
    const action = actions.shift();
    if (action) assert.ok(rows.some(row => row.id === action), action);
    if (action === "201") assert.match(rows.find(row => row.id === action)!.label, /Work › bot/);
    return action;
  }, b, controller.signal, controls);
  return { run, accounts, prompts, completions, b, controls, allow() { accept = true; } };
}

test("Discord requires explicit scope with the operator; reconnect reuses grants but moves require approval", async t => {
  const s = discordSetup(t);
  await s.run("import", "200", "201", "addressed");
  assert.equal(s.accounts.bindingSnapshot("101").configuration.policy, undefined);
  assert.equal(s.accounts.reservation("101"), undefined);
  assert.match(s.prompts[0], /#103.*201.*public threads/s);
  assert.doesNotMatch(JSON.stringify([s.completions, s.prompts]), /fixture-token/);
  s.allow();
  await s.run("101", "200", "201", "all");
  const config = s.b.state!.discord!.config;
  assert.deepEqual(config.channels, [{ channelId: "201", guildId: "200", mode: "all" }]);
  assert.equal(s.b.state!.discord!.active, true);
  await s.run("disconnect");
  const count = s.prompts.length;
  await s.run("101");
  assert.equal(s.prompts.length, count);
  assert.notEqual(s.b.state!.discord!.config.assignmentId, config.assignmentId);
  delete s.b.state!.discord;
  s.b.id = "another";
  await s.run("101");
  assert.match(s.prompts.at(-1)!, /Move/);
  assert.equal(s.accounts.reservation("101")?.sessionId, "another");
});

test("Cancelling Discord pairing closes the ready listener without authorizing the candidate", async t => {
  const s = discordSetup(t, false);
  const events: string[] = [];
  s.controls.challenge = async () => {
    events.push("ready");
    return {
      receive: signal => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      async close() { events.push("closed"); },
    };
  };
  s.b.ctx.ui.select = async () => { events.push("cancel"); return undefined; };
  await s.run("import");
  assert.deepEqual(events, ["ready", "cancel", "closed"]);
  assert.equal(s.accounts.bindingSnapshot("101").configuration.policy, undefined);
});

test("Discord pairing only accepts a verified human DM, then closes before asking for authority", async t => {
  const s = discordSetup(t, false);
  let stopped = 0;
  let transport!: Parameters<DiscordClient["gateway"]>[0];
  t.mock.method(DiscordClient.prototype, "gateway", async (options: typeof transport) => {
    transport = options;
    options.dispatch({ t: "READY", sessionId: "fixture", s: 1, d: { user: { bot: true, id: "101" }, application: { id: "102" } } });
    return { async stop() { stopped++; } };
  });
  s.controls.challenge = discordControls(s.b, new AbortController().signal, s.controls).challenge;
  s.b.ctx.ui.select = async (title, _items, options) => {
    const content = title.split("\n").at(-1);
    const send = (id: string, extra = {}) => transport.dispatch({ t: "MESSAGE_CREATE", sessionId: "fixture", s: 2,
      d: { type: 0, content, author: { id, username: "Sender" }, channel_id: "888", ...extra } });
    send("401", { guild_id: "200" });
    send("402", { content: "unrelated" });
    send("403", { webhook_id: "401" });
    send("404");
    return new Promise(resolve => options!.signal!.addEventListener("abort", () => resolve(undefined)));
  };
  const get = s.controls.get;
  s.controls.get = async (snapshot, path) => path === "/channels/888" ? { type: 1, id: "888", recipients: [{ id: "404" }] } : get(snapshot, path);
  await s.run("import", "dm");
  assert.equal(stopped, 1);
  assert.match(s.prompts[0], /Sender · #404/);
  assert.equal(s.accounts.bindingSnapshot("101").configuration.policy, undefined);
});

test("Discord status uses the matching live name, registered name, then ID", async t => {
  const { b, allow, run } = discordSetup(t);
  allow();
  await run("import", "200", "201", "all");
  let identity = { botId: "999", username: "Other" };
  Object.assign(b, { github: {}, telegram: {}, holds: new Map(), discord: { live: () => true, status: () => ({ identity, ready: true }) } });
  b.ctx.ui.setStatus = () => {};
  const check = (name: string) => {
    renderStatus(b);
    assert.ok(b.lastStatus?.endsWith(" " + name), b.lastStatus ?? "missing footer");
    assert.ok(statusDetails(b).includes(" · " + name + "\n"));
  };
  check("Bot");
  identity = { botId: "101", username: "Fresh" };
  check("Fresh");
  identity = { botId: "999", username: "Other" };
  t.mock.method(b.coordinator, "agentDir", () => { throw new Error("Unavailable"); });
  check("#101");
});

test("Discord selection shows the name and bot settings retain the ID across resize", async t => {
  const { b, accounts, controls, allow, run } = discordSetup(t);
  await accounts.importToken("fixture-token", controls.verify());
  const view = (detail: boolean, restricted = false) => (component: Component) => {
    for (const width of [90, 32, 60]) {
      const lines = component.render(width);
      assert.ok(lines.length <= 15);
      const screen = stripVTControlCharacters(lines.join("\n"));
      assert.equal(screen.includes("Message Content unavailable"), restricted);
      if (detail) assert.match(screen, /Bot · #101/);
      else {
        assert.match(screen, /Bot · Available/);
        assert.doesNotMatch(screen, /#101/);
      }
    }
    keys(esc)(component);
  };
  const { ctx, controller } = fixture([view(false), view(true, true), view(true)], [], 15);
  Object.assign(b.ctx.ui, { custom: ctx.ui.custom });
  await discordSettings(selectSettingsAction, b, controller.signal, controls);
  allow();
  await run("101", "200", "201", "all");
  const identity = { botId: "101", username: "Bot" };
  Object.assign(b, { discord: { status: () => ({ identity, ready: false, restricted: true }) } });
  await discordSettings(selectSettingsAction, b, controller.signal, controls);
  identity.botId = "999";
  await discordSettings(selectSettingsAction, b, controller.signal, controls);
});

test("A live Discord assignment is not listening until READY; reconnection does not hide coverage limitations", () => {
  let ready = false;
  const b = { github: {}, telegram: {}, holds: new Map(),
    discord: { live: () => true, status: () => ({ ready, restricted: true, coverage: "Missed requests possible" }) },
    state: { discord: { active: true, config: { botId: "1", operatorId: "2", senderIds: [], channels: [{ channelId: "3", mode: "all" }] } } },
  } as unknown as SessionRuntime;
  assert.equal(operationalStatus(b).discord.readiness, "connecting…");
  ready = true;
  assert.equal(operationalStatus(b).discord.readiness, "listening");
  assert.match(statusDetails(b), /Message Content restricted.*Missed requests possible/s);
});

function telegramAccess(chats: Record<string, string> = {}, senders: Record<string, string> = {}) {
  const owner = { sessionId: "session", assignmentId: crypto.randomUUID() };
  const config: TelegramConfig = { botId: "710", assignmentId: owner.assignmentId, writesEnabled: false, chats, senders };
  let revision = crypto.randomUUID();
  const read = () => {
    const { assignmentId: _, uploadsEnabled, ...fields } = b.state!.telegram!.config;
    return { revision, policy: uploadsEnabled ? { ...fields, uploadGrant: { scope: "profile" } } : fields };
  };
  const snapshot = () => ({ configuration: read(), generation: "registered", reservation: owner });
  const registry = {
    list: () => [{ botId: config.botId, username: "Review_bot", role: "agent" }],
    reservations: () => [{ botId: config.botId, reservation: owner }], reservation: () => owner, staleLocks: () => [],
    nameRecordStatus: (_botId: string) => "absent" as const, nameRecord: (_botId: string) => undefined,
    lockBinding: () => ({ fence: () => true, close() {} }),
    previewBinding: snapshot, bindingSnapshot: snapshot, removalSnapshot: snapshot,
    withAuthority: (_authority: unknown, work: (authority: object) => unknown) => work({ read,
      save: (_expected: string, policy: TelegramBotPolicy) => {
        revision = crypto.randomUUID();
        return { revision, policy };
      },
    }),
  };
  const prompts: string[] = [];
  const saved: (TelegramConfig | undefined)[] = [];
  const b = {
    id: owner.sessionId, writer: {}, telegram: {}, github: {}, state: { telegram: { active: false, policyRevision: revision, activatedAt: new Date().toISOString(), config } },
    ctx: { ui: { confirm: (_title: string, message: string) => { prompts.push(message); return prompts.length > 1; }, notify() {} } },
    inbox: { peekState: () => b.state },
    coordinator: {
      registry: () => registry, bound: () => true, serialized: (work: () => Promise<boolean>) => work(), reconcile() {}, schedulePump() {},
      commit: (_session: SessionRuntime, state: NonNullable<SessionRuntime["state"]>) => {
        b.state = state;
        saved.push(state.telegram?.config);
        return true;
      },
    },
  } as unknown as SessionRuntime;
  return { b, config, prompts, saved };
}

test("Typing indicator scope requires disclosure, can be cleared and ends with sender access", async () => {
  const at = new Date().toISOString();
  const { b, config, prompts, saved } = telegramAccess({ "22": at, "23": at, "-24": at }, { "22": at, "25": at });
  const actions = [config.botId, "outgoing", "activity", "22", "activity", "22", "activity", "off", "activity", "22", undefined, "senders", "22", "remove"];
  await telegramSettings(async (_ctx, _signal, title, rows) => {
    if (title === "Typing indicator scope") assert.deepEqual(rows.map(row => row.id), ["off", "22"]);
    return actions.shift();
  }, b, new AbortController().signal);
  assert.match(prompts[0]!, /22.*including work started elsewhere/);
  assert.equal(prompts[0], prompts[1]);
  const selected = { ...config, activityChatId: "22" };
  assert.deepEqual(saved.slice(0, 3), [selected, config, selected]);
  assert.equal(saved.length, 4);
  assert.equal(b.state?.telegram?.config.activityChatId, undefined);
  assert.deepEqual(b.state?.telegram?.config.senders, { "25": at });
});

test("Telegram file access requires confirmation, independent of cwd and writes, and can be revoked", async () => {
  const { b, config, prompts, saved } = telegramAccess();
  const actions = [config.botId, "outgoing", "uploads", "block", "uploads", undefined, "uploads", "allow", "uploads", "allow", "uploads", "block"];
  await telegramSettings(async () => actions.shift(), b, new AbortController().signal);
  assert.equal(prompts[0], prompts[1]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /other sessions.*trusted Pi profile/);
  assert.match(prompts[0]!, /process permissions.*outside the workspace/);
  assert.match(prompts[0]!, /read tool do not apply.*host policy/);
  assert.match(prompts[0]!, /raw bytes.*Telegram/);
  assert.deepEqual(saved, [{ ...config, uploadsEnabled: true }, config]);
});

test("Outgoing feedback blocks typing and files without clearing their settings", async () => {
  const at = new Date().toISOString();
  const { b, config, saved, prompts } = telegramAccess({ "22": at }, { "22": at });
  Object.assign(config, { activityChatId: "22", uploadsEnabled: true });
  const actions = [config.botId, "outgoing", "writes", "allow", "writes", "allow", "writes", "block"];
  await telegramSettings(async (_ctx, _signal, _title, rows) => {
    for (const row of rows.filter(item => item.id === "activity" || item.id === "uploads")) {
      assert.equal(row.value?.includes("Inactive"), !b.state?.telegram?.config.writesEnabled);
    }
    return actions.shift();
  }, b, new AbortController().signal);
  assert.match(prompts[1], /typing for work started elsewhere/i);
  assert.match(prompts[1], /local file permission/i);
  assert.deepEqual(saved, [{ ...config, writesEnabled: true }, config]);
});

test("Disconnected Telegram settings edit only registered policy and become read-only after a move", async t => {
  const dir = mkdtempSync(join(tmpdir(), "telegram-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = new Date().toISOString();
  const { b, config, saved } = telegramAccess({ "22": at }, { "22": at });
  let policy: TelegramBotPolicy = { botId: config.botId, chats: config.chats, senders: config.senders, writesEnabled: true };
  let reservation: { sessionId: string; assignmentId: string } | undefined;
  let revision = crypto.randomUUID();
  const snapshot = () => ({ configuration: { policy, revision }, reservation });
  Object.assign(b.coordinator.registry(), {
    reservations: () => reservation ? [{ botId: config.botId, reservation }] : [], reservation: () => reservation,
    previewBinding: snapshot, bindingSnapshot: snapshot,
    saveUnassigned: (_id: string, observed: ReturnType<typeof snapshot>, next: TelegramBotPolicy) => {
      assert.equal(observed.configuration.revision, revision);
      policy = next;
      revision = crypto.randomUUID();
    },
  });
  Object.assign(b.coordinator, { agentDir: () => dir });
  b.state = undefined;
  const actions = [config.botId, "outgoing", "writes", "block", undefined, "senders", "22", "remove", "remove"];
  const available: string[] = [];
  const browse = () => telegramSettings(async (_ctx, _signal, _title, rows) => {
    available.push(...rows.map(row => row.id));
    return actions.shift();
  }, b, new AbortController().signal);
  await browse();
  assert.equal(available.includes("private"), false);
  assert.equal(policy.writesEnabled, false);
  assert.deepEqual(policy.senders, {});
  assert.deepEqual(policy.chats, config.chats);
  assert.deepEqual(saved, []);
  assert.equal(b.state, undefined);
  reservation = { sessionId: "elsewhere", assignmentId: crypto.randomUUID() };
  available.length = 0;
  actions.push(config.botId);
  await browse();
  assert.ok(available.includes("inspect"));
  assert.ok(!available.includes("outgoing") && !available.includes("senders"));
});

test("cancelling the Telegram wait aborts pending work", async () => {
  const ctx = { ui: { select: async () => "Cancel" } } as unknown as ExtensionContext;
  const expired = await waitForTelegram(ctx, new AbortController().signal, "Waiting", async signal => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  assert.equal(expired, false);
});

test("secret prompt masks typed and pasted input and returns only the accepted value", async () => {
  const paste = (text: string) => esc + "[200~" + text + esc + "[201~";
  const secret = "fixture:masked-token_1234567890";
  let closedComponent: Component | undefined;
  const { ctx, controller, completions } = fixture([component => {
    assert.ok(isFocusable(component));
    component.focused = true;
    keys(enter, esc + "[102u", paste(secret.slice(1) + "e\u0301"), "\x7f",
      paste("invalid\nsecond-line"), paste(esc + "]52;c;ignored\x07"), "\x15", "\x19", esc + "[D")(component);
    for (const width of [1, 12, 72]) {
      const lines = component.render(width);
      assert.doesNotMatch(lines.join(" "), /fixture:|masked-token|invalid|second-line|\]52/);
    }
    assert.ok(component.render(72).some(line => line.startsWith("*".repeat(secret.length))));
    keys(enter, "stale", enter)(component);
    closedComponent = component;
  }]);
  assert.equal(await promptSecret(ctx, controller.signal, "Local credential"), secret);
  assert.deepEqual(completions, [true]);
  assert.ok(closedComponent);
  assert.doesNotMatch(closedComponent.render(72).join(" "), /\*/);
});

test("secret prompt cancels without accepting buffered text on Escape or abort", async () => {
  const cancelled = fixture([keys("unused-secret", esc, enter)]);
  assert.equal(await promptSecret(cancelled.ctx, cancelled.controller.signal, "Local credential"), undefined);

  const aborted = fixture([component => {
    keys("unused-secret")(component);
    aborted.controller.abort();
    keys(enter)(component);
  }]);
  await assert.rejects(promptSecret(aborted.ctx, aborted.controller.signal, "Local credential"), { name: "AbortError" });
});

test("account Esc cancels only the field; same selector reselection is explicit; failed save retains draft", async () => {
  const views = [keys(down, enter), keys(esc), keys(enter), keys(enter), keys(esc),
    (component: Component) => {
      const screen = component.render(90).join(" ");
      assert.match(screen, /Credentials unavailable/);
      keys(up, up, up, enter)(component);
    }];
  const answers = [true];
  const { ctx, draft, controller } = fixture(views, answers);
  await editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: async () => [],
    save: async candidate => {
      assert.deepEqual(candidate.account, { kind: "cli" });
      assert.equal(candidate.accountEdited, true);
      assert.equal(candidate.botDirty, true);
      assert.equal(candidate.globalDirty, false);
      assert.equal(candidate.authorLogins, undefined);
      assert.equal(candidate.authors[0].id, "42");
      assert.equal(candidate.repositoryNames, undefined);
      assert.equal(candidate.repositories[0].id, "R_1");
      throw new Error("Credentials unavailable");
    },
  });
  assert.equal(views.length, 0);
  assert.equal(answers.length, 0);
});

test("aborting a dirty settings view closes it without saving and ignores stale input", async () => {
  const { ctx, draft, controller } = fixture([keys(up, up, enter), keys(enter), component => {
    assert.equal(draft.botDirty, true);
    controller.abort();
    keys(down, enter, esc)(component);
  }]);
  await assert.rejects(editSettings(ctx, draft, {
    signal: controller.signal,
    listAccounts: () => assert.fail("account listing on stale input"),
    save: () => assert.fail("save on stale input"),
  }), { name: "AbortError" });
});

test("Escape preserves unresolved GitHub defaults; accepting blank overrides them on save", async () => {
  const { ctx, draft, controller } = fixture([
    keys(enter), keys(esc), // Bot handle
    keys(down, down, down, down, enter), keys(esc), // Allowed senders
    component => {
      assert.equal(draft.handle, undefined);
      assert.equal(draft.authorLogins, undefined);
      assert.equal(draft.botDirty, false);
      keys(enter)(component);
    },
    keys(enter), keys(up, up, up, up, enter), keys(enter), keys(esc),
  ]);
  draft.handle = undefined;
  draft.defaultSenderPending = true;
  draft.authors = [];
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: () => assert.fail("opening settings must not query accounts"),
    save: async candidate => {
      assert.equal(candidate.handle, "");
      assert.equal(candidate.authorLogins, "");
      candidate.botDirty = false;
      saves++;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});

test("provider selection keeps status visible at constrained heights and changing widths", async () => {
  const { ctx, controller } = fixture([component => {
    // An unrelated long label must not consume the selected row's value column.
    for (const width of [90, 40, 32, 60]) {
      const lines = component.render(width);
      assert.ok(lines.length <= 15);
      const screen = stripVTControlCharacters(lines.join("\n"));
      assert.ok(screen.replace(/\s+/g, " ").includes("Pi Bots settings · " + botVersion));
      assert.match(screen, /Telegram · Current · paused/);
    }
    keys(up)(component);
    assert.match(stripVTControlCharacters(component.render(40).join("\n")), /Not configured/);
    keys(esc)(component);
  }], [], 15);
  const rows = [{ id: "github", label: "GitHub with a very long descriptive label", value: "Not configured" },
    { id: "telegram", label: "Telegram", value: "Current · paused" },
    { id: "discord", label: "Discord", value: "Not configured" }];
  await selectSettingsAction(ctx, controller.signal, "Pi Bots settings · " + botVersion, rows, "telegram");
});

test("GitHub conversation URLs preserve saved filters and deduplicate repository case", async () => {
  const issue = "https://github.com/owner/repo/issues/7";
  const pull = "https://github.com/Owner/Repo/pull/9";
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), keys(enter),
    component => {
      assert.ok(stripVTControlCharacters(component.render(90).join("\n")).includes(issue));
      keys(...(", " + pull + " " + issue.replace("owner", "OWNER")), enter)(component);
    }, keys(esc),
  ]);
  draft.threads = [{ repositoryId: "R_1", kind: "issue", number: 7 }];
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("thread editing needs no account enumeration"),
    save: async candidate => { candidate.botDirty = false; return undefined; },
  });
  assert.deepEqual(draft.threadEdit, { kind: "replace", urls: [issue.replace("owner", "OWNER"), pull] });
});

test("GitHub conversation selection works before repository discovery", async () => {
  const url = "https://github.com/owner/repo/discussions/42";
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), keys(down, enter), keys(...url, enter), keys(esc),
  ]);
  draft.repositories = [];
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => { candidate.botDirty = false; return undefined; },
  });
  assert.deepEqual(draft.threadEdit, { kind: "replace", urls: [url] });
  assert.equal(draft.repositoryNames, undefined);
});

test("Only explicit All can remove a saved GitHub conversation restriction", async () => {
  const { ctx, draft, controller } = fixture([
    keys(down, down, down, enter), keys(enter), keys("\x15", enter),
    keys(enter), keys(enter), keys(..."#issuecomment-1", enter),
    keys(enter), keys(enter), keys(esc),
    keys(enter), keys(up, enter),
    component => {
      assert.equal(draft.threadEdit, undefined);
      keys(enter)(component);
    },
    keys(up, enter), keys(esc),
  ], [false, true]);
  draft.threads = [{ repositoryId: "R_1", kind: "issue", number: 7 }];
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => { candidate.botDirty = false; return undefined; },
  });
  assert.deepEqual(draft.threadEdit, { kind: "clear" });
});

test("GitHub source changes require Apply; context can change independently of writes", async () => {
  const { ctx, draft, controller } = fixture([
    keys(up, up, up, enter), keys(enter), keys(down, enter), keys(esc),
    component => {
      assert.deepEqual(draft.sources, ["issue"]);
      keys(enter)(component);
    },
    keys(down, enter), keys(up, up, enter),
    component => {
      assert.deepEqual(draft.sources, ["issue", "issue_comment"]);
      assert.equal(saves, 0);
      keys(down, enter)(component); // Enable context
    },
    keys(esc), keys(esc),
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    save: async candidate => {
      saves++;
      assert.equal(candidate.botDirty, true);
      assert.equal(candidate.globalDirty, false);
      assert.equal(candidate.contextEnabled, true);
      assert.equal(candidate.writesEnabled, true);
      assert.deepEqual(candidate.sources, ["issue", "issue_comment"]);
      candidate.botDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 1);
});

test("Browsing Telegram access and reselecting the current scope do not change permissions", async () => {
  const at = new Date().toISOString();
  const { b, config, saved, prompts } = telegramAccess({ "22": at, "-24": at }, { "22": at });
  const actions = [config.botId, "chats", "-24", "reception", "addressed", undefined, undefined, "senders", "22"];
  await telegramSettings(async (_ctx, _signal, _title, rows) => {
    const action = actions.shift();
    if (action) assert.ok(rows.some(row => row.id === action), "missing action: " + action);
    return action;
  }, b, new AbortController().signal);
  assert.equal(actions.length, 0);
  assert.deepEqual(saved, [], "browsing and unchanged scope must not save");
  assert.deepEqual(prompts, [], "browsing an object must not initiate removal");
});

test("A single allowed sender can be followed or unfollowed directly in group settings", async () => {
  const at = new Date().toISOString();
  const { b, config, saved, prompts } = telegramAccess({ "22": at, "-24": at }, { "22": at });
  Object.assign(config, { conversationReception: { "-24": { allSince: at, topics: {} } } });
  const actions = [config.botId, "chats", "-24", "follow", "follow", "follow"];
  await telegramSettings(async () => actions.shift(), b, new AbortController().signal);
  assert.equal(prompts.length, 2, "expansion requires confirmation; narrowing does not");
  assert.match(prompts[1], /obtaining required consent.*honoring withdrawals/);
  assert.equal(saved.length, 2);
  assert.ok(saved[0]?.conversationReception?.["-24"]?.senders?.["22"]);
  assert.equal(saved[1]?.conversationReception?.["-24"]?.senders, undefined);
});

test("Chat and sender removal remain separate, explicitly confirmed actions", async () => {
  for (const chats of [true, false]) {
    const at = new Date().toISOString();
    const { b, config, saved, prompts } = telegramAccess({ "22": at }, { "22": at });
    const actions = [config.botId, chats ? "chats" : "senders", "22", "remove", "remove"];
    await telegramSettings(async () => actions.shift(), b, new AbortController().signal);
    assert.equal(prompts.length, 2);
    assert.equal(saved.length, 1);
    assert.deepEqual(b.state?.telegram?.config.chats, chats ? {} : { "22": at });
    assert.deepEqual(b.state?.telegram?.config.senders, chats ? { "22": at } : {});
  }
});

test("GitHub starts on Connect bot and rebuilds the primary action after Enter", async () => {
  let runs = 0;
  const { ctx, draft, controller } = fixture([
    component => {
      for (const width of [80, 32, 60]) {
        const screen = stripVTControlCharacters(component.render(width).join(" "));
        assert.match(screen, /Esc Back/);
        assert.match(screen, /Connect bot/);
      }
      keys(enter)(component);
    },
    component => {
      assert.match(component.render(80).join(" "), /Pause bot/);
      keys(esc)(component);
    },
  ], [], 15);
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => [],
    lifecycle: { label: () => runs ? "Pause bot" : "Connect bot", saveStarts: () => !runs,
      run: async () => { runs++; return undefined; } },
    save: async () => assert.fail("clean lifecycle action must not save"),
  });
  assert.equal(runs, 1);
});

test("GitHub defaults alone and edits to active or paused bots save without connecting", async () => {
  for (const label of ["Connect bot", "Pause bot", "Resume bot"]) {
    const defaults = label === "Connect bot";
    const { ctx, draft, controller } = fixture([
      ...(defaults ? [keys(up, enter), keys(enter), keys(..."@default", enter), keys(esc)]
        : [keys(down, enter), keys("2", enter)]),
      component => {
        const screen = stripVTControlCharacters(component.render(80).join(" "));
        assert.match(screen, /Esc Save & back/);
        assert.match(screen, /Save changes/);
        assert.ok(!screen.includes(label));
        keys(...(defaults ? [down, down] : [up]), enter)(component);
      },
    ]);
    let saves = 0;
    await editSettings(ctx, draft, {
      signal: controller.signal, listAccounts: async () => [],
      lifecycle: { label: () => label, saveStarts: () => defaults,
        run: async () => assert.fail("save must not change lifecycle") },
      save: async candidate => {
        assert.equal(candidate.botDirty, !defaults);
        assert.equal(candidate.globalDirty, defaults);
        candidate.botDirty = candidate.globalDirty = false;
        saves++;
        return undefined;
      },
    });
    assert.equal(saves, 1);
  }
});

test("GitHub clean exit does not save; explicit discard abandons a dirty draft", async () => {
  for (const dirty of [false, true]) {
    const { ctx, draft, controller } = fixture(dirty ? [
      keys(up, up, enter), keys(enter), keys(esc),
      keys(down, down, enter), // Discard changes
    ] : [keys(esc)], dirty ? [true] : []);
    await editSettings(ctx, draft, {
      signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
      lifecycle: { label: () => "Connect bot", saveStarts: () => true,
        run: async () => assert.fail("clean exit or explicit discard must not connect") },
      save: async () => assert.fail("clean exit or explicit discard must not save"),
    });
  }
});

test("GitHub save applies writes without starting the lifecycle; only pending profile edits retry", async () => {
  const { ctx, draft, controller } = fixture([
    component => {
      for (const width of [80, 32, 60]) {
        const screen = stripVTControlCharacters(component.render(width).join(" ")).replace(/\s+/g, " ");
        assert.ok(screen.includes("Pi Bots settings › GitHub · No unsaved changes"));
      }
      keys(up, up, enter)(component);
    }, keys(enter), keys(esc), // Change bot writes
    keys(down, enter), // Defaults for new bots
    keys(enter), // Default handle
    keys(..."@default", enter),
    keys(esc), // Back to GitHub
    component => {
      keys(down, down)(component); // Defaults → Discard → primary save
      const screen = stripVTControlCharacters(component.render(90).join(" "));
      assert.match(screen, /Esc Save & connect/);
      assert.equal(screen.match(/Save & connect/g)?.length, 2);
      keys(enter)(component);
    },
    component => {
      const screen = stripVTControlCharacters(component.render(90).join(" "));
      assert.match(screen, /Profile save failed/);
      assert.match(screen, /Save changes/);
      assert.match(screen, /Esc Save & back/);
      assert.equal(draft.botDirty, false);
      assert.equal(draft.globalDirty, true);
      keys(up, up, enter)(component); // Defaults again
    },
    keys(up, enter), // Default account
    keys(down, enter), // Named account
    keys(esc),
    keys(esc), // Retry
  ]);
  let saves = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => ["named"],
    lifecycle: { label: () => "Connect bot", saveStarts: () => true,
      run: async () => assert.fail("save must use the save callback") },
    save: async candidate => {
      assert.equal(candidate.writesEnabled, false);
      assert.equal(candidate.defaults.defaultHandle, "@default");
      assert.equal(candidate.globalDirty, true);
      if (++saves === 1) {
        assert.equal(candidate.botDirty, true);
        candidate.botDirty = false;
        return "Profile save failed";
      }
      assert.equal(candidate.botDirty, false);
      assert.equal(candidate.defaults.defaultAccount, "named");
      candidate.globalDirty = false;
      return undefined;
    },
  });
  assert.equal(saves, 2);
});

test("GitHub removal is a direct settings action and cancellation leaves the editor open", async () => {
  const { ctx, draft, controller } = fixture([component => {
    keys(up)(component);
    for (const width of [80, 32, 60]) {
      const screen = stripVTControlCharacters(component.render(width).join(" ")).replace(/\s+/g, " ");
      assert.match(screen, /Disconnect bot/);
      assert.match(screen, /Discard unapplied changes and remove GitHub session settings/);
    }
    keys(enter)(component);
  }, keys(enter)], [], 15);
  let removes = 0;
  await editSettings(ctx, draft, {
    signal: controller.signal, listAccounts: async () => assert.fail("no account lookup"),
    save: async () => assert.fail("removal must not save the draft"),
    remove: async () => ++removes === 2,
  });
  assert.equal(removes, 2);
  assert.equal(draft.botDirty, false);
});

const editorSnapshot = (revision = "r1", ambiguousOperationIds: string[] = []): EditorSnapshot => ({
  generation: "g1", revision, targetIds: ["t1"],
  observed: [{ id: "t1", name: "Old", shown: "Old", readable: true }], ambiguousOperationIds,
});
function editorFixture(views: ((component: Component) => void)[], terminalRows = 24) {
  const made = fixture(views, [], terminalRows);
  const notes: string[] = [];
  made.ctx.ui.notify = (message: string) => { notes.push(message); };
  return { ...made, notes };
}
const screenOf = (component: Component, width: number) =>
  stripVTControlCharacters(component.render(width).join("\n")).replace(/\s+/g, " ");
function editorDeps(overrides: Partial<DisplayNameEditorDeps> = {}): DisplayNameEditorDeps {
  const initial = editorSnapshot();
  return {
    provider: "discord", limit: 32, scopeLine: "All configured servers", audienceLine: "Visible to server members",
    prefill: { kind: "literal", value: "Old" }, initial,
    resolve: async () => ({ bot_name: "Atlas", cwd_basename: "proj" }),
    disclosures: [], snapshot: async () => initial,
    commit: async () => [{ targetId: "t1", kind: "saved" }], ...overrides,
  };
}

test("display name help shows every variable on highlight at normal and constrained widths", async () => {
  const { ctx, controller } = fixture([component => {
    for (const width of [90, 60, 40, 90]) {
      const screen = screenOf(component, width);
      assert.match(screen, /Display name/);
      assert.match(screen, /Current · Old/);
      if (width >= 60) {
        assert.ok(screen.includes("{bot_name}"), "first help page at width " + width);
        assert.match(screen, /bad line/);
        assert.ok(!screen.includes("bad\u0007line"));
      }
    }
    keys("\x1b[6~", "\x1b[6~", "\x1b[6~")(component);
    const paged = screenOf(component, 90);
    assert.match(paged, /Current · Old/);
    assert.ok(paged.includes("{stable_cwd}"), "later help page shows every variable");
    assert.match(paged, /Double braces for literal braces/);
    keys(esc)(component);
  }], [], 16);
  await selectSettingsAction(ctx, controller.signal, "Bot settings", [
    { id: "other", label: "Other setting", value: "On" },
    { id: "name", label: "Display name", value: "Current · Old",
      description: ["All configured servers", "bad\x07line", "{bot_name} Generated name for this bot", "{git_repo} Git working-tree folder",
        "{cwd_basename} Current folder", "{cwd_parent} Parent folder", "{session_name} Pi session title",
        "{hostname_short} Short machine hostname", "{os} windows, macos, linux or docker", "{stable_cwd} Friendly word for this folder",
        "Example: {bot_name} · {git_repo|cwd_basename} · {hostname_short}", "Use | for the first available value. Double braces for literal braces."] },
  ], "name");
});

test("display name editor previews a dynamic value with scope and disclosures before committing", async () => {
  const commits: unknown[] = [];
  const initial = editorSnapshot();
  const { ctx, controller, notes } = editorFixture([component => {
    assert.equal((component as { capturesViewportInput?: boolean }).capturesViewportInput, true);
    for (const width of [90, 60, 40, 90]) {
      const screen = screenOf(component, width);
      assert.match(screen, /Display name/);
      assert.match(screen, /All configured servers/);
      assert.ok(screen.includes("> Old") || screen.includes("Old"), "current value at width " + width);
    }
    keys("\x15", ..."{bot_name} · {cwd_basename}", enter)(component);
  }, component => {
    const screen = screenOf(component, 90);
    assert.match(screen, /Atlas · proj/);
    assert.match(screen, /32 UTF-16 units \(this name uses 12\)/);
    assert.match(screen, /All configured servers/);
    assert.match(screen, /Visible to server members/);
    assert.match(screen, /Applies to servers configured later/);
    assert.match(screen, /Updates automatically/);
    assert.match(screen, /Yes/);
    keys(enter)(component);
  }]);
  const outcomes = await editDisplayName(ctx, controller.signal, editorDeps({
    initial, snapshot: async () => initial,
    disclosures: ["Applies to servers configured later."],
    commit: async (edit, snapshot) => { commits.push([edit, snapshot]); return [{ targetId: "t1", kind: "saved" }]; },
  }));
  assert.deepEqual(outcomes, [{ targetId: "t1", kind: "saved" }]);
  assert.deepEqual(notes, []);
  const edit = (commits[0] as [{ kind: string; source: string; previewedValue: string }])[0];
  assert.equal(edit.kind, "dynamic");
  assert.equal(edit.source, "{bot_name} · {cwd_basename}");
  assert.equal(edit.previewedValue, "Atlas · proj");
  assert.deepEqual((commits[0] as [{ kind: string; parts: readonly unknown[] }])[0].parts, [["bot_name"], " · ", ["cwd_basename"]]);
  assert.equal((commits[0] as [unknown, EditorSnapshot])[1], initial);
});

test("display name editor cancel and unchanged submission write nothing", async () => {
  for (const [view, expected] of [[keys(esc), "cancelled"], [keys(enter), "unchanged"]] as const) {
    const calls: string[] = [];
    const { ctx, controller } = editorFixture([view]);
    const result = await editDisplayName(ctx, controller.signal, editorDeps({
      resolve: async () => { calls.push("resolve"); return {}; },
      commit: async () => { calls.push("commit"); return []; },
    }));
    assert.equal(result, expected);
    assert.deepEqual(calls, []);
  }
});

test("display name editor keeps an untouched over-budget provider name without validating it", async () => {
  const { ctx, controller } = editorFixture([keys(enter)]);
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    prefill: { kind: "literal", value: "x".repeat(40) },
    commit: async () => assert.fail("unchanged submission must not commit"),
  }));
  assert.equal(result, "unchanged");
});

test("display name editor keeps the draft after parse, missing and over-budget errors", async () => {
  const { ctx, controller, notes } = editorFixture([
    keys("\x15", ..."{unknown_var}", enter),
    component => {
      assert.match(stripVTControlCharacters(component.render(80).join("\n")), /unknown_var/);
      keys("\x15", ..."{session_name}", enter)(component);
    },
    component => {
      keys("\x15", ..."{bot_name}", enter)(component);
    },
    keys(esc),
  ]);
  let resolves = 0;
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    resolve: async () => ++resolves === 1 ? {} : { bot_name: "y".repeat(40) },
    commit: async () => assert.fail("invalid drafts must not commit"),
  }));
  assert.equal(result, "cancelled");
  assert.match(notes.join("\n"), /Unknown display name variable/);
  assert.match(notes.join("\n"), /Still needed: \{session_name\}/);
  assert.match(notes.join("\n"), /40 UTF-16 units; the limit is 32/);
});

test("display name editor aborts as stale when the snapshot drifts after preview", async () => {
  const { ctx, controller } = editorFixture([keys("\x15", ..."{bot_name}", enter), component => {
    assert.match(screenOf(component, 80), /Atlas/);
    keys(enter)(component);
  }]);
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    snapshot: async () => editorSnapshot("r2"),
    commit: async () => assert.fail("stale preview must not commit"),
  }));
  assert.equal(result, "stale");
});

test("display name editor aborts as stale when the rendered value drifts after preview", async () => {
  const { ctx, controller } = editorFixture([keys("\x15", ..."{bot_name}", enter), keys(enter)]);
  let resolves = 0;
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    resolve: async () => ({ bot_name: ++resolves === 1 ? "Atlas" : "Nova" }),
    commit: async () => assert.fail("drifted preview must not commit"),
  }));
  assert.equal(result, "stale");
  assert.equal(resolves, 2);
});

test("display name editor flags replacement of an unconfirmed earlier change", async () => {
  const commits: unknown[] = [];
  const { ctx, controller } = editorFixture([keys("\x15", ..."New Name", enter), component => {
    assert.match(screenOf(component, 80), /never confirmed/);
    keys(enter)(component);
  }]);
  const outcomes = await editDisplayName(ctx, controller.signal, editorDeps({
    initial: editorSnapshot("r1", ["op-1"]), snapshot: async () => editorSnapshot("r1", ["op-1"]),
    commit: async edit => { commits.push(edit); return [{ targetId: "t1", kind: "uncertain" }]; },
  }));
  assert.deepEqual(outcomes, [{ targetId: "t1", kind: "uncertain" }]);
  assert.deepEqual(commits, [{ kind: "literal", value: "New Name", replaceAmbiguous: true }]);
});

test("display name editor in creation allows an unchanged submission through confirmation", async () => {
  const commits: unknown[] = [];
  const { ctx, controller } = editorFixture([keys(enter), component => {
    const screen = screenOf(component, 80);
    assert.match(screen, /Atlas · Pi Bots/);
    assert.match(screen, /confirmation tied to the verified bot/);
    keys(enter)(component);
  }]);
  const outcomes = await editDisplayName(ctx, controller.signal, editorDeps({
    creation: true, prefill: { kind: "source", value: "{bot_name} · Pi Bots" },
    commit: async edit => { commits.push(edit); return [{ targetId: "default", kind: "saved" }]; },
  }));
  assert.deepEqual(outcomes, [{ targetId: "default", kind: "saved" }]);
  assert.equal((commits[0] as { kind: string }).kind, "dynamic");
});

test("display name editor with no available targets only notifies", async () => {
  const { ctx, controller, notes } = editorFixture([]);
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    prefill: { kind: "unavailable", hint: "No servers are configured." },
    commit: async () => assert.fail("unavailable editor must not commit"),
  }));
  assert.equal(result, "cancelled");
  assert.deepEqual(notes, ["No servers are configured."]);
});

test("display name editor at 40x10 pins the field and hint while paging help", async () => {
  const { ctx, controller } = editorFixture([component => {
    const lines = component.render(40);
    assert.ok(lines.length <= 10, "frame fits 40x10: " + lines.length);
    const screen = stripVTControlCharacters(lines.join("\n")).replace(/\s+/g, " ");
    assert.match(screen, /> Old/);
    assert.match(screen, /Enter Save · Esc Cancel · PgUp\/PgDn Help/);
    assert.match(screen, /Help 1\//);
    keys("\x1b[6~")(component);
    const paged = screenOf(component, 40);
    assert.match(paged, /> Old/);
    assert.match(paged, /\{bot_name\}/);
    keys("\x1b[6~")(component);
    assert.match(screenOf(component, 40), /Help 3\//);
    keys("\x1b[5~")(component);
    assert.match(screenOf(component, 40), /Help 2\//);
    keys(esc)(component);
  }], 10);
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    commit: async () => assert.fail("cancelled editor must not commit"),
  }));
  assert.equal(result, "cancelled");
});

test("display name menu at 40x10 pins the selected value and hint while paging help", async () => {
  const { ctx, controller } = fixture([component => {
    const lines = component.render(40);
    assert.ok(lines.length <= 10, "frame fits 40x10: " + lines.length);
    const screen = stripVTControlCharacters(lines.join("\n")).replace(/\s+/g, " ");
    assert.match(screen, /Display name · Current · Old/);
    assert.match(screen, /Type to search/);
    assert.match(screen, /Help 1\//);
    keys("\x1b[6~")(component);
    const paged = screenOf(component, 40);
    assert.match(paged, /Display name · Current · Old/);
    assert.match(paged, /Help 2\//);
    keys(esc)(component);
  }], [], 10);
  await selectSettingsAction(ctx, controller.signal, "Bot settings", [
    { id: "name", label: "Display name", value: "Current · Old", description: ["Scope line", ...Array.from({ length: 12 }, (_, i) => "help line " + i)] },
  ], "name");
});

test("display name preview at 40x10 pages the full disclosure and cannot be accepted blind", async () => {
  const commits: unknown[] = [];
  const { ctx, controller, completions } = editorFixture([
    keys("\x15", ..."{bot_name} · {cwd_basename}", enter),
    component => {
      const lines = component.render(40);
      assert.ok(lines.length <= 11, "preview fits 40x10: " + lines.length);
      const screen = stripVTControlCharacters(lines.join("\n")).replace(/\s+/g, " ");
      assert.match(screen, /Public name: Atlas · proj/);
      assert.match(screen, /Disclosure 1\//);
      assert.match(screen, /Yes/);
      const before = completions.length;
      keys(enter)(component);
      assert.equal(completions.length, before, "Enter on Yes before the last page only advances");
      assert.match(screenOf(component, 40), /Limit: 32 UTF-16 units/);
      keys(...Array(24).fill("\x1b[6~"), enter)(component);
    },
  ], 10);
  const outcomes = await editDisplayName(ctx, controller.signal, editorDeps({
    disclosures: ["Applies to servers configured later."],
    commit: async edit => { commits.push(edit); return [{ targetId: "t1", kind: "saved" }]; },
  }));
  assert.deepEqual(outcomes, [{ targetId: "t1", kind: "saved" }]);
  assert.equal((commits[0] as { previewedValue?: string }).previewedValue, "Atlas · proj");
});

test("display name preview decline writes nothing", async () => {
  const { ctx, controller } = editorFixture([
    keys("\x15", ..."{bot_name}", enter),
    keys(down, enter),
  ]);
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    commit: async () => assert.fail("declined preview must not commit"),
  }));
  assert.equal(result, "cancelled");
});

test("display name editor rejects raw controls from paste before trimming and marks the draft", async () => {
  const commits: unknown[] = [];
  const paste = esc + "[200~Bad\x07Name" + esc + "[201~";
  const { ctx, controller, notes } = editorFixture([
    keys("\x15", paste, enter),
    component => {
      assert.match(screenOf(component, 80), /Bad\?Name/);
      keys("\x15", ..."Good", enter)(component);
    },
  ]);
  const outcomes = await editDisplayName(ctx, controller.signal, editorDeps({
    commit: async edit => { commits.push(edit); return [{ targetId: "t1", kind: "saved" }]; },
  }));
  assert.deepEqual(outcomes, [{ targetId: "t1", kind: "saved" }]);
  assert.match(notes.join("\n"), /unsafe control characters/);
  assert.deepEqual(commits, [{ kind: "literal", value: "Good", replaceAmbiguous: false }]);
});

test("display name editor refuses a prefill containing raw controls", async () => {
  const { ctx, controller, notes } = editorFixture([]);
  const result = await editDisplayName(ctx, controller.signal, editorDeps({
    prefill: { kind: "literal", value: "Bad\x07Name" },
    commit: async () => assert.fail("unsafe prefill must not commit"),
  }));
  assert.equal(result, "cancelled");
  assert.match(notes.join("\n"), /cannot be edited safely/);
});

test("display name menu keeps fraction and arrow labels while paging help at 40x10", async () => {
  const help = ["Scope line", ...Array.from({ length: 12 }, (_, i) => "help line " + i)];
  const { ctx, controller } = fixture([component => {
    for (const width of [90, 40, 90]) {
      const screen = screenOf(component, width);
      assert.match(screen, /Title \(1\/2\) · Current · Old/, "selected row at width " + width);
    }
    keys("\x1b[6~")(component);
    const paged = screenOf(component, 40);
    assert.match(paged, /Title \(1\/2\) · Current · Old/);
    assert.match(paged, /Help 2\//);
    keys(down)(component);
    const arrow = screenOf(component, 40);
    assert.match(arrow, /Go → there \(2\/3\) · Off/);
    assert.match(arrow, /Help 1\//);
    keys(up)(component);
    const back = screenOf(component, 40);
    assert.match(back, /Title \(1\/2\) · Current · Old/);
    assert.match(back, /Help 1\//);
    keys(esc)(component);
  }], [], 10);
  await selectSettingsAction(ctx, controller.signal, "Bot settings", [
    { id: "fraction", label: "Title (1/2)", value: "Current · Old", description: help },
    { id: "arrow", label: "Go → there (2/3)", value: "Off", description: help },
  ], "fraction");
});

test("display name menu search filter stays visible while paging help", async () => {
  const { ctx, controller } = fixture([component => {
    keys(..."disp")(component);
    const filtered = screenOf(component, 40);
    assert.match(filtered, /disp/);
    assert.match(filtered, /Display name · Current · Old/);
    assert.match(filtered, /Help 1\//);
    keys("\x1b[6~")(component);
    const paged = screenOf(component, 40);
    assert.match(paged, /disp/);
    assert.match(paged, /Display name · Current · Old/);
    assert.match(paged, /Help 2\//);
    keys("\x7f", "\x7f", "\x7f", "\x7f", esc)(component);
  }], [], 10);
  await selectSettingsAction(ctx, controller.signal, "Bot settings", [
    { id: "other", label: "Other setting", value: "On" },
    { id: "name", label: "Display name", value: "Current · Old",
      description: ["Scope line", ...Array.from({ length: 12 }, (_, i) => "help line " + i)] },
  ], "name");
});

test("display name menu with 12 rows keeps selection, filter and all help shrinking and growing in place", async () => {
  const rows = [
    { id: "name", label: "Display name", value: "Title (1/2)", description: displayNameHelpLines("All configured servers") },
    ...Array.from({ length: 11 }, (_, i) => ({ id: "other-" + i, label: "Other setting " + i, value: "On" })),
  ];
  const { ctx, controller, terminal } = fixture([component => {
    const full = screenOf(component, 90);
    assert.match(full, /Display name · Title \(1\/2\)/);
    assert.match(full, /Other setting 8/, "populated native window at 90x24");
    terminal.rows = 10;
    const lines = component.render(40);
    assert.ok(lines.length <= 10, "shrunk frame fits 40x10: " + lines.length);
    const shrunk = stripVTControlCharacters(lines.join("\n")).replace(/\s+/g, " ");
    assert.match(shrunk, /Display name · Title \(1\/2\)/);
    assert.match(shrunk, /Help 1\//);
    const seen = new Set<string>();
    for (let attempt = 0; attempt < 40; attempt++) {
      const screen = screenOf(component, 40);
      assert.match(screen, /Display name · Title \(1\/2\)/, "selection pinned on page " + attempt);
      for (const variable of ["{bot_name}", "{git_repo}", "{cwd_basename}", "{cwd_parent}", "{session_name}", "{hostname_short}", "{os}", "{stable_cwd}"])
        if (screen.includes(variable)) seen.add(variable);
      if (screen.includes("Double braces for literal braces.")) break;
      keys("\x1b[6~")(component);
    }
    assert.deepEqual([...seen].sort(), ["{bot_name}", "{cwd_basename}", "{cwd_parent}", "{git_repo}", "{hostname_short}", "{os}", "{session_name}", "{stable_cwd}"]);
    keys(..."disp")(component);
    const filtered = screenOf(component, 40);
    assert.match(filtered, /disp/);
    assert.match(filtered, /Display name · Title \(1\/2\)/);
    assert.match(filtered, /Help \d+\//);
    terminal.rows = 24;
    const grownLines = component.render(90);
    assert.ok(grownLines.length <= 24, "grown frame fits 90x24: " + grownLines.length);
    const grown = screenOf(component, 90);
    assert.match(grown, /disp/);
    assert.match(grown, /Display name · Title \(1\/2\)/);
    keys("\x7f", "\x7f", "\x7f", "\x7f", esc)(component);
  }], [], 24);
  await selectSettingsAction(ctx, controller.signal, "Bot settings", rows, "name");
});
