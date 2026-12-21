import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { TelegramAccounts } from "../extensions/telegram/accounts.ts";
import {
  commitTelegramDisplayName, displayNameTitleChanged, registerManaged, requestTelegramDisplayName,
  telegramDisplayNameSnapshot,
} from "../extensions/telegram/runtime.ts";
import { TelegramClient, TelegramError } from "../extensions/telegram/telegram.ts";
import type { NamingRecord } from "../extensions/core/display-name.ts";
import type { SessionRuntime } from "../extensions/core/session.ts";

const token = "123:synthetic_test_token";
const ok = (result: unknown) => Response.json({ ok: true, result });
const assignmentId = "assignment-1";
const enter = "\r";

function clientFixture(fn: (method: string, body: unknown) => Response | Promise<Response>): TelegramClient {
  return new TelegramClient(token, async (input, init) => {
    const url = new URL(String(input));
    return fn(url.pathname.split("/")[2], typeof init?.body === "string" ? JSON.parse(init.body) as unknown : init?.body);
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail("condition not observed");
}

test("getMyName reads only the default slot without a local length budget; setMyName sends only the default name", async () => {
  const long = "x".repeat(200);
  const bodies: unknown[] = [];
  const client = clientFixture((method, body) => {
    bodies.push(body);
    if (method === "getMyName") return ok({ name: long });
    if (method === "setMyName") return ok(true);
    throw new Error("unexpected " + method);
  });
  assert.equal(await client.getMyName(), long);
  await client.setMyName("Nova · Pi Bots");
  assert.deepEqual(bodies, [{}, { name: "Nova · Pi Bots" }]);
  await assert.rejects(client.setMyName(""), { kind: "invalid_request" });
  await assert.rejects(client.setMyName("x".repeat(65)), { kind: "invalid_request" });
  const unconfirmed = clientFixture(method => method === "setMyName" ? ok(false) : ok({ name: "Bot" }));
  await assert.rejects(unconfirmed.setMyName("Nova"), { kind: "invalid_response" });
  const extra = clientFixture(() => ok({ name: "Bot", language_code: "en" }));
  await assert.rejects(extra.getMyName(), { kind: "invalid_response" });
});

function realAccounts(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-bots-tg-names-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetcher: typeof fetch = async (input) => {
    const method = new URL(String(input)).pathname.split("/")[2];
    if (method === "getMe") return ok({ id: 123, is_bot: true, first_name: "Fixture", username: "FixtureBot", can_join_groups: true, can_read_all_group_messages: true, can_manage_bots: false });
    if (method === "getWebhookInfo") return ok({ url: "" });
    if (method === "getMyName") return ok({ name: "Fixture · Pi Bots" });
    throw new Error("unexpected " + method);
  };
  return { dir, root: join(dir, "pi-bots", "telegram"), accounts: new TelegramAccounts(dir, fetcher) };
}

test("naming record persists beside credentials, migrates only on matching rotation, fails closed otherwise and is removed with the bot", async t => {
  const { dir, root, accounts } = realAccounts(t);
  const orphan: NamingRecord = { v: 1, generation: "stale-gen", revision: "rev-0", generatedName: "Nova",
    source: "{bot_name} · Pi Bots", targets: { default: { expected: "Fixture · Pi Bots" } } };
  mkdirSync(join(dir, "pi-bots"), { recursive: true, mode: 0o700 });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "name-123"), JSON.stringify(orphan), { mode: 0o600 });
  await accounts.importToken(token);
  assert.equal(accounts.nameRecordStatus("123"), "absent");
  const generation = accounts.nameGeneration("123");
  const record: NamingRecord = { ...orphan, generation, revision: "rev-1", targets: { default: { expected: "Fixture · Pi Bots", previous: "Older Name", pending: { operationId: "op-1", revision: "rev-1", before: "Older Name", desired: "Nova · Pi Bots", assignmentId: "assignment-1" } } } };
  await accounts.saveNameRecord("123", generation, "", record);
  assert.deepEqual(accounts.nameRecord("123"), record);
  await assert.rejects(accounts.saveNameRecord("123", generation, "stale", { ...record, revision: "rev-2" }));
  const withOverride: NamingRecord = { ...record, revision: "rev-3", targets: { default: { expected: "x", override: true } } };
  await assert.rejects(accounts.saveNameRecord("123", generation, "rev-1", withOverride));
  await accounts.importToken(token, { replaceBotId: "123" });
  const migrated = accounts.nameRecord("123");
  assert.equal(migrated?.generatedName, "Nova");
  assert.equal(migrated?.targets.default?.pending?.operationId, "op-1");
  assert.notEqual(migrated?.generation, generation);
  assert.equal(migrated?.generation, accounts.nameGeneration("123"));
  const unknown: NamingRecord = { ...record, generation: "unknown-gen", revision: "rev-9" };
  writeFileSync(join(root, "name-123"), JSON.stringify(unknown), { mode: 0o600 });
  await accounts.importToken(token, { replaceBotId: "123" });
  assert.equal(accounts.nameRecordStatus("123"), "malformed");
  assert.equal(JSON.parse(readFileSync(join(root, "name-123"), "utf8")).generation, "unknown-gen");
  accounts.remove("123");
  assert.equal(existsSync(join(root, "name-123")), false);
});

type FakeNameClient = {
  name: string; sets: string[]; fail?: Error; reads?: number;
  gate?: Promise<void>; release?: () => void; failRead?: Error;
  failPendingSave?: boolean; failCommitSave?: boolean; abortAtSaveEntry?: boolean;
};

