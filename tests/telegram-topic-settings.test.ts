import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { configurationNotice } from "../extensions/presentation.ts";
import { selectSettingsAction, type SettingsRow } from "../extensions/settings.ts";
import { telegramSettings } from "../extensions/telegram/settings.ts";

initTheme("dark");

function fixture() {
  const account = { botId: "710", username: "example_bot", name: "Example", role: "agent", mode: "shared" };
  const assignment = { assignmentId: "current", revision: "revision", paused: true, writesEnabled: true, uploadsEnabled: false };
  const here = { sessionId: "a", sessionFile: "a.jsonl", topicId: 101, title: "Work", assignment };
  const sibling = { sessionId: "b", sessionFile: "b.jsonl", topicId: 202, title: "Sibling" };
  const snapshot = { botId: account.botId, generation: "generation", operator: { chatId: "42" }, links: [here, sibling], attempts: [] };
  const notices: string[] = [];
  const prompts: string[] = [];
  const accounts = {
    list: () => [account, { ...account, botId: "711", username: "other_bot", name: "Other" }], reservations: () => [], staleLocks: () => [{ name: "runtime-710" }],
    topics: { snapshot: () => snapshot },
  };
  const b = {
    id: here.sessionId, file: here.sessionFile, telegram: {},
    coordinator: { registry: () => accounts, bound: () => true, agentDir: () => "unused" },
    ctx: { sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
      ui: { notify: (message: string) => notices.push(message),
        confirm: (_title: string, message: string) => { prompts.push(message); return false; } } },
    state: { messages: {}, telegram: { active: false, config: {
      botId: account.botId, operatorId: "42", assignmentId: assignment.assignmentId, privateTopicId: 101,
      chats: { "42": "now" }, senders: { "42": "now" }, writesEnabled: true,
    } } },
  } as unknown as SessionRuntime;
  const inspect = async (...choices: string[]) => {
    const views: (readonly SettingsRow[])[] = [];
    await telegramSettings(async (_ctx, _signal, _title, rows) => {
      views.push(rows);
      return choices.shift();
    }, b, new AbortController().signal);
    return views;
  };
  return { b, here, snapshot, notices, prompts, inspect, account, accounts };
}

