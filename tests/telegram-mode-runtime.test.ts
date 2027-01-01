import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Inbox } from "../extensions/core/inbox.ts";
import { SessionCoordinator, type SessionRuntime } from "../extensions/core/session.ts";
import { executeTelegramMode, previewTelegramMode } from "../extensions/telegram/mode-runtime.ts";
import { modeWrites } from "../extensions/telegram/mode.ts";
import { hasTelegram, isTelegramRecord } from "../extensions/core/model.ts";
import { decodeTelegramUpdate, normalizeTelegramMessage } from "../extensions/telegram/telegram.ts";
import { matchesTelegramDelivery, projectTelegramConfig, resolveTelegramDestination } from "../extensions/telegram/model.ts";
import { connectTelegramTopic, editTelegramPolicy, settleTelegram, unbindTelegram } from "../extensions/telegram/runtime.ts";

function pollStarted() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, owner = true) {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-mode-"));
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  manager.appendMessage({ role: "user", content: "Saved before conversion", timestamp: Date.now() });
  const file = manager.getSessionFile()!;
  const id = manager.getSessionId();
  const botId = "710";
  const api = {
    threaded: false as boolean | undefined, webhook: false, error: 0, loseCreate: false,
    notices: [] as string[], settings: [] as unknown[], creates: 0, control: "", confirms: 0, marker: false,
    polling: pollStarted(), listening: 0, oldTokenInvalid: false,
  };
  const fetcher: typeof fetch = async (input, init) => {
    const ok = (result: unknown) => Response.json({ ok: true, result });
    const args = JSON.parse(String(init?.body));
    switch (String(input).split("/").at(-1)) {
      case "getMe":
        if (api.oldTokenInvalid && String(input).includes("bot710:fixture/")) {
          return Response.json({ ok: false, error_code: 401 }, { status: 401 });
        }
        return ok({ id: String(input).includes("bot711:") ? 711 : 710, first_name: "Bot", is_bot: true, username: "test_bot",
          has_topics_enabled: api.threaded, has_topic_sidebar: api.threaded, can_join_groups: true, can_read_all_group_messages: false });
      case "getWebhookInfo": return ok({ url: api.webhook ? "https://example.invalid" : "" });
      case "setMySettings":
        api.marker = !!accounts.modeSnapshot(botId).pending?.submitted;
        api.settings.push(args);
        if (api.error === 500) throw new Error("lost response");
        if (api.error) return Response.json({ ok: false, error_code: api.error, parameters: { retry_after: 1 } }, { status: api.error });
        api.threaded = args.has_topics_enabled ?? api.threaded;
        return ok(true);
      case "createForumTopic":
        api.creates++;
        if (api.loseCreate) throw new Error("lost creation");
        return ok({ ...args, message_thread_id: 101 });
      case "getUpdates": {
        if (args.offset) return ok([]);
        if (!api.control) {
          api.listening++;
          api.polling.resolve();
          return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => {
            api.listening--;
            reject(init!.signal!.reason);
          }, { once: true }));
        }
        const message = { chat: { id: 42, type: "private" }, from: { id: 42, first_name: "Operator", is_bot: false },
          message_id: 1, date: Math.ceil(Date.now() / 1000), text: api.control,
          entities: [{ type: "bot_command", offset: 0, length: api.control.split(" ")[0].length }],
          ...(api.threaded && { message_thread_id: 101, is_topic_message: true }) };
        return ok([{ update_id: 1, message }]);
      }
      default: throw new Error("Unexpected Telegram method");
    }
  };
  function runtime() {
    const coordinator = new SessionCoordinator({} as ExtensionAPI, () => dir, () => { throw new Error("Unexpected GitHub"); }, fetcher);
    const b = { id, file, coordinator, ctx: { cwd: dir, ui: {
      notify(message: string) { api.notices.push(message); },
      select(title: string, _rows: string[], { signal }: { signal: AbortSignal }) {
        api.control = title.includes("start=") ? "/start " + /start=([A-Za-z0-9_-]{32})/.exec(title)![1] : title.split("\n").at(-1)!;
        return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      },
      async confirm() { api.confirms++; return true; },
    }, sessionManager: SessionManager.open(file) },
    life: new AbortController(), telegram: {}, github: {}, inbox: new Inbox(dir, id, file), holds: new Map(), blocked: false } as unknown as SessionRuntime;
    coordinator.current = b;
    coordinator.status = () => {};
    coordinator.reconcile = async () => {};
    coordinator.schedulePump = () => {};
    return b;
  }
  let b = runtime();
  const accounts = b.coordinator.registry();
  t.after(async () => {
    await settleTelegram(b);
    await b.writer?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await accounts.importToken("710:fixture");
  if (owner) {
    const assignmentId = randomUUID();
    const reservation = { sessionId: id, sessionFile: file, assignmentId };
    accounts.reserve(botId, reservation);
    const lock = await accounts.lockBinding(botId, reservation);
    const at = new Date().toISOString();
    await accounts.withAuthority(lock, authority => authority.save(authority.read().revision, {
      botId, operatorId: "42", writesEnabled: false, activityChatId: "42", uploadGrant: { scope: "profile" },
      chats: { "42": at, "-50": at }, senders: { "42": at, "55": at },
    }));
    await lock.close();
    const { configuration } = accounts.bindingSnapshot(botId);
    assert.ok(await b.coordinator.commit(b, { ...b.coordinator.sessionHistory(b), telegram: {
      active: false, activatedAt: at, policyRevision: configuration.revision, config: projectTelegramConfig(configuration, assignmentId),
    } }));
  }
  const signal = AbortSignal.timeout(10000);
  const preview = () => previewTelegramMode(b, botId, signal);
  return { api, accounts, preview, signal, get b() { return b; },
    convert: async (recovery?: "challenge" | "replace") => executeTelegramMode(b, await preview(), signal, recovery),
    async restart() {
      await settleTelegram(b);
      await b.writer?.close();
      b = runtime();
      await b.coordinator.restore(b);
    },
  };
}

test("same bot round trip preserves pause and writes off, strips prior grants and reuses only the exact dormant topic", async t => {
  const f = await fixture(t);
  const original = f.b.state!.telegram!.config.assignmentId;
  assert.equal(await f.convert(), true);
  assert.equal(f.api.marker, true);
  const shared = f.b.state!.telegram!;
  assert.equal(shared.active, false);
  assert.equal(shared.config.privateTopicId, 101);
  assert.equal(shared.config.writesEnabled, false);
  assert.notEqual(shared.config.assignmentId, original);
  const { topics } = f.accounts;
  await topics.configure(topics.snapshot("710"), undefined, "cleanup", "saved", () => true);
  assert.ok(topics.snapshot("710").cleanupSaved);
  assert.equal(await f.convert(), true);
  const dedicated = f.b.state!.telegram!;
  assert.equal(dedicated.active, false);
  assert.equal(dedicated.config.assignmentFenced, true);
  assert.equal(dedicated.config.privateTopicId, undefined);
  assert.equal(dedicated.config.writesEnabled, false);
  assert.equal(dedicated.config.uploadsEnabled, undefined);
  assert.equal(dedicated.config.activityChatId, undefined);
  assert.deepEqual(Object.keys(dedicated.config.chats), ["42"]);
  assert.deepEqual(Object.keys(dedicated.config.senders), ["42"]);
  assert.notEqual(dedicated.config.assignmentId, original);
  assert.deepEqual(f.api.settings, [{ has_topics_enabled: true, has_topic_sidebar: true, callback_query_mode: "default" },
    { has_topics_enabled: false }]);
  await f.restart();
  assert.equal(await f.convert(), true);
  assert.equal(f.api.creates, 1);
  assert.equal(f.api.confirms, 0);
  assert.equal(topics.snapshot("710").cleanup, undefined);
  assert.equal(topics.snapshot("710").cleanupSaved, undefined);
  assert.notEqual(f.b.state!.telegram!.config.assignmentId, shared.config.assignmentId);
});

test("idle conversion keeps the dedicated block on first connection without reviving grants", async t => {
  const f = await fixture(t);
  await unbindTelegram(f.b, f.signal);
  assert.equal((await f.preview()).here, false);
  f.api.threaded = true;
  await f.convert();
  assert.deepEqual(f.api.settings, [{ callback_query_mode: "default" }]);
  await f.restart();
  const snapshot = f.accounts.topics.snapshot("710");
  assert.equal(f.accounts.topics.connectionWrites(snapshot), false);
  await connectTelegramTopic(f.b, snapshot, f.signal);
  const config = f.b.state!.telegram!.config;
  assert.equal(config.writesEnabled, false);
  assert.ok(!config.uploadsEnabled && !config.activityChatId);
  assert.deepEqual(Object.keys(config.chats), ["42"]);
});

test("a retained exact topic block survives a dedicated enable and the next conversion", async t => {
  const f = await fixture(t);
  await f.convert();
  const original = f.b.state!.telegram!.config.privateTopicId;
  await f.convert();
  assert.ok(await editTelegramPolicy(f.b, f.accounts.bindingSnapshot("710"),
    policy => ({ ...policy, writesEnabled: true }), f.signal));
  assert.equal(f.b.state!.telegram!.config.writesEnabled, true);
  assert.equal(modeWrites((await f.preview()).snapshot), false);
  await f.convert();
  assert.equal(f.b.state!.telegram!.config.privateTopicId, original);
  assert.equal(f.b.state!.telegram!.config.writesEnabled, false);
  assert.equal(f.accounts.topics.connectionWrites(f.accounts.topics.snapshot("710")), true,
    "the old topic restriction did not become the shared default");
});

test("already threaded callback setup is not repeated after response loss", async t => {
  const f = await fixture(t);
  f.api.threaded = true;
  f.api.error = 500;
  await assert.rejects(f.convert(), /message-bearing callbacks/);
  assert.equal(f.api.marker, true);
  await f.restart();
  assert.equal(await f.convert(), true);
  assert.deepEqual(f.api.settings, [{ callback_query_mode: "default" }]);
  assert.ok(f.api.notices.some(message => message.includes("default, not inline")));
});

test("idle import and journaled token replacement both revoke saved quit consent", async t => {
  const { accounts, api } = await fixture(t);
  api.threaded = true;
  await accounts.importToken("711:fixture", { mode: "shared" });
  const { topics } = accounts;
  const snapshot = () => topics.snapshot("711");
  await topics.pair(snapshot(), "42", () => true);
  for (const replace of [
    () => accounts.importToken("711:second", { replaceBotId: "711" }),
    async () => accounts.replaceToken(await accounts.tokenSnapshot("711"), "711:third"),
  ]) {
    await topics.configure(snapshot(), undefined, "cleanup", "saved", () => true);
    const before = snapshot();
    assert.ok(before.cleanup && before.cleanupSaved);
    await replace();
    const after = snapshot();
    assert.notEqual(after.generation, before.generation);
    assert.equal(after.cleanup, undefined);
    assert.equal(after.cleanupSaved, undefined);
  }
});

test("cold Dedicated owner restores an exact skipped token projection with its group policy", async t => {
  const f = await fixture(t);
  const old = f.b.state!.telegram!;
  const original = old.config.assignmentId;
  for (const token of ["710:replacement", "710:second"]) {
    assert.equal((await f.accounts.replaceToken(await f.accounts.tokenSnapshot("710"), token, f.signal)).pending, false);
  }
  const { tokenActivation, reservation } = f.accounts.bindingSnapshot("710");
  assert.notEqual(tokenActivation?.source.assignmentId, original);
  assert.equal(tokenActivation?.projectionAssignmentId, original);
  await f.restart();
  const binding = f.b.state?.telegram;
  assert.equal(binding?.active, false);
  assert.equal(binding?.config.assignmentId, reservation?.assignmentId);
  assert.equal(binding?.activatedAt, tokenActivation?.since);
  assert.deepEqual(binding?.config.chats, old.config.chats);
  assert.deepEqual(binding?.config.senders, old.config.senders);
  assert.equal(binding?.config.uploadsEnabled, true);
  assert.equal(binding?.config.writesEnabled, false);
  assert.equal(binding?.config.assignmentFenced, true);
});

test("repaired pending mode uses the new token to verify without resending the uncertain operation", async t => {
  const f = await fixture(t);
  f.api.error = 500;
  await assert.rejects(f.convert(), /do not retry/);
  const original = f.accounts.modeSnapshot("710");
  assert.equal(original.pending?.submitted, true);
  f.api.oldTokenInvalid = true;
  await assert.rejects(f.preview());
  await f.accounts.replaceToken(await f.accounts.tokenSnapshot("710"), "710:replacement", f.signal);
  const { credentialGeneration, ...repaired } = f.accounts.modeSnapshot("710");
  assert.ok(credentialGeneration);
  assert.deepEqual(repaired, original);
  await f.restart();
  await assert.rejects(f.convert(), /BotFather/);
  assert.equal(f.api.settings.length, 1);
  assert.equal(f.api.creates, 0);
  f.api.threaded = true;
  assert.equal(await f.convert(), true);
  assert.equal(f.api.settings.length, 1);
  assert.equal(f.api.creates, 1);
  assert.equal(f.b.state?.telegram?.config.privateTopicId, 101);
  assert.equal(f.b.state?.telegram?.active, false);
});

test("idle private pairing stays idle; disable requires explicit evidence even after restart", async t => {
  const f = await fixture(t, false);
  await f.convert();
  assert.equal(f.api.confirms, 1);
  assert.equal(f.api.creates, 0);
  assert.equal(f.accounts.topics.connectionWrites(f.accounts.topics.snapshot("710")), true);
  assert.equal(f.b.state?.telegram, undefined);
  f.api.threaded = undefined;
  f.api.error = 404;
  await assert.rejects(f.convert(), /BotFather/);
  await f.restart();
  f.api.threaded = false;
  await f.convert();
  assert.equal(f.api.settings.length, 2);
  assert.equal(f.accounts.reservation("710"), undefined);
  assert.equal(f.b.state?.telegram, undefined);
});

test("uncertain submission stays frozen, verifies only on restart and recovers ambiguous creation by private challenge", async t => {
  const f = await fixture(t);
  f.api.error = 500;
  await assert.rejects(f.convert());
  assert.equal(f.accounts.modeSnapshot("710").pending?.submitted, true);
  await f.restart();
  await assert.rejects(f.convert(), /BotFather/);
  f.api.threaded = true;
  f.api.loseCreate = true;
  await assert.rejects(f.convert());
  await f.restart();
  await assert.rejects(f.convert(), /Recover/);
  assert.equal(await f.convert("challenge"), true);
  assert.equal(f.api.settings.length, 1);
  assert.equal(f.api.creates, 1);
  assert.equal(f.api.confirms, 1);
  assert.equal(f.b.state?.telegram?.config.privateTopicId, 101);
});

for (const status of [403, 404, 429]) test("verified unchanged after rejection " + status + " retains exact source", async t => {
  const f = await fixture(t);
  const expected = f.accounts.modeSnapshot("710");
  const prior = structuredClone(f.b.state);
  f.api.error = status;
  const before = Date.now();
  await assert.rejects(f.convert(), /Original mode unchanged.*BotFather/);
  if (status === 429) assert.ok(Date.now() - before >= 1000);
  assert.deepEqual(f.accounts.modeSnapshot("710"), expected);
  assert.deepEqual(f.b.state, prior);
  f.api.threaded = true;
  f.api.error = 0;
  await f.convert();
  assert.deepEqual(f.api.settings.at(-1), { callback_query_mode: "default" });
});

test("active owner settles its sole poller and cold-repairs interrupted projections in both directions", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const state = f.b.state!;
  assert.ok(await f.b.coordinator.commit(f.b, { ...state, telegram: { ...state.telegram!, active: true, activatedAt: new Date().toISOString() } }));
  const initial = f.b.state;
  assert.ok(hasTelegram(initial));
  const me = await f.accounts.inspectMode(f.accounts.modeSnapshot("710"));
  const update = decodeTelegramUpdate({ update_id: 1, message: { message_id: 27, chat: { id: 42, type: "private" },
    from: { id: 42, first_name: "Operator", is_bot: false }, date: Math.ceil(Date.now() / 1000) + 60, text: "pending" } });
  assert.equal(update.kind, "message");
  const incoming = normalizeTelegramMessage(me, update.message)!;
  assert.equal(await f.b.inbox.acceptTelegram(initial, incoming, []), "accepted");
  assert.ok(resolveTelegramDestination(initial, "telegram:710:42:0:27"));
  for (const threaded of [true, false, true]) {
    f.b.coordinator.repairTopic = async () => { throw new Error("interrupted projection"); };
    await assert.rejects(f.convert(), /interrupted projection/);
    assert.equal(f.api.listening, 0);
    f.api.polling = pollStarted();
    await f.restart();
    await f.api.polling.promise;
    assert.equal(f.api.listening, 1);
    const current = f.b.state;
    assert.ok(hasTelegram(current));
    const old = current.messages[incoming.id];
    assert.ok(isTelegramRecord(old));
    assert.equal(matchesTelegramDelivery(old, current.telegram, []), false);
    assert.equal(resolveTelegramDestination(current, "telegram:710:42:0:27"), undefined);
    assert.equal(f.b.state?.telegram?.active, true);
    assert.equal(f.b.state?.telegram?.config.privateTopicId, threaded ? 101 : undefined);
    assert.equal(f.b.state?.telegram?.config.writesEnabled, false);
  }
  assert.equal(f.api.settings.length, 3);
  assert.equal(f.api.creates, 1);
});