function nameHarness(record: NamingRecord | undefined, client: FakeNameClient) {
  let current = record ? structuredClone(record) : undefined;
  const hooks = { save: undefined as ((next: NamingRecord) => void) | undefined };
  const operation = {
    identity: { botId: "123", username: "FixtureBot" },
    client: {
      async getMyName() {
        client.reads = (client.reads ?? 0) + 1;
        if (client.gate) await client.gate;
        if (client.failRead) throw client.failRead;
        return client.name;
      },
      async setMyName(name: string) {
        client.sets.push(name);
        if (client.fail) throw client.fail;
        client.name = name;
      },
    },
    fence: () => true,
    close: async () => undefined,
  };
  const run = { controller: new AbortController(), ready: true, operation, writes: new Map() };
  const notices: string[] = [];
  const accounts = {
    nameRecordStatus: () => current === undefined ? "absent" as const : "valid" as const,
    nameRecord: () => current ? structuredClone(current) : undefined,
    saveNameRecord: async (_botId: string, generation: string, revision: string, next: NamingRecord, signal?: AbortSignal) => {
      if (client.abortAtSaveEntry) { client.abortAtSaveEntry = false; run.controller.abort(); }
      if (signal?.aborted) throw signal.reason ?? new Error("cancelled");
      assert.equal(generation, "gen-1");
      assert.equal((current?.revision ?? "") === revision, true);
      if (client.failPendingSave && next.targets.default?.pending) throw new Error("storage unavailable");
      if (client.failCommitSave && !next.targets.default?.pending && next.targets.default?.previous !== undefined) throw new Error("storage unavailable after write");
      current = structuredClone(next);
      hooks.save?.(next);
      return next;
    },
    nameGeneration: () => "gen-1",
  };
  const state = { telegram: { active: true, policyRevision: "policy-1", config: { botId: "123", assignmentId } } };
  const b = {
    id: "session", file: "file", state, telegram: { run },
    ctx: {
      cwd: "/tmp/project",
      ui: { notify: (message: string) => notices.push(message) },
      sessionManager: { getSessionId: () => "session", getSessionFile: () => "file", getSessionName: () => "My Title" },
    },
    coordinator: { bound: () => true, registry: () => accounts },
  } as unknown as SessionRuntime;
  return { b, run, operation, notices, hooks,
    setRecord: (next: NamingRecord | undefined) => { current = next ? structuredClone(next) : undefined; },
    current: () => current };
}

const dynamicRecord = (overrides: Partial<NamingRecord> = {}): NamingRecord => ({
  v: 1, generation: "gen-1", revision: "rev-1", generatedName: "Nova", source: "{bot_name} · Pi Bots",
  targets: { default: { expected: "Old Name" } }, ...overrides,
});

test("unmanaged bots do no naming I/O; dynamic names write once and a lagging read holds instead of overwriting", async () => {
  const absentClient: FakeNameClient = { name: "Old Name", sets: [] };
  const absent = nameHarness(undefined, absentClient);
  await requestTelegramDisplayName(absent.b);
  assert.deepEqual(absentClient.sets, []);
  assert.equal(absentClient.reads ?? 0, 0);

  const client: FakeNameClient = { name: "Old Name", sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ["Nova · Pi Bots"]);
  assert.equal(h.current()?.targets.default?.expected, "Nova · Pi Bots");
  assert.equal(h.current()?.targets.default?.previous, "Old Name");
  assert.equal(h.current()?.targets.default?.pending, undefined);

  client.name = "Old Name";
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ["Nova · Pi Bots"]);
  assert.equal(h.current()?.source, "{bot_name} · Pi Bots");
  assert.ok(h.notices.some(message => message.includes("not been confirmed yet")));

  client.name = "Human Rename";
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ["Nova · Pi Bots"]);
  assert.equal(h.current()?.source, undefined);
  assert.equal(h.current()?.targets.default?.expected, "Human Rename");
  assert.ok(h.notices.some(message => message.includes("outside Pi Bots")));
});

test("pending before always holds, exact desired converges, and prior-assignment pending reconciles under current authority", async () => {
  const pending: NamingRecord = { ...dynamicRecord(), targets: { default: { expected: "A", pending: { operationId: "op-1", revision: "rev-1", before: "A", desired: "Nova · Pi Bots", assignmentId } } } };
  const holdClient: FakeNameClient = { name: "A", sets: [] };
  const hold = nameHarness(pending, holdClient);
  await requestTelegramDisplayName(hold.b);
  assert.deepEqual(holdClient.sets, []);
  assert.equal(hold.current()?.targets.default?.pending?.operationId, "op-1");
  assert.ok(hold.notices.some(message => message.includes("not been confirmed yet")));

  const doneClient: FakeNameClient = { name: "Nova · Pi Bots", sets: [] };
  const done = nameHarness(pending, doneClient);
  await requestTelegramDisplayName(done.b);
  assert.deepEqual(doneClient.sets, []);
  assert.equal(done.current()?.targets.default?.pending, undefined);
  assert.equal(done.current()?.targets.default?.expected, "Nova · Pi Bots");

  const moved: NamingRecord = { ...pending, targets: { default: { expected: "A", pending: { operationId: "op-2", revision: "rev-1", before: "A", desired: "Nova · Pi Bots", assignmentId: "previous-assignment" } } } };
  const movedClient: FakeNameClient = { name: "Nova · Pi Bots", sets: [] };
  const mh = nameHarness(moved, movedClient);
  await requestTelegramDisplayName(mh.b);
  assert.deepEqual(movedClient.sets, []);
  assert.equal(mh.current()?.targets.default?.pending, undefined);
  assert.ok(mh.notices.some(message => message.includes("previous session assignment")));
});

