import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { selectSettingsAction } from "../extensions/settings.ts";
import { SlackAccounts, slackConfig } from "../extensions/slack/accounts.ts";
import { SlackProvision, type SlackIntent } from "../extensions/slack/provision.ts";
import { slackSettings, type SlackControls } from "../extensions/slack/settings.ts";
import { SlackClient } from "../extensions/slack/slack.ts";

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
      component.handleInput?.(secret ? "\r" : "\x1b");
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
      case "conversations.info": return { channel: options.body?.channel === "D1" ?
        { id: "D1", is_im: true, is_archived: false, user: "U2" } :
        { id: "C1", is_channel: true, is_im: false, is_mpim: false, is_archived: false, is_shared: false, is_member: true } };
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
  return { accounts, b, run, register, view, prompts, secrets, inputs, answers, screens };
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

test("Slack move is explicit, paused grants verify membership and local removal follows disconnect", async t => {
  const f = setup(t);
  await f.register();
  const s = f.accounts.bindingSnapshot("T1-A1");
  await f.accounts.claimBinding(s, { sessionId: "other" }, await f.accounts.pair(s, "U2"));
  await f.run("T1-A1");
  assert.equal(f.accounts.reservation("T1-A1")?.sessionId, "other");
  f.answers.push(true, true, true);
  await f.run("T1-A1");
  assert.equal(f.accounts.reservation("T1-A1")?.sessionId, "local");
  f.inputs.push("C2", "C1");
  await assert.rejects(f.run("toggle", "scope", "add", "all"), /membership/);
  await f.run("scope", "add", "all");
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

test("Manager setup, creation and scoped deletion use fresh masked credentials; managed DM needs no challenge", async t => {
  const f = setup(t);
  const state: ReturnType<SlackProvision["status"]> = { managed: [] };
  t.mock.method(SlackProvision.prototype, "status", () => state);
  const configure = t.mock.method(SlackProvision.prototype, "configure", async () => { state.manager = manager; return manager; });
  const create = t.mock.method(SlackProvision.prototype, "create", async () => {
    await f.register(); state.managed.push("A1"); return { account, icon: false };
  });
  const remove = t.mock.method(SlackProvision.prototype, "delete", async () => {});
  f.inputs.push("T1", "Orbit");
  f.secrets.push("xoxp-first", "xoxp-second");
  f.answers.push(true, true);
  await f.run("manager", "ready", "create");
  assert.equal(configure.mock.calls[0].arguments[1], "xoxp-first");
  assert.equal(create.mock.calls[0].arguments[1], "xoxp-second");
  assert.ok(f.prompts.some(p => p.includes("icon not confirmed")));
  assert.equal(f.b.state?.slack?.config.operatorId, "U2");
  f.answers.push(true);
  await f.run("disconnect");
  await f.run("delete", "A1");
  assert.equal(remove.mock.callCount(), 0);
  f.answers.push(true);
  f.secrets.push("xoxp-third");
  await f.run("delete", "A1");
  assert.deepEqual(remove.mock.calls[0].arguments.slice(0, 2), ["A1", "xoxp-third"]);
  assert.doesNotMatch(f.screens.join(" "), /xoxp-/);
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