test("shared receiver contention does not hide topic controls or expose sibling routes to the model", async () => {
  const { b, notices, inspect, prompts } = fixture();
  const [list, detail] = await inspect("710", "open", "uploads");
  assert.match(list[0].label, /Example.*@example_bot/);
  assert.match(list[0].value!, /Shared.*2 topics/);
  assert.match(detail.find(row => row.id === "open")!.value!, /Work.*Paused/);
  assert.match(detail.find(row => row.id === "lifecycle")!.description!, /Messages wait while paused/);
  assert.ok(!detail.some(row => ["chats", "group-link", "move", "remove"].includes(row.id)));
  assert.deepEqual(notices, ["https://t.me/example_bot/101"]);
  assert.match(prompts[0], /only to this topic assignment/);
  const notice = configurationNotice(b, b.ctx)!.message.content;
  assert.match(notice, /telegram:710:42:101"/);
  assert.doesNotMatch(notice, /Sibling|:202|:0"|b\.jsonl/);
});

test("Linked sessions requires independent stopped-writer confirmation for exact unfinished entries", async () => {
  const { b, accounts, snapshot, inspect, prompts } = fixture();
  const provisional = { pid: 123, nonce: "writer" };
  const sibling = snapshot.links[1];
  Object.assign(sibling, { assignment: { provisional }, attemptId: "linked" });
  const attempt = { title: "Pending", sessionId: "c", sessionFile: "c.jsonl", status: "pending", attemptId: "pending", provisional };
  Object.assign(snapshot, { attempts: [attempt] });
  const retired: unknown[] = [];
  Object.assign(accounts.topics, { retireProvisional(target: unknown, entry: unknown, fence: () => boolean) {
    assert.equal(target, snapshot);
    assert.ok(fence());
    retired.push(entry);
  } });
  await inspect("710", "sessions", "202", "pending");
  assert.deepEqual(retired, []);
  assert.match(prompts[0], /Topic 202.*Session b.*b.jsonl.*independently verified.*PID 123.*not proof/s);
  assert.match(prompts[1], /Pending.*Session c.*c.jsonl/s);
  b.ctx.ui.confirm = async () => true;
  await inspect("710", "sessions", "pending");
  await inspect("710", "sessions", "202");
  assert.deepEqual(retired, [attempt, sibling]);
});

test("token verification permits only exact local recovery, never a live connection or replacement topic", async () => {
  const { b, account, accounts, here, snapshot, inspect, notices, prompts } = fixture();
  Object.assign(account, { needsAttention: true });
  b.state = undefined;
  const session = { sessionId: b.id, sessionFile: b.file };
  const scope = { ...session, botId: account.botId, generation: snapshot.generation, chatId: "42",
    topicId: here.topicId, assignmentId: here.assignment.assignmentId, revision: here.assignment.revision, operatorRevision: undefined };
  const actions: string[] = [];
  Object.assign(accounts.topics, {
    snapshot: () => assert.fail("live snapshot"),
    disconnectSnapshot: () => snapshot,
    forSession: (_session: unknown, options: unknown) => {
      assert.deepEqual(options, { localOnly: true });
      return scope;
    },
    disconnect: (observed: unknown, fence: () => boolean) => {
      assert.deepEqual(observed, scope);
      assert.ok(fence());
      actions.push("disconnect");
      Reflect.deleteProperty(here, "assignment");
    },
    abandon: (target: unknown, owner: unknown, attempt: string, fence: () => boolean) => {
      assert.equal(target, snapshot);
      assert.deepEqual(owner, session);
      assert.ok(fence());
      actions.push(attempt);
    },
  });
  Object.assign(b, { inbox: { peekState: () => undefined }, writer: {} });
  Object.assign(b.coordinator, { claimWriter: () => true, persisted: () => true, serialized: (run: () => void) => run() });
  Object.assign(b.ctx.ui, { confirm: (_title: string, message: string) => { prompts.push(message); return true; } });
  const [, local, dormant] = await inspect("710", "disconnect");
  assert.deepEqual(local.map(r => r.id), ["disconnect", "sessions", "release"]);
  assert.deepEqual(dormant.map(r => r.id), ["sessions", "release"]);
  snapshot.links.shift();
  Object.assign(snapshot, { attempts: [{ ...session, sessionFile: "other.jsonl", status: "pending", attemptId: "wrong" },
    { ...session, status: "pending", attemptId: "exact" }] });
  const [, pending] = await inspect("710", "abandon");
  assert.deepEqual(pending.map(r => r.id), ["abandon", "sessions", "release"]);
  assert.match(prompts[1], /already exist.*No replacement or replay.*duplicate/);
  assert.deepEqual(notices, []);
  assert.deepEqual(actions, ["disconnect", "exact"]);
});

test("one mode choice precedes creation or import; Back restores the originating action", async () => {
  const { b, notices, prompts } = fixture();
  for (const action of ["create", "import"]) {
    const focus: (string | undefined)[] = [];
    await telegramSettings(async (_ctx, _signal, _title, rows, selected) => {
      focus.push(selected);
      if (focus.length === 2) {
        assert.deepEqual(rows.map(row => row.id), ["dedicated", "shared"]);
        assert.match(rows[1].description!, /No groups.*session\/fork.*queue.*15%/);
      } else {
        assert.deepEqual(rows.map(row => row.id), ["710", "711", "create", "import"]);
      }
      return focus.length === 1 ? action : undefined;
    }, b, new AbortController().signal);
    assert.deepEqual(focus, ["710", undefined, action]);
  }
  assert.deepEqual(notices, []);
  assert.deepEqual(prompts, []);
});

test("shared setup discloses the Stars purchase fee before changing native settings", async () => {
  const { snapshot, prompts, notices, inspect } = fixture();
  Reflect.deleteProperty(snapshot, "operator");
  snapshot.links.length = 0;
  await inspect("710", "setup");
  assert.match(prompts[0], /15% of Stars purchases.*not a message fee/);
  assert.deepEqual(notices, []);
});

test("dormant links offer reuse, while ambiguous creation requires deliberate recovery", async () => {
  const { b, snapshot, here, inspect, prompts } = fixture();
  Reflect.deleteProperty(here, "assignment");
  const [, detail] = await inspect("710");
  assert.match(detail[0].description!, /Reuse Work/);
  assert.match(detail[0].description!, /Operator 42/);
  snapshot.links.shift();
  Object.assign(snapshot, { attempts: [{ ...here, status: "pending" }] });
  b.state = undefined;
  const [, recovery] = await inspect("710", "replacement");
  assert.deepEqual(recovery.slice(0, 2).map(row => row.id), ["recover", "replacement"]);
  assert.match(prompts[0], /original may exist/);
});

test("a switch discloses the old connection once, before making a claim", async () => {
  const { b, here, inspect, prompts, notices } = fixture();
  Reflect.deleteProperty(here, "assignment");
  b.state!.telegram!.config.botId = "711";
  const [, detail] = await inspect("710", "connect");
  assert.match(detail[0].label, /Switch/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Disconnect Other.*history.*won’t transfer.*may finish.*Operator 42/);
  assert.deepEqual(notices, []);
});

test("switch approval tolerates display updates but not changed authority", async () => {
  const { b, here, inspect, notices } = fixture();
  Reflect.deleteProperty(here, "assignment");
  const config = b.state!.telegram!.config;
  config.botId = "711";
  let claims = 0;
  Object.assign(b.coordinator, { connectTopic: () => { claims++; } });
  Object.assign(b.ctx.ui, { confirm: () => {
    Object.assign(config, claims ? { assignmentId: "changed" } : { metadata: { self: { name: "New name" } } });
    return true;
  } });
  await inspect("710", "connect", "connect");
  assert.equal(claims, 1);
  assert.deepEqual(notices, ["Telegram changed. Review the connection again."]);
});

test("shared setup, connection and paused details remain accessible after resizing a short terminal", async () => {
  const { b, here, inspect } = fixture();
  const [list, modes] = await inspect("import");
  const [, rows] = await inspect("710");
  Reflect.deleteProperty(here, "assignment");
  const [, connect] = await inspect("710");
  let expected: RegExp;
  Object.assign(b.ctx.ui, { custom(factory: (tui: unknown, theme: Theme, keys: unknown, done: () => void) => Component) {
    const theme = { fg: (_token: string, value: string) => value } as Theme;
    const component = factory({ terminal: { rows: 15 } }, theme, {}, () => {});
    for (const width of [80, 32, 46, 80]) {
      const lines = component.render(width);
      assert.ok(lines.length <= 15, String(lines.length));
      const screen = stripVTControlCharacters(lines.join("")).replace(/\s/g, "");
      assert.match(screen, expected);
    }
  } });
  const signal = new AbortController().signal;
  expected = /Shared.*Here.*2topics/;
  await selectSettingsAction(b.ctx, signal, "Pi Bots settings › Telegram · Changes apply immediately", list, "710");
  expected = /Work.*Paused.*https:\/\/t.me\/example_bot\/101/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", rows, "open");
  expected = /Nogroups.*15%Stars/;
  await selectSettingsAction(b.ctx, signal, "Telegram › Import bot", modes, "shared");
  expected = /ReuseWork.*Operator42.*typingoff/;
  await selectSettingsAction(b.ctx, signal, "Shared · @example_bot", connect, "connect");
});