test("rate limit persists a cooldown and the coalescer wake retries unaided after controlled time", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const client: FakeNameClient = { name: "Old Name", sets: [], fail: new TelegramError("rate_limited", true, 30) };
    const h = nameHarness(dynamicRecord(), client);
    await requestTelegramDisplayName(h.b);
    assert.deepEqual(client.sets, ["Nova · Pi Bots"]);
    assert.equal(h.current()?.targets.default?.pending, undefined);
    assert.ok((h.current()?.targets.default?.cooldownUntil ?? 0) > Date.now());
    client.fail = undefined;
    t.mock.timers.tick(30_000);
    await until(() => client.sets.length === 2);
    assert.deepEqual(client.sets, ["Nova · Pi Bots", "Nova · Pi Bots"]);
    assert.equal(h.current()?.targets.default?.expected, "Nova · Pi Bots");
    assert.equal(h.current()?.targets.default?.pending, undefined);
  } finally { t.mock.timers.reset(); }
});

test("a revision committed during a deferred provider read is never overwritten by the stale render", async () => {
  const client: FakeNameClient = { name: "Old Name", sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  let release!: () => void;
  client.gate = new Promise<void>(resolve => { release = resolve; });
  const pending = requestTelegramDisplayName(h.b);
  await until(() => (client.reads ?? 0) > 0);
  h.setRecord(dynamicRecord({ revision: "rev-2", generatedName: "Echo" }));
  release();
  client.gate = undefined;
  await pending;
  assert.deepEqual(client.sets, []);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ["Echo · Pi Bots"]);
});

test("explicit dynamic edits are serialized behind an in-flight reconcile", async () => {
  const client: FakeNameClient = { name: "Old Name", sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  const snapshot = await telegramDisplayNameSnapshot(h.b);
  let release!: () => void;
  client.gate = new Promise<void>(resolve => { release = resolve; });
  const running = requestTelegramDisplayName(h.b);
  await until(() => (client.reads ?? 0) > 1);
  const committing = commitTelegramDisplayName(h.b, { kind: "dynamic", source: "{bot_name} !", parts: ["{bot_name} !"], previewedValue: "Nova !" }, snapshot);
  release();
  client.gate = undefined;
  await running;
  await assert.rejects(committing, /changed\. Reopen/);
  const fresh = await telegramDisplayNameSnapshot(h.b);
  const outcomes = await commitTelegramDisplayName(h.b, { kind: "dynamic", source: "{bot_name} !", parts: ["{bot_name} !"], previewedValue: "Nova !" }, fresh);
  assert.deepEqual(outcomes, [{ targetId: "default", kind: "saved" }]);
  assert.deepEqual(client.sets, ["Nova · Pi Bots", "Nova !"]);
  assert.equal(h.current()?.source, "{bot_name} !");
});

test("storage failure before dispatch sends nothing; failure after acceptance retains pending until convergence", async () => {
  const client: FakeNameClient = { name: "Old Name", sets: [], failPendingSave: true };
  const h = nameHarness(dynamicRecord(), client);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, []);
  client.failPendingSave = false;
  client.failCommitSave = true;
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ["Nova · Pi Bots"]);
  assert.equal(h.current()?.targets.default?.pending?.desired, "Nova · Pi Bots");
  client.failCommitSave = false;
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ["Nova · Pi Bots"]);
  assert.equal(h.current()?.targets.default?.pending, undefined);
  assert.equal(h.current()?.targets.default?.expected, "Nova · Pi Bots");
});

