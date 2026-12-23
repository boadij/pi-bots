import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { ConfigError } from "../extensions/core/model.ts";
import { Inbox } from "../extensions/core/inbox.ts";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { selectSettingsAction } from "../extensions/settings.ts";
import { SlackAccounts, slackConfig } from "../extensions/slack/accounts.ts";
import { SlackProvision, type SlackIntent } from "../extensions/slack/provision.ts";
import { slackSettings, type SlackControls } from "../extensions/slack/settings.ts";
import { SlackClient, SlackError } from "../extensions/slack/slack.ts";

initTheme("dark");
const manager = { teamId: "T1", userId: "U2" };
const account = { teamId: "T1", appId: "A1", botId: "B1", userId: "U1", name: "Orbit" };
const theme = { fg: (_token: string, value: string) => value, bold: (value: string) => value } as Theme;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "slack-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accounts = new SlackAccounts(dir);
  const prompts: string[] = [], secrets: string[] = [], inputs: string[] = [], screens: string[] = [];
  const answers: boolean[] = [];
  const channel = { id: "C1", name: "planning", is_channel: true, is_private: false, is_im: false,
    is_mpim: false, is_archived: false, is_shared: false, is_member: true };
  const native = { channel, joins: 0, pages: [] as unknown[], fail: "", beforeJoin: async () => {} };
  const edits: string[][] = [], navigation: string[][] = [];
  const ui = {
    notify(message: string) { prompts.push(message); },
    async confirm(title: string, details: string) { prompts.push(title + " " + details); return answers.shift() ?? false; },
    async input() { return inputs.shift(); },
    async select(title: string, _values: string[], { signal }: { signal: AbortSignal }) {
      prompts.push(title);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
    async custom(factory: (tui: unknown, theme: Theme, keys: KeybindingsManager, done: (value: unknown) => void) => Component) {
      let result: unknown;
      const component = factory({ terminal: { rows: 15 }, requestRender() {} }, theme,
        new KeybindingsManager(TUI_KEYBINDINGS), value => { result = value; });
      const secret = secrets.shift();
      if (secret) component.handleInput?.("\x1b[200~" + secret + "\x1b[201~");
      for (const width of [80, 26, 48]) {
        const lines = component.render(width);
        assert.ok(lines.length <= 15 && lines.every(line => visibleWidth(line) <= width));
        screens.push(stripVTControlCharacters(lines.join("\n")));
      }
      const edit = edits.shift();
      if (edit) {
        assert.match(screens.at(-1) ?? "", /Enter Create and install/);
        prompts.push("Edit name");
      }
      for (const key of edit ?? navigation.shift() ?? [secret ? "\r" : "\x1b"]) component.handleInput?.(key);
      return result;
    },
  };
  const b = { id: "local", file: "/local", ctx: { ui }, state: {}, coordinator: {
    bound: () => true, agentDir: () => dir, async pauseBinding() { b.state!.slack!.active = false; },
  } } as unknown as SessionRuntime;
  const controls: SlackControls = {
    async apply(snapshot, active) { b.state!.slack = { config: slackConfig(snapshot), active }; },
    async disconnect(snapshot) { if (snapshot) await accounts.release(snapshot); delete b.state!.slack; },
    async resume() { b.state!.slack!.active = true; },
  };
  t.mock.method(SlackClient.prototype, "request", (async (method, options) => {
    options.fence();
    switch (method) {
      case "auth.test": return { team_id: "T1", user_id: "U1", bot_id: "B1" };
      case "bots.info": return { bot: { id: "B1", user_id: "U1", app_id: "A1", deleted: false, name: "Orbit" } };
      case "users.info": return { user: { id: "U2", team_id: "T1", deleted: false, is_bot: false, is_app_user: false } };
      case "conversations.open": return { channel: { id: "D1" } };
      case "conversations.list":
        native.pages.push(options.body?.cursor);
        if (options.body?.cursor === "page2=") return { channels: [{ ...channel, id: "C2", name: "other" }] };
        return { channels: [channel], response_metadata: { next_cursor: "page2=" } };
      case "conversations.join":
        await native.beforeJoin();
        options.fence();
        native.joins++;
        if (native.fail === "scope") throw new SlackError(false, "missing_scope");
        channel.is_member = native.fail !== "removed";
        return { channel: { ...channel, id: native.fail === "mismatch" ? "C2" : channel.id, is_member: true } };
      case "conversations.info": return { channel: options.body?.channel === "D1" ?
        { id: "D1", is_im: true, is_archived: false, user: "U2" } :
        channel };
      default: throw new Error("Unexpected request");
    }
  }) satisfies SlackClient["request"]);
  t.mock.method(SlackClient.prototype, "socket", async () => ({ async stop() {} }));
  const signal = new AbortController().signal;
  const run = (...ids: string[]) => slackSettings(async (_ctx, _signal, title, rows) => {
    prompts.push(title);
    const id = ids.shift();
    if (id) assert.ok(rows.some(r => r.id === id));
    return id;
  }, b, signal, controls);
  const view = () => slackSettings(selectSettingsAction, b, signal, controls);
  const register = () => accounts.importTokens("xoxb-test", "xapp-test");
  return { accounts, b, controls, run, register, view, prompts, secrets, inputs, answers, screens, edits, native, navigation };
}