test("converting a second idle registration does not replace this session's Telegram owner", async t => {
  const f = await fixture(t);
  const original = structuredClone(f.b.state);
  f.api.threaded = true;
  await f.accounts.importToken("711:fixture", { mode: "shared" });
  await f.accounts.topics.pair(f.accounts.topics.snapshot("711"), "42", () => true);
  const preview = await previewTelegramMode(f.b, "711", f.signal);
  assert.equal(preview.here, false);
  assert.equal(await executeTelegramMode(f.b, preview, f.signal), true);
  assert.deepEqual(f.b.state, original);
  assert.equal(f.accounts.reservation("711"), undefined);
  assert.equal(f.accounts.reservation("710")?.assignmentId, original?.telegram?.config.assignmentId);
});

test("cancelled or stale-writer preview cannot submit a mode change", async t => {
  const f = await fixture(t);
  const preview = await f.preview();
  await assert.rejects(executeTelegramMode(f.b, preview, AbortSignal.abort()));
  await f.b.writer!.close();
  f.b.writer = await f.b.inbox.claimWriter();
  await assert.rejects(executeTelegramMode(f.b, preview, f.signal));
  assert.equal(f.api.settings.length, 0);
  assert.equal(f.accounts.modeSnapshot("710").pending, undefined);
});

test("webhook appearing during preview consent blocks submission", async t => {
  const f = await fixture(t);
  const preview = await f.preview();
  f.api.webhook = true;
  await assert.rejects(executeTelegramMode(f.b, preview, f.signal), /webhook/);
  assert.equal(f.api.settings.length, 0);
  assert.equal(f.accounts.modeSnapshot("710").pending, undefined);
});