test("paused receivers and title events without session_name do no naming work", async () => {
  const client: FakeNameClient = { name: "Old Name", sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  h.run.ready = false;
  await requestTelegramDisplayName(h.b);
  displayNameTitleChanged(h.b);
  assert.deepEqual(client.sets, []);
  assert.equal(client.reads ?? 0, 0);
  h.run.ready = true;
  displayNameTitleChanged(h.b);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(client.sets, []);
  assert.equal(client.reads ?? 0, 0);
  const titled = nameHarness(dynamicRecord({ source: "{session_name} · Pi Bots" }), client);
  displayNameTitleChanged(titled.b);
  await until(() => client.sets.length === 1);
  assert.deepEqual(client.sets, ["My Title · Pi Bots"]);
});

test("literal commits stop automation, write once under the snapshot, and snapshot drift is rejected", async () => {
  const client: FakeNameClient = { name: "Old Name", sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  const snapshot = await telegramDisplayNameSnapshot(h.b);
  const outcomes = await commitTelegramDisplayName(h.b, { kind: "literal", value: "Fixed Name", replaceAmbiguous: false }, snapshot);
  assert.deepEqual(outcomes, [{ targetId: "default", kind: "saved" }]);
  assert.deepEqual(client.sets, ["Fixed Name"]);
  assert.equal(h.current()?.source, undefined);
  assert.equal(h.current()?.targets.default?.expected, "Fixed Name");
  assert.equal(h.current()?.targets.default?.previous, "Old Name");
  await assert.rejects(commitTelegramDisplayName(h.b, { kind: "literal", value: "Other", replaceAmbiguous: false }, snapshot));

  const driftClient: FakeNameClient = { name: "Old Name", sets: [] };
  const drift = nameHarness(dynamicRecord(), driftClient);
  const driftSnapshot = await telegramDisplayNameSnapshot(drift.b);
  driftClient.name = "Changed Elsewhere";
  const driftOutcomes = await commitTelegramDisplayName(drift.b, { kind: "literal", value: "Fixed Name", replaceAmbiguous: false }, driftSnapshot);
  assert.deepEqual(driftOutcomes, [{ targetId: "default", kind: "uncertain" }]);
  assert.deepEqual(driftClient.sets, []);
});

const themeStub = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as never;
const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);

type CreationRun = { approve: boolean; observed: string | "fail" | "rendered"; editKeys?: string[]; registeredKind?: "fresh" | "attention" | "recovery" | "replay"; cancelEditor?: boolean };

async function creationRun({ approve, observed, editKeys, registeredKind = "fresh", cancelEditor = false }: CreationRun) {
  const attached: unknown[][] = [];
  const notices: string[] = [];
  const confirms: string[] = [];
  let linked: unknown[] = [];
  let updates = 0;
  const editorViews: ((component: { handleInput?: (data: string) => void }) => void)[] = [
    component => { if (cancelEditor) component.handleInput?.("\x1b"); else for (const key of [...(editKeys ?? []), enter]) component.handleInput?.(key); },
    component => { component.handleInput?.(enter); component.handleInput?.(enter); component.handleInput?.(enter); },
  ];
  const managerOperation = {
    identity: { botId: "200", username: "CreatorBot", canManageBots: true },
    client: {
      async getUpdates() {
        updates++;
        if (updates === 1) return [{ updateId: 5, value: { update_id: 5, managed_bot: {
          user: { id: 42, is_bot: false, first_name: "Creator" },
          bot: { id: 123, is_bot: true, first_name: "New", username: "new_bot" },
        } } }];
        return [];
      },
    },
    fence: () => true,
    close: async () => undefined,
  };
  const registered = { botId: "123", username: "new_bot", role: "agent" as const,
    ...(registeredKind === "attention" ? { needsAttention: true } : {}),
    ...(registeredKind === "fresh" ? { fresh: true } : {}),
    ...(registeredKind === "recovery" ? {} : { managedSetup: { managerId: "200", creatorId: "42", managerGeneration: "mgen", generation: "gen-new", botId: "123" } }) };
  const accounts = {
    open: async () => managerOperation,
    managedBotLink: (operation: unknown, suggested: string | undefined, name: string | undefined, nickname: string | undefined) => {
      linked = [operation, suggested, name, nickname];
      return "https://t.me/newbot/CreatorBot";
    },
    registerManaged: async () => registered,
    observedDisplayName: async () => {
      if (observed === "fail") throw new TelegramError("unavailable");
      return observed === "rendered" ? linked[2] as string : observed;
    },
    attachCreatedDisplayName: async (...args: unknown[]) => { attached.push(args); },
  };
  const b = {
    id: "session", telegram: {}, cwd: "/tmp/project",
    ctx: {
      cwd: "/tmp/project",
      sessionManager: { getSessionName: () => "My Title" },
      ui: {
        custom(factory: (tui: unknown, theme: never, keys: KeybindingsManager, done: (value: unknown) => void) => { handleInput?: (data: string) => void }) {
          const interact = editorViews.shift();
          assert.ok(interact, "unexpected custom view");
          const results: unknown[] = [];
          const component = factory({ terminal: { rows: 24 }, requestRender() {} }, themeStub, keybindings, result => results.push(result));
          interact(component);
          return Promise.resolve(results[0]);
        },
        select: (_title: string, _options: string[], options?: { signal?: AbortSignal }) => new Promise<string>(resolve => {
          options?.signal?.addEventListener("abort", () => resolve("Cancel"), { once: true });
        }),
        confirm: async (title: string, message: string) => { confirms.push(title + "\n" + message); return approve; },
        notify: (message: string) => notices.push(message),
      },
    },
    coordinator: { bound: () => true, registry: () => accounts },
  } as unknown as SessionRuntime;
  const result = await registerManaged(b, { botId: "200", username: "CreatorBot", role: "manager" }, new AbortController().signal);
  return { result, attached, notices, confirms, linked, editorViews };
}

test("creation editor disclosure precedes the link and one word drives handle, rendered name and approved source", async () => {
  const approved = await creationRun({ approve: true, observed: "rendered" });
  assert.equal(approved.result?.botId, "123");
  assert.equal(approved.linked.length, 4);
  const nickname = approved.linked[3] as string;
  assert.equal(approved.linked[2], nickname + " · Pi Bots");
  assert.equal(approved.attached.length, 1);
  assert.equal(approved.attached[0][1], nickname);
  assert.equal(approved.attached[0][2], "{bot_name} · Pi Bots");
  assert.equal(approved.attached[0][3], approved.linked[2]);
  assert.match(approved.confirms[0], /new_bot/);
  assert.match(approved.confirms[0], /123/);

  const declined = await creationRun({ approve: false, observed: "rendered" });
  assert.equal(declined.attached[0][2], undefined);
  assert.equal(declined.attached[0][1], declined.linked[3]);

  const edited = await creationRun({ approve: true, observed: "rendered", editKeys: ["!"] });
  assert.equal(edited.linked[2], (edited.linked[3] as string) + " · Pi Bots!");
  assert.equal(edited.attached[0][2], "{bot_name} · Pi Bots!");
  assert.equal(edited.attached[0][1], edited.linked[3]);
});

test("creation never attaches the word or automation to a manually changed or unverifiable name", async () => {
  const manual = await creationRun({ approve: true, observed: "Edited Elsewhere" });
  assert.deepEqual(manual.attached, []);
  assert.ok(manual.notices.some(message => message.includes("left unchanged") && message.includes("no automatic naming was attached")));

  const unverifiable = await creationRun({ approve: true, observed: "fail" });
  assert.deepEqual(unverifiable.attached, []);
  assert.ok(unverifiable.notices.some(message => message.includes("could not be verified")));
});

test("creation attaches nothing for recovery, rotation-flagged or cancelled attempts", async () => {
  const replay = await creationRun({ approve: true, observed: "rendered", registeredKind: "replay" });
  assert.deepEqual(replay.attached, []);
  assert.deepEqual(replay.confirms, []);
  const recovery = await creationRun({ approve: true, observed: "rendered", registeredKind: "recovery" });
  assert.deepEqual(recovery.attached, []);
  assert.deepEqual(recovery.confirms, []);
  const attention = await creationRun({ approve: true, observed: "rendered", registeredKind: "attention" });
  assert.deepEqual(attention.attached, []);
  assert.deepEqual(attention.confirms, []);
  const cancelled = await creationRun({ approve: true, observed: "rendered", cancelEditor: true });
  assert.equal(cancelled.result, undefined);
  assert.deepEqual(cancelled.linked, []);
  assert.deepEqual(cancelled.attached, []);
});

test("creation attach rechecks manager generation, creator and fresh registration", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-bots-tg-create-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetcher: typeof fetch = async (input) => {
    const [, credential, method] = new URL(String(input)).pathname.split("/");
    const id = Number(credential.slice(3).split(":")[0]);
    if (method === "getMe") return ok({ id, is_bot: true, first_name: "Fixture", username: id === 200 ? "CreatorBot" : "FixtureBot", can_join_groups: true, can_read_all_group_messages: true, can_manage_bots: id === 200 });
    if (method === "getWebhookInfo") return ok({ url: "" });
    if (method === "getManagedBotToken") return ok(token);
    if (method === "setMySettings") return ok(true);
    if (method === "getMyName") return ok({ name: "Nova \u00b7 Pi Bots" });
    throw new Error("unexpected " + method);
  };
  const accounts = new TelegramAccounts(dir, fetcher);
  await accounts.importToken("200:fixture_manager", { role: "manager" });
  const manager = await accounts.open("200");
  accounts.setManagerCreator(manager, "42");
  const registered = await accounts.registerManaged(manager, { kind: "managed_bot", updateId: 5, creatorId: "42", botId: "123" } as never);
  assert.ok(registered?.managedSetup);
  const setup = registered.managedSetup;
  const attached = await accounts.attachCreatedDisplayName(setup, "Nova", "{bot_name} \u00b7 Pi Bots", "Nova \u00b7 Pi Bots");
  assert.equal(attached.source, "{bot_name} \u00b7 Pi Bots");
  await assert.rejects(accounts.attachCreatedDisplayName({ ...setup, creatorId: "99" }, "Nova", undefined, "Nova \u00b7 Pi Bots"));
  await assert.rejects(accounts.attachCreatedDisplayName({ ...setup, managerGeneration: "stale" }, "Nova", undefined, "Nova \u00b7 Pi Bots"));
  await assert.rejects(accounts.attachCreatedDisplayName({ ...setup, generation: "stale" }, "Nova", undefined, "Nova \u00b7 Pi Bots"));
  await manager.close();
});