test("Slack import masks both tokens, waits for a DM and requires confirmation before assignment", async t => {
  const f = setup(t);
  t.mock.method(SlackAccounts.prototype, "pair", (async (_snapshot, show) => {
    assert.equal(typeof show, "function");
    if (typeof show === "function") show("challenge");
    return { operatorId: "U2", channels: [{ channelId: "D1", mode: "addressed" }], senderIds: [],
      writesEnabled: true, uploadsEnabled: false, activityEnabled: false };
  }) satisfies SlackAccounts["pair"]);
  f.secrets.push("xoxb-test", "xapp-test");
  await f.run("import");
  assert.match(f.prompts.join(" "), /app=A1&team=T1\nchallenge/);
  assert.equal(f.accounts.reservation("T1-A1"), undefined);
  await f.view();
  f.answers.push(true);
  await f.run("T1-A1", "connect");
  assert.equal(f.b.state?.slack?.config.operatorId, "U2");
  assert.ok(f.prompts.includes("Slack Messages · https://app.slack.com/client/T1/D1"));
  await f.view();
  for (const screen of f.screens.slice(-6)) assert.match(screen, /Orbit/);
  assert.doesNotMatch(f.screens.join(" "), /xoxb-test|xapp-test/);
});

async function connected(t: TestContext) {
  const f = setup(t);
  await f.register();
  const snapshot = f.accounts.bindingSnapshot("T1-A1");
  await f.accounts.claimBinding(snapshot, { sessionId: "local", sessionFile: "/local" }, await f.accounts.pair(snapshot, manager.userId));
  const bound = f.accounts.bindingSnapshot("T1-A1");
  f.b.state!.slack = { config: slackConfig(bound), active: false };
  f.native.channel.is_member = false;
  return { ...f, bound };
}

test("Slack channel selector fits constrained settings and cancels without joining", async t => {
  const f = await connected(t);
  f.navigation.push(["\r"], ["\x1b[B", "\r"], ["\x1b"]);
  await f.view();
  assert.ok(f.screens.filter(screen => screen.includes("#planning")).length >= 3);
  assert.equal(f.native.joins, 0);
  assert.deepEqual(f.accounts.bindingSnapshot("T1-A1").configuration, f.bound.configuration);
});