test('Telegram settings row shows the latest verified name inline with structured variable help', async () => {
  const { telegramSettings } = await import('../extensions/telegram/settings.ts');
  const at = new Date().toISOString();
  const owner = { sessionId: 'session', assignmentId };
  const config = { botId: '123', assignmentId, writesEnabled: true, chats: { '42': at }, senders: { '42': at } };
  const read = () => { const { assignmentId: _a, ...fields } = config; return { revision: 'policy-1', policy: fields }; };
  const snapshot = () => ({ configuration: read(), generation: 'gen-1', reservation: owner });
  const record: NamingRecord = { v: 1, generation: 'gen-1', revision: 'rev-1', generatedName: 'Nova', source: '{bot_name} \u00b7 Pi Bots', targets: { default: { expected: 'Verified Name' } } };
  const registry = {
    list: () => [{ botId: '123', username: 'FixtureBot', role: 'agent' }],
    reservations: () => [{ botId: '123', reservation: owner }], reservation: () => owner, staleLocks: () => [],
    previewBinding: snapshot, bindingSnapshot: snapshot, removalSnapshot: snapshot,
    nameRecordStatus: () => 'valid', nameRecord: () => structuredClone(record), nameGeneration: () => 'gen-1',
  };
  const state = { telegram: { active: false, activatedAt: at, policyRevision: 'policy-1', config } };
  const b = {
    id: 'session', file: 'file', state, telegram: {},
    ctx: { ui: { notify: () => undefined, confirm: async () => true } },
    inbox: { peekState: () => state },
    coordinator: { registry: () => registry, bound: () => true, serialized: (work: () => Promise<unknown>) => work(), reconcile() {}, schedulePump() {}, status() {}, commit: () => true },
  } as unknown as SessionRuntime;
  let menuRows: readonly { id: string; value?: string; description?: string | readonly string[] }[] = [];
  const actions: (string | undefined)[] = ['123', undefined];
  await telegramSettings(async (_ctx, _signal, _title, rows) => {
    if (rows.some(row => row.id === 'display-name')) menuRows = rows;
    return actions.shift();
  }, b, new AbortController().signal);
  const row = menuRows.find(item => item.id === 'display-name');
  assert.ok(row);
  assert.equal(row.value, 'Verified Name');
  assert.ok(Array.isArray(row.description));
  const help = (row.description as readonly string[]).join('\n');
  assert.match(help, /\{bot_name\}/);
  assert.match(help, /\{git_repo\|cwd_basename\}/);
  assert.match(help, /dedicated language names/);
});

test('dynamic commits never falsely report saved on rejection, cooldown, pending, storage failure or unresolved render', async () => {
  const dynamic = { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' } as const;

  const rejectedClient: FakeNameClient = { name: 'Old Name', sets: [], fail: new TelegramError('rejected', true) };
  const rejected = nameHarness(dynamicRecord(), rejectedClient);
  assert.deepEqual(await commitTelegramDisplayName(rejected.b, dynamic, await telegramDisplayNameSnapshot(rejected.b)), [{ targetId: 'default', kind: 'failed' }]);
  assert.equal(rejected.current()?.targets.default?.rejected, 'Nova \u00b7 Pi Bots');
  assert.equal(rejected.current()?.source, '{bot_name} \u00b7 Pi Bots');
  assert.ok(rejected.notices.some(message => message.includes('rejected the display name')));

  const limitedClient: FakeNameClient = { name: 'Old Name', sets: [], fail: new TelegramError('rate_limited', true, 30) };
  const limited = nameHarness(dynamicRecord(), limitedClient);
  assert.deepEqual(await commitTelegramDisplayName(limited.b, dynamic, await telegramDisplayNameSnapshot(limited.b)), [{ targetId: 'default', kind: 'failed' }]);
  assert.ok((limited.current()?.targets.default?.cooldownUntil ?? 0) > Date.now());
  assert.deepEqual(limitedClient.sets, ['Nova \u00b7 Pi Bots']);

  const pendingClient: FakeNameClient = { name: 'Old Name', sets: [], failCommitSave: true };
  const pending = nameHarness(dynamicRecord(), pendingClient);
  assert.deepEqual(await commitTelegramDisplayName(pending.b, dynamic, await telegramDisplayNameSnapshot(pending.b)), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.ok(pending.current()?.targets.default?.pending);

  const storageClient: FakeNameClient = { name: 'Old Name', sets: [], failPendingSave: true };
  const storage = nameHarness(dynamicRecord(), storageClient);
  assert.deepEqual(await commitTelegramDisplayName(storage.b, dynamic, await telegramDisplayNameSnapshot(storage.b)), [{ targetId: 'default', kind: 'failed' }]);
  assert.deepEqual(storageClient.sets, []);

  const unresolvedClient: FakeNameClient = { name: 'Old Name', sets: [] };
  const unresolved = nameHarness(dynamicRecord(), unresolvedClient);
  const unresolvedOutcomes = await commitTelegramDisplayName(unresolved.b, { kind: 'dynamic', source: '{git_repo}', parts: [['git_repo']], previewedValue: 'project' }, await telegramDisplayNameSnapshot(unresolved.b));
  assert.deepEqual(unresolvedOutcomes, [{ targetId: 'default', kind: 'failed' }]);
  assert.deepEqual(unresolvedClient.sets, []);
  assert.ok(unresolved.notices.some(message => message.includes('{git_repo}')));

  const externalClient: FakeNameClient = { name: 'Old Name', sets: [] };
  const external = nameHarness(dynamicRecord(), externalClient);
  const externalSnapshot = await telegramDisplayNameSnapshot(external.b);
  externalClient.name = 'Human Rename';
  const beforeExternal = structuredClone(external.current());
  assert.deepEqual(await commitTelegramDisplayName(external.b, dynamic, externalSnapshot), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.deepEqual(external.current(), beforeExternal);
  assert.deepEqual(externalClient.sets, []);
});

test('definitive rejection persists rejected desired, suppresses blind retries and clears on explicit edit', async () => {
  const client: FakeNameClient = { name: 'Old Name', sets: [], fail: new TelegramError('rejected', true) };
  const h = nameHarness(dynamicRecord(), client);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots']);
  assert.equal(h.current()?.source, '{bot_name} \u00b7 Pi Bots');
  assert.equal(h.current()?.targets.default?.rejected, 'Nova \u00b7 Pi Bots');
  assert.equal(h.current()?.targets.default?.pending, undefined);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots']);
  client.fail = undefined;
  const snapshot = await telegramDisplayNameSnapshot(h.b);
  const outcomes = await commitTelegramDisplayName(h.b, { kind: 'literal', value: 'Nova \u00b7 Pi Bots', replaceAmbiguous: false }, snapshot);
  assert.deepEqual(outcomes, [{ targetId: 'default', kind: 'saved' }]);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots', 'Nova \u00b7 Pi Bots']);
  assert.equal(h.current()?.targets.default?.rejected, undefined);
});

test('creator mismatch fence preserves the matching record fenced, and revalidation restores it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-tg-fence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetcher: typeof fetch = async (input) => {
    const [, credential, method] = new URL(String(input)).pathname.split('/');
    const id = Number(credential.slice(3).split(':')[0]);
    if (method === 'getMe') return ok({ id, is_bot: true, first_name: 'Fixture', username: id === 200 ? 'CreatorBot' : 'FixtureBot', can_join_groups: true, can_read_all_group_messages: true, can_manage_bots: id === 200 });
    if (method === 'getWebhookInfo') return ok({ url: '' });
    if (method === 'getManagedBotToken') return ok(token);
    if (method === 'setMySettings') return ok(true);
    if (method === 'getMyName') return ok({ name: 'Nova \u00b7 Pi Bots' });
    throw new Error('unexpected ' + method);
  };
  const accounts = new TelegramAccounts(dir, fetcher);
  await accounts.importToken('200:fixture_manager', { role: 'manager' });
  const manager = await accounts.open('200');
  accounts.setManagerCreator(manager, '42');
  const registered = await accounts.registerManaged(manager, { kind: 'managed_bot', updateId: 5, creatorId: '42', botId: '123' } as never);
  assert.equal(registered?.fresh, true);
  assert.ok(registered?.managedSetup);
  const setup = registered.managedSetup;
  const replay = await accounts.registerManaged(manager, { kind: 'managed_bot', updateId: 5, creatorId: '42', botId: '123' } as never);
  assert.equal(replay?.fresh, undefined);
  assert.deepEqual(replay?.managedSetup, setup);
  await accounts.attachCreatedDisplayName(setup, 'Nova', '{bot_name} \u00b7 Pi Bots', 'Nova \u00b7 Pi Bots');
  const generation = accounts.nameGeneration('123');
  const current = accounts.nameRecord('123')!;
  await accounts.saveNameRecord('123', generation, current.revision, { ...current, revision: 'rev-pending', targets: { default: { expected: 'Old Name', pending: { operationId: 'op-1', revision: current.revision, before: 'Old Name', desired: 'Nova \u00b7 Pi Bots', assignmentId: 'assignment-1' } } } });
  const fenced = await accounts.registerManaged(manager, { kind: 'managed_bot', updateId: 6, creatorId: '999', botId: '123' } as never);
  assert.equal(fenced?.needsAttention, true);
  assert.equal(accounts.nameRecordStatus('123'), 'valid');
  const preserved = accounts.nameRecord('123')!;
  assert.equal(preserved.generatedName, 'Nova');
  assert.equal(preserved.source, '{bot_name} \u00b7 Pi Bots');
  assert.equal(preserved.targets.default?.pending?.operationId, 'op-1');
  await assert.rejects(accounts.saveNameRecord('123', preserved.generation, preserved.revision, { ...preserved, revision: 'rev-x' }));
  await assert.rejects(accounts.attachCreatedDisplayName(setup, 'Nova', '{bot_name} \u00b7 Pi Bots', 'Nova \u00b7 Pi Bots'));
  await accounts.importToken(token, { replaceBotId: '123' });
  assert.equal(accounts.nameRecordStatus('123'), 'valid');
  const restored = accounts.nameRecord('123')!;
  assert.equal(restored.generatedName, 'Nova');
  assert.equal(restored.source, '{bot_name} \u00b7 Pi Bots');
  assert.equal(restored.targets.default?.pending?.operationId, 'op-1');
  assert.equal(restored.generation, accounts.nameGeneration('123'));
  await manager.close();
});

test('confirmed Telegram success records the exact submitted value without a read-back, and a later differing observation ends automation without a corrective write', async () => {
  const client: FakeNameClient = { name: 'Old Name', sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots']);
  assert.equal(client.reads, 1);
  assert.equal(h.current()?.targets.default?.expected, 'Nova \u00b7 Pi Bots');
  assert.equal(h.current()?.targets.default?.normalizedFrom, undefined);
  client.name = 'Nova \u00b7 Pi Bots ';
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots']);
  assert.equal(h.current()?.source, undefined);
  assert.equal(h.current()?.targets.default?.expected, 'Nova \u00b7 Pi Bots ');
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots']);
});

test('runtime shortening drops a trailing-whitespace grapheme instead of submitting it', async () => {
  const client: FakeNameClient = { name: 'Old Name', sets: [] };
  const record = dynamicRecord({ source: '{bot_name}' + 'a'.repeat(59) + ' bbbb' });
  const h = nameHarness(record, client);
  await requestTelegramDisplayName(h.b);
  assert.deepEqual(client.sets, ['Nova' + 'a'.repeat(59)]);
  assert.equal(client.sets[0].length, 63);
});

test('edits are rejected unchanged when the provider is unreadable or drifts from the snapshot', async () => {
  const pendingRecord: NamingRecord = { ...dynamicRecord(), targets: { default: { expected: 'A', pending: { operationId: 'op-1', revision: 'rev-1', before: 'A', desired: 'X Name', assignmentId } } } };
  const offlineClient: FakeNameClient = { name: 'A', sets: [], failRead: new TelegramError('unavailable') };
  const offline = nameHarness(pendingRecord, offlineClient);
  const offlineSnapshot = await telegramDisplayNameSnapshot(offline.b);
  assert.equal(offlineSnapshot.observed[0].readable, false);
  const beforeOffline = structuredClone(offline.current());
  assert.deepEqual(await commitTelegramDisplayName(offline.b, { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' }, offlineSnapshot), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.deepEqual(offline.current(), beforeOffline);
  assert.deepEqual(offlineClient.sets, []);

  const driftClient: FakeNameClient = { name: 'Old Name', sets: [] };
  const drift = nameHarness(dynamicRecord(), driftClient);
  const driftSnapshot = await telegramDisplayNameSnapshot(drift.b);
  const beforeDrift = structuredClone(drift.current());
  driftClient.name = 'Changed Elsewhere';
  assert.deepEqual(await commitTelegramDisplayName(drift.b, { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' }, driftSnapshot), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.deepEqual(drift.current(), beforeDrift);
  assert.deepEqual(driftClient.sets, []);
});

test('pause while waiting for the name lock rejects the edit unchanged', async () => {
  const client: FakeNameClient = { name: 'Old Name', sets: [] };
  const h = nameHarness(dynamicRecord(), client);
  const snapshot = await telegramDisplayNameSnapshot(h.b);
  const before = structuredClone(h.current());
  let release!: () => void;
  client.gate = new Promise<void>(resolve => { release = resolve; });
  const running = requestTelegramDisplayName(h.b);
  await until(() => (client.reads ?? 0) > 1);
  const committing = commitTelegramDisplayName(h.b, { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' }, snapshot);
  h.run.ready = false;
  release();
  client.gate = undefined;
  await running;
  assert.deepEqual(await committing, [{ targetId: 'default', kind: 'uncertain' }]);
  assert.deepEqual(h.current(), before);
  assert.deepEqual(client.sets, []);
});

test('verified intentional edit uses the snapshot observation as baseline and clears superseded metadata', async () => {
  const client: FakeNameClient = { name: 'B Name', sets: [] };
  const record: NamingRecord = { v: 1, generation: 'gen-1', revision: 'rev-1', generatedName: 'Nova', targets: { default: { expected: 'A Name', previous: 'Z Name', normalizedFrom: 'A2 Name' } } };
  const h = nameHarness(record, client);
  const snapshot = await telegramDisplayNameSnapshot(h.b);
  const outcomes = await commitTelegramDisplayName(h.b, { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' }, snapshot);
  assert.deepEqual(outcomes, [{ targetId: 'default', kind: 'saved' }]);
  assert.deepEqual(client.sets, ['Nova \u00b7 Pi Bots']);
  assert.equal(h.current()?.source, '{bot_name} \u00b7 Pi Bots');
  assert.equal(h.current()?.targets.default?.expected, 'Nova \u00b7 Pi Bots');
  assert.equal(h.current()?.targets.default?.previous, 'B Name');
  assert.equal(h.current()?.targets.default?.normalizedFrom, undefined);

  const driftClient: FakeNameClient = { name: 'B Name', sets: [] };
  const drift = nameHarness(structuredClone(record), driftClient);
  const driftSnapshot = await telegramDisplayNameSnapshot(drift.b);
  const beforeDrift = structuredClone(drift.current());
  driftClient.name = 'D Name';
  assert.deepEqual(await commitTelegramDisplayName(drift.b, { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' }, driftSnapshot), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.deepEqual(drift.current(), beforeDrift);
  assert.deepEqual(driftClient.sets, []);
});

test('intent superseded at persistence is cleaned up unsent and only the latest context is dispatched', async () => {
  const dirtyClient: FakeNameClient = { name: 'Old Name', sets: [] };
  const dirty = nameHarness(dynamicRecord(), dirtyClient);
  let dirtied = false;
  dirty.hooks.save = next => {
    if (next.targets.default?.pending && !dirtied) { dirtied = true; void requestTelegramDisplayName(dirty.b); }
  };
  await requestTelegramDisplayName(dirty.b);
  await until(() => dirtyClient.sets.length === 1);
  assert.deepEqual(dirtyClient.sets, ['Nova \u00b7 Pi Bots']);
  assert.equal(dirty.current()?.targets.default?.pending, undefined);

  const supersededClient: FakeNameClient = { name: 'Old Name', sets: [] };
  const superseded = nameHarness(dynamicRecord(), supersededClient);
  let replaced = false;
  superseded.hooks.save = next => {
    if (next.targets.default?.pending && !replaced) {
      replaced = true;
      superseded.setRecord(dynamicRecord({ revision: 'rev-2', generatedName: 'Echo' }));
      void requestTelegramDisplayName(superseded.b);
    }
  };
  await requestTelegramDisplayName(superseded.b);
  await until(() => supersededClient.sets.length === 1);
  assert.deepEqual(supersededClient.sets, ['Echo \u00b7 Pi Bots']);
  assert.equal(superseded.current()?.targets.default?.pending, undefined);
  assert.equal(superseded.current()?.source, '{bot_name} \u00b7 Pi Bots');
});

test('cancellation at the registry mutation or after acceptance never reports saved', async () => {
  const dynamic = { kind: 'dynamic', source: '{bot_name} \u00b7 Pi Bots', parts: ['{bot_name} \u00b7 Pi Bots'], previewedValue: 'Nova \u00b7 Pi Bots' } as const;

  const entryClient: FakeNameClient = { name: 'Old Name', sets: [], abortAtSaveEntry: true };
  const entry = nameHarness(dynamicRecord(), entryClient);
  const entryBefore = structuredClone(entry.current());
  assert.deepEqual(await commitTelegramDisplayName(entry.b, dynamic, await telegramDisplayNameSnapshot(entry.b)), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.deepEqual(entry.current(), entryBefore);
  assert.deepEqual(entryClient.sets, []);

  const afterClient: FakeNameClient = { name: 'Old Name', sets: [] };
  const after = nameHarness(dynamicRecord(), afterClient);
  let aborted = false;
  after.hooks.save = next => {
    if (next.source && !next.targets.default?.pending && !aborted) { aborted = true; after.run.controller.abort(); }
  };
  assert.deepEqual(await commitTelegramDisplayName(after.b, dynamic, await telegramDisplayNameSnapshot(after.b)), [{ targetId: 'default', kind: 'uncertain' }]);
  assert.equal(after.current()?.source, '{bot_name} \u00b7 Pi Bots');
  assert.deepEqual(afterClient.sets, []);
});