test("Slack join is explicit, guarded at submission and cannot grant from a join receipt", async t => {
  const f = await connected(t);
  const choose = () => f.run("scope", "add", "C1", "addressed");
  await choose();
  assert.equal(f.native.joins, 0);
  assert.match(f.prompts.join(" "), /Join and authorize #planning · C1/);
  for (const fail of ["scope", "removed", "mismatch"]) {
    f.native.fail = fail;
    f.answers.push(true);
    await assert.rejects(choose(), fail === "scope" ? /channels:join.*reinstall/ : /membership/);
    assert.deepEqual(f.accounts.bindingSnapshot("T1-A1").configuration, f.bound.configuration);
    f.native.channel.is_member = false;
  }
  f.native.fail = "";
  f.native.beforeJoin = async () => { await f.accounts.savePolicy(f.bound, { ...f.bound.configuration.policy!, uploadsEnabled: true }); };
  f.answers.push(true);
  await assert.rejects(choose(), /assignment/);
  assert.equal(f.native.joins, 3);
});

test("Slack joins under the live receiver lock without pausing or replacing DM access", async t => {
  const f = await connected(t);
  const op = await f.accounts.open(f.bound);
  try {
    f.b.state!.slack!.active = true;
    f.b.slack = { live: op.fence } as SessionRuntime["slack"];
    f.answers.push(true);
    await f.run("scope", "add", "C1", "addressed");
    assert.equal(f.native.joins, 1);
    assert.deepEqual(f.b.state!.slack!.config.channels, [...f.bound.configuration.policy!.channels, { channelId: "C1", mode: "addressed" }]);
    assert.equal(f.b.state!.slack!.active, true);
  } finally { await op.close(); }
});

test("Slack move is explicit, paused grants verify membership and local removal follows disconnect", async t => {
  const f = setup(t);
  await f.register();
  const s = f.accounts.bindingSnapshot("T1-A1");
  const dir = f.b.coordinator.agentDir();
  const sessionId = "other", sessionFile = join(dir, "other.jsonl");
  writeFileSync(sessionFile, "transcript fixture");
  const assigned = await f.accounts.claimBinding(s, { sessionId, sessionFile }, await f.accounts.pair(s, "U2"));
  await new Inbox(dir, sessionId, sessionFile).saveState({ version: 6, sessionId, sessionFile,
    reactionTargets: {}, messages: {}, replies: {}, slack: { config: slackConfig(assigned), active: false } });
  let selectAssigned = true;
  await slackSettings(async (_ctx, _signal, title, rows, selected) => {
    assert.match(title, /Bots$/);
    assert.equal(rows.find(row => row.id === "T1-A1")?.value, "Available");
    if (!selectAssigned) { assert.equal(selected, "T1-A1"); return; }
    selectAssigned = false;
    return "T1-A1";
  }, f.b, new AbortController().signal, f.controls);
  assert.match(f.prompts.at(-1)!, /Move/);
  assert.deepEqual(f.accounts.reservation("T1-A1"), assigned.reservation);
  f.answers.push(true, true, true);
  await f.run("T1-A1");
  assert.equal(f.accounts.reservation("T1-A1")?.sessionId, "local");
  await assert.rejects(f.run("toggle", "scope", "add", "next", "C2", "all"), /membership/);
  assert.deepEqual(f.native.pages, [undefined, "page2="]);
  f.native.channel.is_private = true;
  await f.run("scope", "add", "C1", "all");
  assert.equal(f.native.joins, 0);
  assert.equal(f.b.state?.slack?.active, false);
  assert.deepEqual(f.b.state?.slack?.config.channels.at(-1), { channelId: "C1", mode: "all" });
  f.answers.push(true, true);
  await f.run("toggle", "disconnect");
  assert.equal(f.accounts.reservation("T1-A1"), undefined);
  await f.run("T1-A1", "remove");
  assert.deepEqual(f.accounts.list(), []);
});

test("A displaced session can forget a removed registration only without a reservation", async t => {
  const f = setup(t);
  await f.register();
  const s = f.accounts.bindingSnapshot("T1-A1");
  const claimed = await f.accounts.claimBinding(s, { sessionId: "local" }, await f.accounts.pair(s, "U2"));
  f.b.state!.slack = { config: slackConfig(claimed), active: false };
  const hidden = t.mock.method(SlackAccounts.prototype, "list", () => []);
  await assert.rejects(f.run("forget"), /still assigned/);
  hidden.mock.restore();
  await f.accounts.release(claimed);
  await f.accounts.remove(f.accounts.bindingSnapshot("T1-A1"));
  await f.run("forget");
  assert.equal(f.b.state?.slack, undefined);
});

test("Manager setup masks the saved token; creation and scoped deletion do not prompt again", async t => {
  const f = setup(t);
  const state: ReturnType<SlackProvision["status"]> = { managed: [] };
  t.mock.method(SlackProvision.prototype, "status", () => state);
  const configure = t.mock.method(SlackProvision.prototype, "configure", (async (expected, _token, confirm) => {
    assert.equal(expected, undefined);
    if (await confirm({ ...manager, name: "Orbit\nHQ\u202e", url: "https://orbit.example/\x1b[31m" })) {
      state.manager = manager;
      return manager;
    }
  }) satisfies SlackProvision["configure"]);
  const create = t.mock.method(SlackProvision.prototype, "create", async () => {
    await f.register(); state.managed.push("A1"); return { account, icon: false };
  });
  const remove = t.mock.method(SlackProvision.prototype, "delete", async () => {});
  f.secrets.push("xoxp-first");
  f.answers.push(true, true);
  await f.run("manager", "ready");
  assert.ok(f.prompts.includes("Save manager token in Pi profile? Workspace: Orbit HQ\nURL: https://orbit.example/\nWorkspace ID: T1\nOperator: U2"));
  f.prompts.length = 0;
  f.edits.push(["\x15", "\x1b[200~Orbit\x1b[201~", "\r"]);
  await f.run("create");
  for (const screen of f.screens.slice(3)) {
    assert.match(screen, /New Slack app · T1/);
    assert.match(screen, /[A-Z][a-z]+ - Pi Bots/);
    assert.match(screen, /Enter Create and install/);
  }
  assert.equal(create.mock.calls[0].arguments[0], "Orbit");
  assert.equal(f.prompts.length, 5);
  assert.deepEqual(f.prompts.slice(0, 2), ["Slack › Bots", "Edit name"]);
  assert.match(f.prompts[2], /icon not confirmed/);
  assert.match(f.prompts[3], /Operator: U2.*Conversations: D1.*Allowed:/s);
  assert.equal(f.prompts[4], "Slack Messages · https://app.slack.com/client/T1/D1");
  assert.equal(configure.mock.calls[0].arguments[1], "xoxp-first");
  assert.ok(create.mock.calls[0].arguments[1] instanceof AbortSignal);
  assert.equal(f.b.state?.slack?.config.operatorId, "U2");
  f.answers.push(true);
  await f.run("disconnect");
  await f.run("delete", "A1");
  assert.equal(remove.mock.callCount(), 0);
  f.answers.push(true);
  await f.run("delete", "A1");
  assert.equal(remove.mock.calls[0].arguments[0], "A1");
  assert.ok(remove.mock.calls[0].arguments[1] instanceof AbortSignal);
  assert.equal(f.screens.length, 6);
  assert.doesNotMatch(f.screens.join(" "), /xoxp-/);
});

test("Managed creation stops on cancel or invalid input; declining access leaves the new bot disconnected", async t => {
  const f = setup(t);
  const managed: string[] = [];
  t.mock.method(SlackProvision.prototype, "status", () => ({ manager, managed }));
  const create = t.mock.method(SlackProvision.prototype, "create", async () => {
    await f.register(); managed.push("A1"); return { account, icon: true };
  });
  f.edits.push(["\x1b"], ["\x1b[200~" + "x".repeat(36) + "\x1b[201~", "\r"], ["\r"]);
  await f.run("create");
  assert.deepEqual(f.prompts.splice(0), ["Slack › Bots", "Edit name", "Slack › Bots"]);
  await assert.rejects(f.run("create"), /35 characters/);
  assert.deepEqual(f.prompts.splice(0), ["Slack › Bots", "Edit name"]);
  assert.equal(create.mock.callCount(), 0);
  await f.run("create");
  assert.match(create.mock.calls[0].arguments[0] ?? "", /^[A-Z][a-z]+ - Pi Bots$/);
  assert.match(f.prompts[2], /^Connect .*Operator: U2/s);
  assert.deepEqual(f.prompts, ["Slack › Bots", "Edit name", f.prompts[2], "Slack › Bots"]);
  assert.equal(f.b.state?.slack, undefined);
  assert.equal(f.accounts.reservation("T1-A1"), undefined);
});

test("Configured manager goes directly from creation to access review and the DM link", async t => {
  const f = setup(t);
  const managed: string[] = [];
  t.mock.method(SlackProvision.prototype, "status", () => ({ manager, managed }));
  t.mock.method(SlackProvision.prototype, "create", async () => {
    await f.register(); managed.push("A1"); return { account, icon: true };
  });
  f.edits.push(["\r"]);
  f.answers.push(true);
  await f.run("create");
  assert.match(f.prompts[2], /^Connect .*Operator: U2.*Conversations: D1.*Allowed:/s);
  assert.deepEqual(f.prompts, ["Slack › Bots", "Edit name", f.prompts[2], "Slack Messages · https://app.slack.com/client/T1/D1"]);
  assert.equal(f.b.state?.slack?.active, true);
});

test("Manager replacement stays scoped; forgetting requires confirmation and leaves a connected bot alone", async t => {
  const f = setup(t);
  t.mock.method(SlackProvision.prototype, "status", () => ({ manager, managed: ["A1"] }));
  const configure = t.mock.method(SlackProvision.prototype, "configure", async () => manager);
  const forget = t.mock.method(SlackProvision.prototype, "forget", async () => {});
  await f.register();
  f.answers.push(true);
  await f.run("T1-A1", "connect");
  const before = structuredClone(f.b.state?.slack);
  assert.ok(before?.active);
  await f.run("manager", "forget");
  assert.equal(forget.mock.callCount(), 0);
  f.answers.push(true);
  await f.run("manager", "forget");
  assert.equal(forget.mock.callCount(), 1);
  assert.equal(f.screens.length, 0);
  f.secrets.push("xoxp-replacement");
  await f.run("manager", "replace");
  assert.deepEqual(configure.mock.calls[0].arguments.slice(0, 2), [manager, "xoxp-replacement"]);
  assert.deepEqual(f.b.state?.slack, before);
  assert.doesNotMatch(f.screens.join(" "), /xoxp-replacement/);
});

test("Pending recovery surfaces manager credential guidance without another secret prompt", async t => {
  const f = setup(t);
  const pending: SlackIntent = { phase: "approval", id: "pending", name: "Orbit", appId: "A1" };
  t.mock.method(SlackProvision.prototype, "status", () => ({ manager, managed: [], pending }));
  const recover = t.mock.method(SlackProvision.prototype, "recover", async () => {
    throw new ConfigError("Replace manager token and retry.");
  });
  await assert.rejects(f.run("recover", "recover"), /Replace manager token/);
  assert.ok(recover.mock.calls[0].arguments[1] instanceof AbortSignal);
  assert.equal(recover.mock.calls[0].arguments[2], "A1");
  assert.equal(f.screens.length, 0);
});

test("Uncertain install allows exact app token import; retained deletion resolves without replay", async t => {
  const f = setup(t);
  const pending: SlackIntent = { phase: "install", id: "pending", name: "Orbit", appId: "A2" };
  t.mock.method(SlackProvision.prototype, "status", () => ({ manager, managed: [], pending }));
  const resolve = t.mock.method(SlackProvision.prototype, "resolve", async () => {});
  f.secrets.push("xoxb-test", "xapp-test", "xoxb-test", "xapp-test");
  await assert.rejects(f.run("recover", "import"), /Do not reinstall/);
  assert.deepEqual(f.accounts.list(), []);
  pending.appId = "A1";
  await f.run("recover", "import");
  assert.deepEqual(f.accounts.list(), [account]);
  assert.equal(f.accounts.reservation("T1-A1"), undefined);
  pending.phase = "deleting";
  f.answers.push(true);
  await f.run("recover", "retained");
  assert.equal(resolve.mock.calls[0].arguments[2], true);
});

test("Empty Slack settings open offline at the first menu without a token prompt", async t => {
  const f = setup(t);
  let firstRows: string[] | undefined;
  await slackSettings(async (_ctx, _signal, _title, rows) => {
    firstRows = rows.map(row => row.id);
    return undefined;
  }, f.b, new AbortController().signal, f.controls);
  assert.deepEqual(firstRows, ["manager", "import"]);
  assert.deepEqual(f.secrets, []);
  assert.equal(f.screens.length, 0);
});

test("Slack settings surface the safe storage diagnostic when status itself is unreadable", { skip: process.platform === "win32" }, async t => {
  const f = setup(t);
  const dir = f.b.coordinator.agentDir();
  mkdirSync(join(dir, "pi-bots"));
  chmodSync(join(dir, "pi-bots"), 0o777);
  chmodSync(dir, 0o755);
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /allows other writers/);
    assert.ok(!error.message.includes(dir));
    assert.doesNotMatch(error.message, /pending operation|reinstall|registration directory/);
    return true;
  });
});
