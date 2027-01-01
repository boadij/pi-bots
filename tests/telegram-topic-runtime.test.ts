import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import timers, { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { statusDetails, typingScopeLabel } from "../extensions/presentation.ts";
import { telegramSettings } from "../extensions/telegram/settings.ts";
import { TelegramClient, TelegramError } from "../extensions/telegram/telegram.ts";
import { resolveTelegramDestination } from "../extensions/telegram/model.ts";
import { digest, isTelegramRecord } from "../extensions/core/model.ts";
import { TelegramMailbox } from "../extensions/telegram/mailbox.ts";
import { BotRegistry } from "../extensions/core/bot-ownership.ts";
import { mailboxScope } from "../extensions/telegram/topics.ts";
import { TopicBudget } from "../extensions/telegram/topic-output.ts";
import { Inbox } from "../extensions/core/inbox.ts";
import { replyTransaction } from "../extensions/core/publication.ts";
import { SessionCoordinator, type SessionRuntime } from "../extensions/core/session.ts";
import {
  deleteTelegramTopic, refreshTopicPolicy, telegramError, telegramFeedback, startTelegram, reconcileTelegramActivity, observeTelegramMove, watchTelegramBinding, disconnectTelegramSession, reconcileRemovedTelegram, removeTelegram, revokeTelegramAccess, detachRemovedTelegram, telegramProfileActions, inspectTelegramStatus, replaceTelegramTopic, disconnectLocalTelegramTopic, connectTelegramTopic, disconnectTelegramTopic, editTelegramTopic, publishTelegram, setupTelegramTopic, settleTelegram, telegramWrite,
} from "../extensions/telegram/runtime.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("initial setup enables imported private topics without changing user creation and pairs only the confirmed account", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-pair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let challenge = "";
  let settings: unknown;
  let confirmations = 0;
  let polls = 0;
  let nativeSettings = 0;
  let user = 42;
  let accept = true;
  const fetcher: typeof fetch = async (input, init) => {
    const ok = (result: unknown) => Response.json({ ok: true, result });
    switch (String(input).split("/").at(-1)) {
      case "getMe": return ok({ id: 710, first_name: "Bot", is_bot: true, username: "test_bot", has_topics_enabled: !!settings,
        can_join_groups: true, can_read_all_group_messages: false });
      case "getWebhookInfo": return ok({ url: "" });
      case "setMySettings":
        nativeSettings++;
        settings = JSON.parse(String(init?.body));
        return ok(true);
      case "getUpdates": {
        assert.equal(JSON.parse(String(init?.body)).offset, undefined, "pairing must not acknowledge the prefix");
        polls++;
        const message = { chat: { id: user, type: "private" }, from: { id: user, first_name: "Operator", is_bot: false },
          message_id: 1, date: Math.floor(Date.now() / 1000), text: "/start " + challenge,
          entities: [{ type: "bot_command", offset: 0, length: 6 }] };
        return ok([{ update_id: 1, message: { ...message, chat: { id: 43, type: "private" } } }, { update_id: 2, message }]);
      }
      default: throw new Error("Unexpected Telegram method");
    }
  };
  const coordinator = new SessionCoordinator({} as ExtensionAPI, () => dir, () => { throw new Error("Unexpected GitHub"); }, fetcher);
  const b = { id: "pair", coordinator, life: new AbortController(), ctx: { sessionManager: { getSessionId: () => "pair" },
    ui: {
      select(title: string, _rows: string[], { signal }: { signal: AbortSignal }) {
        challenge = /start=([A-Za-z0-9_-]{32})/.exec(title)![1];
        return new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      },
      async confirm() { confirmations++; return accept; },
    },
  } } as unknown as SessionRuntime;
  coordinator.current = b;
  const account = await coordinator.registry().importToken("710:fixture", { mode: "shared" });
  const result = await setupTelegramTopic(b, account, AbortSignal.timeout(5000));
  assert.equal(result?.operator?.chatId, "42");
  assert.deepEqual(settings, { has_topics_enabled: true, has_topic_sidebar: true, callback_query_mode: "default" });
  assert.equal(confirmations, 1);
  assert.equal(polls, 1);

  const unpaired = await revokeTelegramAccess(b, result!, b.life.signal);
  accept = false;
  user = 44;
  assert.equal(await setupTelegramTopic(b, account, AbortSignal.timeout(5000), unpaired), undefined);
  assert.deepEqual(coordinator.registry().topics.snapshot("710"), unpaired);
  accept = true;
  const paired = await setupTelegramTopic(b, account, AbortSignal.timeout(5000), unpaired);
  assert.equal(paired?.operator?.chatId, "44");
  assert.notEqual(paired?.operator?.revision, result?.operator?.revision);
  assert.deepEqual(paired?.links, []);
  assert.equal(nativeSettings, 1);
  assert.equal(confirmations, 3);
  assert.equal(polls, 3);
});

test("shared runtime drains a private file and a racing button through the session writer; pause and disconnect revoke output", { timeout: 15000 }, async t => {
  // Simulate a platform dropping mailbox watch events. The worker must
  // have inspected the empty mailbox before the first page is released.
  const watch = t.mock.method(fs, "watch", () => { throw new Error("Watch unavailable"); });
  syncBuiltinESMExports();
  t.after(() => {
    watch.mock.restore();
    syncBuiltinESMExports();
  });
  const inspected = deferred<void>();
  const pending = TelegramMailbox.prototype.pending;
  t.mock.method(TelegramMailbox.prototype, "pending", function (this: TelegramMailbox, ...args: Parameters<typeof pending>) {
    const batch = pending.apply(this, args);
    if (!batch.length) inspected.resolve();
    return batch;
  });
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-runtime-"));
  const id = "topic-session";
  const file = join(dir, "session.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
  const bot = { id: 710, first_name: "Bot", is_bot: true, username: "test_bot", has_topics_enabled: true,
    can_join_groups: true, can_read_all_group_messages: false };
  const human = { id: 42, first_name: "Operator", is_bot: false };
  const chat = { id: 42, type: "private" };
  const message = { chat, from: human, message_id: 27, date: Math.ceil(Date.now() / 1000) + 10, message_thread_id: 101, is_topic_message: true };
  const warnings: string[] = [];
  let nextTopic = 101;
  const button = deferred<unknown>();
  const acknowledged = deferred<void>();
  const received = deferred<void>();
  const pressed = deferred<void>();
  const sent: unknown[] = [];
  let page = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1);
    const args = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const ok = (result: unknown) => Response.json({ ok: true, result });
    switch (method) {
      case "getMe": return ok(bot);
      case "getWebhookInfo": return ok({ url: "" });
      case "createForumTopic": return ok({ ...args, message_thread_id: nextTopic++ });
      case "getUpdates": {
        if (++page === 1) {
          await inspected.promise;
          return ok([{ update_id: 1, message: { ...message, message_thread_id: 102, text: "not ours" } },
            { update_id: 2, message: { ...message, message_id: 26, text: "partial", widget: {} } },
            { update_id: 3, message: { ...message, caption: "read", document: { file_id: "file", file_unique_id: "unique",
              file_name: "note.txt", file_size: 2 } } }]);
        }
        if (page === 2) return ok([await button.promise]);
        acknowledged.resolve();
        return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
      }
      case "getFile": return ok({ file_id: "file", file_unique_id: "unique", file_size: 2, file_path: "documents/note.txt" });
      case "note.txt": return new Response("ok");
      case "answerCallbackQuery": return ok(true);
      case "sendRichMessage": {
        sent.push(args);
        const result = { ...message, from: bot, message_id: 28, rich_message: { blocks: [] }, reply_markup: args.reply_markup };
        if (sent.length === 2) return ok({ ...result, message_thread_id: 102 });
        button.resolve({ update_id: 4, callback_query: { id: "opaque", from: human, chat_instance: "chat",
          data: args.reply_markup.inline_keyboard[0][0].callback_data, message: result } });
        await acknowledged.promise;
        return ok(result);
      }
      default: throw new Error("Unexpected Telegram method");
    }
  };
  const coordinator = new SessionCoordinator({} as ExtensionAPI, () => dir, () => { throw new Error("Unexpected GitHub"); }, fetcher);
  const b = { id, file, coordinator, ctx: { cwd: dir, hasUI: true, ui: { notify(detail: string) {
    if (detail.startsWith("Unsupported Telegram request")) warnings.push(detail);
  } }, sessionManager: {
    getSessionId: () => id, getSessionFile: () => file, getSessionName: () => "Work",
  } }, life: new AbortController(), telegram: {}, inbox: new Inbox(dir, id, file), holds: new Map(), blocked: false } as unknown as SessionRuntime;
  coordinator.current = b;
  coordinator.status = () => {
    if (b.telegram.problem) {
      const error = new Error(b.telegram.problem.detail);
      received.reject(error);
      acknowledged.resolve();
    }
  };
  coordinator.reconcile = async () => {};
  coordinator.schedulePump = () => {
    const messages = Object.keys(b.state!.messages).length;
    if (messages === 1) received.resolve();
    if (messages === 2) pressed.resolve();
  };
  t.after(async () => {
    inspected.resolve();
    button.resolve({});
    acknowledged.resolve();
    await settleTelegram(b);
    await b.writer?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const accounts = coordinator.registry();
  await accounts.importToken("710:fixture", { mode: "shared" });
  await accounts.topics.pair(accounts.topics.snapshot("710"), "42", () => true);
  const imported = accounts.topics.snapshot("710");
  Object.assign(bot, { first_name: "Renamed", username: "renamed_bot" });
  await connectTelegramTopic(b, imported, b.life.signal);
  await received.promise;
  const scope = coordinator.topicScope(b);
  assert.equal(scope.generation, imported.generation);
  assert.equal(accounts.list()[0].username, "renamed_bot");
  assert.equal(accounts.list()[0].name, "Renamed");
  assert.deepEqual(b.state!.telegram!.config.metadata?.self, { name: "Renamed", username: "renamed_bot", usernames: ["renamed_bot"] });
  const first = Object.values(b.state!.messages)[0];
  assert.equal(first.source.provider, "telegram");
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /partial/);
  assert.equal(Object.keys(b.state!.messages).length, 1);
  assert.equal(first.source.target.messageId, 27);
  assert.equal(first.source.target.topicId, 101);
  assert.equal(first.source.attachment?.status, "available");
  const write = telegramWrite(coordinator, b.ctx)!;
  assert.ok(write);
  const result = await publishTelegram(write, "send", { destination: "telegram:710:42:101", body: "Choose", buttons: [["Yes"]] },
    replyTransaction(coordinator, b.ctx, "send", "telegram"));
  assert.deepEqual(result.structuredContent, { status: "published", reference: "telegram:710:42:101:28", registered: true });
  await pressed.promise;
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { message_thread_id: number }).message_thread_id, 101);
  const selection = Object.values((await b.inbox.peekState())!.messages)[1];
  assert.equal(selection.source.provider, "telegram");
  assert.equal(selection.source.callback?.replyId, "send");
  assert.equal(await b.inbox.readArtifact(selection), "Yes");
  const mismatch = await publishTelegram(write, "wrong", { destination: "telegram:710:42:101", body: "Check" },
    replyTransaction(coordinator, b.ctx, "wrong", "telegram"));
  assert.equal(mismatch.structuredContent.status, "uncertain");
  assert.equal((await b.inbox.peekState())!.replies.wrong.status, "uncertain");
  assert.equal(sent.length, 2);
  await assert.rejects(editTelegramTopic(b, scope, { paused: false }, b.life.signal));
  assert.equal(telegramWrite(coordinator, b.ctx), undefined);
  const paused = coordinator.topicScope(b);
  assert.equal(accounts.topics.current(paused).paused, true);
  const before = accounts.topics.snapshot("710");
  assert.equal(before.links[0].unavailable, undefined);
  await replaceTelegramTopic(b, before, before.links[0], b.life.signal);
  const next = coordinator.topicScope(b);
  assert.equal(next.topicId, 102);
  assert.equal(accounts.topics.current(next).paused, true);
  assert.throws(() => accounts.topics.current(paused));
  const history = (await b.inbox.peekState())!;
  assert.equal(history.replies.wrong.status, "uncertain");
  assert.equal(await b.inbox.readArtifact(history.messages[selection.messageId]), "Yes");
  assert.equal(sent.length, 2);
  await disconnectTelegramTopic(b, next, b.life.signal);
  assert.equal(b.state?.telegram, undefined);
  assert.equal(accounts.topics.snapshot("710").links[0].assignment, undefined);
});

async function linkedSession(t: TestContext, create: (body: Record<string, unknown>) => Response,
  avatar?: (method: string, init?: RequestInit) => Promise<Response>, polling?: (credential: string, signal: AbortSignal) => Promise<Response>,
  action?: (init: RequestInit) => Promise<Response>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-local-"));
  const id = "local";
  const file = join(dir, "session.jsonl");
  const save = (id: string) => writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
  save(id);
  let requests = 0;
  let username = "test_bot";
  const transport: typeof fetch = async (input, init) => {
    requests++;
    const [, credential, method] = new URL(String(input)).pathname.split("/");
    const id = Number(credential.slice(3).split(":")[0]);
    if (avatar && (method === "getUserProfilePhotos" || method === "setMyProfilePhoto")) return avatar(method, init);
    if (method === "createForumTopic") return create(JSON.parse(String(init?.body)));
    if (method === "sendChatAction" && action) return action(init!);
    if (method === "getUpdates") {
      const signal = init!.signal!;
      if (polling) return polling(credential, signal);
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
    if (method !== "getMe") throw new Error("Unexpected Telegram method");
    return Response.json({ ok: true, result: { id, first_name: "Bot", is_bot: true, username,
      has_topics_enabled: true, can_join_groups: true, can_read_all_group_messages: false } });
  };
  const coordinator = new SessionCoordinator({} as ExtensionAPI, () => dir, () => { throw new Error("Unexpected GitHub"); }, transport);
  const b = { id, file, coordinator, ctx: { cwd: dir, hasUI: true, sessionManager: { getSessionName: () => "Work", getSessionId: () => id, getSessionFile: () => file } },
    life: new AbortController(), telegram: {}, inbox: new Inbox(dir, id, file), holds: new Map() } as unknown as SessionRuntime;
  coordinator.current = b;
  coordinator.status = () => {};
  t.after(async () => {
    await settleTelegram(b);
    await b.writer?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const accounts = coordinator.registry();
  const { topics } = accounts;
  const transition = { session: { sessionId: id, sessionFile: file }, fence: () => true };
  for (const botId of ["710", "711"]) {
    await accounts.importToken(botId + ":fixture", { mode: "shared" });
    await topics.pair(topics.snapshot(botId), "42", transition.fence);
  }
  const provision = { async verify() {}, async create() { return { topicId: 101 }; } };
  const target = topics.snapshot("710");
  const link = await topics.prepare(target, transition, "Work", provision);
  const scope = await topics.activate(target, transition, link);
  await coordinator.claimWriter(b);
  await coordinator.projectTopic(b, scope);
  return { b, dir, id, save, coordinator, topics, scope, transport, requests: () => requests,
    rename: (handle: string) => { username = handle; } };
}

test("the owning writer cannot connect a history-bearing session after revocation without explicit approval", async t => {
  const { b, topics, requests } = await linkedSession(t, () => assert.fail("Unapproved native create"));
  Object.assign(b.ctx.sessionManager, { getEntries: () => [{ type: "message", message: { role: "user" } }] });
  const unpaired = await revokeTelegramAccess(b, topics.snapshot("710"), b.life.signal);
  await topics.pair(unpaired, "44", () => true);
  const target = topics.snapshot("710");
  const before = requests();
  await assert.rejects(connectTelegramTopic(b, target, b.life.signal), /history-bearing session explicitly/);
  assert.equal(requests(), before);
  assert.deepEqual(topics.snapshot("710").attempts, []);
  assert.equal((await b.inbox.peekState())?.telegram, undefined);
});

async function readyOutput(t: TestContext) {
  const received = deferred<void>();
  let first = true;
  const fixture = await linkedSession(t, () => assert.fail(),
    async () => Response.json({ ok: true, result: { total_count: 1, photos: [[{}]] } }),
    async (_credential, signal) => {
      if (!first) return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      first = false;
      return Response.json({ ok: true, result: [{ update_id: 1, message: {
        chat: { id: 42, type: "private" }, from: { id: 42, first_name: "Operator", is_bot: false },
        message_id: 27, date: Math.ceil(Date.now() / 1000) + 10, message_thread_id: 101, is_topic_message: true, text: "Hello",
      } }] });
    });
  const { b, coordinator } = fixture;
  coordinator.reconcile = async () => {};
  coordinator.schedulePump = () => { if (Object.keys(b.state!.messages).length) received.resolve(); };
  startTelegram(b);
  await received.promise;
  await b.telegram.run!.avatarTask;
  return fixture;
}

test("shared typing settings reproject the active owner and persist across pause", async t => {
  const { b, coordinator, topics, scope } = await readyOutput(t);
  const notices: string[] = [];
  Object.assign(b.ctx.ui ??= {} as typeof b.ctx.ui, { notify: (message: string) => notices.push(message) });
  const settings = async (...choices: string[]) =>
    telegramSettings(async () => choices.shift(), b, b.life.signal);
  const binding = () => b.state!.telegram!;
  const current = () => topics.current(coordinator.topicScope(b));
  assert.equal(typingScopeLabel(binding().config, true), "Off");
  await settings("710", "policy", "typing", "on");
  assert.deepEqual(notices, []);
  assert.equal(current().typingEnabled, true);
  assert.equal(typingScopeLabel(binding().config, true), "Entire session");
  assert.equal(binding().config.activityChatId, "42");

  await editTelegramTopic(b, coordinator.topicScope(b), { paused: true, writesEnabled: false }, b.life.signal);
  assert.equal(current().typingEnabled, true);
  const reopened = b.coordinator.registry().topics.forSession({ sessionId: b.id, sessionFile: b.file! })!;
  assert.equal(reopened.assignmentId, scope.assignmentId);
  b.topicAuthority = undefined;
  b.state = await b.inbox.loadState();
  await coordinator.repairTopic(b);
  assert.deepEqual(coordinator.topicScope(b), reopened);
  assert.equal(typingScopeLabel(binding().config, false), "Inactive");
  assert.equal(current().writesEnabled, false);
  await assert.rejects(editTelegramTopic(b, scope, { typingEnabled: false }, b.life.signal));
  await settings("710", "policy", "typing", "off");
  assert.deepEqual(notices, []);
  assert.equal(current().typingEnabled, false);
  assert.equal(binding().config.activityChatId, undefined);
  assert.equal(current().writesEnabled, false);
});

test("Shared activity serializes each topic independently through cancellation and sibling flood cooldown", { timeout: 30_000 }, async t => {
  const progress = new EventEmitter();
  const observed = async (check: () => boolean) => {
    while (!check()) await once(progress, "change");
  };
  const calls: { topic: number; signal: AbortSignal }[] = [];
  const firstPulse = deferred<Response>();
  const ok = () => Response.json({ ok: true, result: true });
  const { b, coordinator, dir, topics, scope, transport } = await linkedSession(t, () => assert.fail(),
    async () => Response.json({ ok: true, result: { total_count: 1, photos: [[{}]] } }), undefined, async init => {
      const body = JSON.parse(String(init.body));
      assert.deepEqual(body, { chat_id: 42, message_thread_id: body.message_thread_id, action: "typing" });
      calls.push({ topic: body.message_thread_id, signal: init.signal! });
      progress.emit("change");
      if (body.message_thread_id === 101 && calls.filter(call => call.topic === 101).length === 1) return firstPulse.promise;
      if (body.message_thread_id === 102 && calls.filter(call => call.topic === 102).length === 2) {
        return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7 } }, { status: 429 });
      }
      return ok();
    });
  await coordinator.projectTopic(b, await topics.update(scope, { typingEnabled: true }, () => true));

  const id = "sibling";
  const file = join(dir, id + ".jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
  const siblingCoordinator = new SessionCoordinator({} as ExtensionAPI, () => dir, () => assert.fail(), transport);
  const sibling = { ...b, id, file, coordinator: siblingCoordinator, life: new AbortController(), telegram: {}, holds: new Map(),
    state: undefined, writer: undefined, inbox: new Inbox(dir, id, file),
    ctx: { ...b.ctx, sessionManager: { ...b.ctx.sessionManager, getSessionId: () => id, getSessionFile: () => file } },
  } as SessionRuntime;
  siblingCoordinator.current = sibling;
  t.after(async () => { await settleTelegram(sibling); await sibling.writer?.close(); });
  const target = topics.snapshot("710");
  const transition = { session: { sessionId: id, sessionFile: file }, fence: () => true };
  const link = await topics.prepare(target, transition, id, { verify: async () => {}, create: async () => ({ topicId: 102 }) });
  const siblingScope = await topics.activate(target, transition, link);
  await siblingCoordinator.claimWriter(sibling);
  await siblingCoordinator.projectTopic(sibling, await topics.update(siblingScope, { typingEnabled: true }, transition.fence));

  let now = 0;
  const epoch = Date.now();
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => epoch + now);
  const timersPending: { due: number; release: () => void }[] = [];
  const originalWait = timers.setTimeout;
  t.mock.method(timers, "setTimeout", (ms: number, value: undefined, options?: { signal?: AbortSignal; ref?: boolean }) => {
    if (options?.ref !== false) return originalWait(ms, value, options);
    const signal = options.signal!;
    return new Promise<void>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      timersPending.push({ due: now + ms, release: () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      } });
      progress.emit("change");
    });
  });
  const scheduled = (count: number) => observed(() => timersPending.length >= count);
  const advance = (ms: number) => {
    now += ms;
    for (const wait of timersPending) if (wait.due <= now) wait.release();
  };
  for (const runtime of [b, sibling]) {
    runtime.working = true;
    runtime.coordinator.reconcile = async () => { progress.emit("change"); };
    runtime.coordinator.status = () => {};
    runtime.coordinator.schedulePump = () => {};
    startTelegram(runtime);
  }
  try {
    await scheduled(2);
    b.github ??= {} as SessionRuntime["github"];
    telegramError(b, new TelegramError("unavailable"), "retrying");
    const verifyTypingStatus = () => {
      const status = statusDetails(b);
      assert.match(status, /Telegram: reconnecting/);
      assert.match(status, /Typing indicator scope: Entire session/);
    };
    verifyTypingStatus();
    advance(1000);
    await scheduled(3);
    await observed(() => calls.length === 2);
    assert.deepEqual(calls.map(call => call.topic).sort(), [101, 102]);

    b.working = false;
    reconcileTelegramActivity(b);
    assert.ok(calls.find(call => call.topic === 101)?.signal.aborted);
    verifyTypingStatus();
    let typing: string | undefined;
    const choices = ["710", "session"];
    Object.assign(b.ctx.ui ??= {} as typeof b.ctx.ui, { notify: (message: string) => assert.fail(message) });
    await telegramSettings(async (_ctx, _signal, _title, rows) => {
      typing ??= rows.find(row => row.id === "typing")?.value;
      return choices.shift();
    }, b, b.life.signal);
    assert.equal(typing, "Entire session");
    b.working = true;
    reconcileTelegramActivity(b);
    advance(4000);
    await scheduled(4);
    assert.equal(calls.filter(call => call.topic === 101).length, 1, "successor waits for old transport settlement");
    assert.equal(calls.filter(call => call.topic === 102).length, 2, "sibling kept refreshing");

    firstPulse.resolve(ok());
    await scheduled(5);
    assert.equal(calls.length, 3, "sibling flood cooldown blocks the overdue successor before dispatch");
    assert.deepEqual(timersPending.slice(3).map(wait => wait.due - now), [7000, 7000]);
    advance(6999);
    assert.equal(calls.length, 3);
    advance(1);
    await scheduled(7);
    assert.deepEqual(calls.slice(3).map(call => call.topic).sort(), [101, 102]);

    const edit = (changes: Parameters<typeof editTelegramTopic>[2]) =>
      editTelegramTopic(sibling, siblingCoordinator.topicScope(sibling), changes, sibling.life.signal);
    const paused = sibling.telegram.activity;
    assert.ok(paused);
    assert.ok(await edit({ paused: true }));
    assert.ok(paused.controller.signal.aborted);
    assert.equal(sibling.telegram.activity, undefined);
    assert.ok(await edit({ paused: false }));
    await scheduled(8);
    assert.ok(sibling.telegram.activity, "ready again during the same execution");
    assert.ok(await edit({ writesEnabled: false }));
    await observed(() => !!sibling.telegram.run?.ready);
    assert.equal(sibling.telegram.activity, undefined);
    const staleTask = b.telegram.run!.typingTask;
    // Miss both hints: the effective boolean returns to true, but the
    // previously scheduled pulse must not survive consent revocation.
    for (const enabled of [false, true])
      await topics.configure(topics.snapshot("710"), undefined, "typing", enabled, () => true);
    advance(4000);
    await staleTask;
    assert.equal(b.telegram.activity, undefined);
    assert.equal(calls.length, 5, "a stale opt-in projection cannot dispatch");
    await topics.configure(topics.snapshot("710"), undefined, "files", true, () => true);
    await Promise.all([refreshTopicPolicy(b), refreshTopicPolicy(sibling)]);
    assert.equal(b.state!.telegram!.config.uploadsEnabled, true);
    assert.equal(sibling.state!.telegram!.config.uploadsEnabled, true);
    assert.equal(sibling.state!.telegram!.config.writesEnabled, false);
    assert.ok(b.telegram.activity);
    assert.equal(sibling.telegram.activity, undefined);
  } finally {
    firstPulse.resolve(ok());
    await Promise.all([settleTelegram(b), settleTelegram(sibling)]);
    await sibling.writer?.close();
  }
});

test("Shared file consent is pinned before asynchronous file preparation, including off/on", async t => {
  const { b, coordinator, topics } = await readyOutput(t);
  const grant = (enabled: boolean) => topics.configure(topics.snapshot("710"), undefined, "files", enabled, () => true);
  await grant(true);
  await refreshTopicPolicy(b);
  const path = mkdtempSync(join(tmpdir(), "shared-upload-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, "example.txt");
  writeFileSync(file, "example");
  const started = deferred<void>();
  const resume = deferred<void>();
  const realpath = fs.promises.realpath;
  const mock = t.mock.method(fs.promises, "realpath", async (input: string) => {
    if (input === file) { started.resolve(); await resume.promise; }
    return realpath(input);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = publishTelegram(telegramWrite(coordinator, b.ctx)!, "file",
    { destination: "telegram:710:42:101", body: "Example" }, replyTransaction(coordinator, b.ctx, "file", "telegram"), { path: file });
  await started.promise;
  await grant(false);
  await grant(true);
  resume.resolve();
  assert.deepEqual((await result).structuredContent, { status: "failed", reason: "authority_changed" });
  assert.equal(b.state!.replies.file, undefined);
});

for (const scenario of ["disconnect", "disconnect waiting", "quit", "quit waiting", "legacy", "hold", "writer lost",
  "working", "publishing", "feedback", "paused", "read-only", "reload", "preflight", "interrupted finishDelete"]) test("owner topic cleanup: " + scenario, async t => {
  const waiting = scenario.endsWith("waiting");
  const disconnect = scenario.startsWith("disconnect");
  const { b, topics, coordinator, scope, dir } = scenario === "feedback" ? await readyOutput(t)
    : await linkedSession(t, () => assert.fail());
  const notices: string[] = [];
  Object.assign(b.ctx, { ui: { setStatus() {}, notify: (message: string) => notices.push(message) } });
  Object.assign(b, { github: { feedbackReservations: new Map() } });
  assert.ok(await disconnectTelegramTopic(b, scope, b.life.signal));
  await topics.configure(topics.snapshot("711"), undefined, "cleanup", scenario === "legacy" ? true : "saved", () => true);
  const target = topics.snapshot("711");
  const transition = { session: { sessionId: b.id, sessionFile: b.file! }, fence: () => true };
  const link = await topics.prepare(target, transition, "Work", { async verify() {}, async create() { return { topicId: 102 }; } });
  const next = await topics.activate(target, transition, link);
  await coordinator.projectTopic(b, next);
  if (waiting) {
    const current = topics.snapshot("711");
    const box = new TelegramMailbox(dir);
    box.stage(mailboxScope(current, current.links[0]), { update_id: 1, message: { message_id: 20,
      chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false }, is_topic_message: true,
      message_thread_id: 102, text: "waiting" } }, () => true);
  }
  const remove = t.mock.method(TelegramClient.prototype, "deleteForumTopic", async () => {
    assert.equal(b.state!.telegram, undefined);
    assert.equal(topics.snapshot("711").links[0].assignment, undefined);
    assert.equal(topics.snapshot("711").links[0].deletion?.status, "intent");
  });
  const interrupted = scenario === "interrupted finishDelete";
  let failedWrites = 0;
  if (interrupted) {
    const write = BotRegistry.prototype.write;
    t.mock.method(BotRegistry.prototype, "write", function (this: BotRegistry, name: string, value: object, replace?: boolean) {
      if (name === "topics-711" && (value as typeof target).links[0].deletion?.status === "deleted") {
        failedWrites++;
        throw new Error("Cannot persist confirmed deletion");
      }
      return write.call(this, name, value, replace);
    });
  }
  if (disconnect) {
    assert.ok(await disconnectTelegramTopic(b, next, b.life.signal, link.cleanup));
    if (waiting) assert.match(notices.join(" "), /preserved/);
  } else {
    if (scenario === "paused" || scenario === "read-only") {
      const updated = await topics.update(next, scenario === "paused" ? { paused: true } : { writesEnabled: false }, () => true);
      await coordinator.projectTopic(b, updated);
    }
    if (scenario === "hold") b.holds.set("held", "pending");
    if (scenario === "writer lost") await b.writer!.close();
    if (scenario === "working") b.working = true;
    if (scenario === "publishing") {
      b.state!.replies.intent = { provider: "telegram", id: "intent", status: "publishing", assignmentId: next.assignmentId,
        target: { botId: "711", chatId: "42", topicId: 102 }, startedAt: new Date().toISOString(), bodyDigest: digest("test") };
      await b.inbox.saveState(b.state!);
    }
    if (scenario === "feedback") {
      const record = Object.values(b.state!.messages)[0];
      assert.ok(isTelegramRecord(record));
      const now = new Date().toISOString();
      assert.ok(await coordinator.patchRecord(b, { ...record, status: "delivered", dispatchedAt: now,
        deliveredAt: now, envelopeDigest: digest("confirmed"), feedback: { status: "queued" } }));
    }
    if (scenario === "preflight") t.mock.method(TelegramClient.prototype, "getMe", async () => { throw new Error("offline"); });
    await coordinator.shutdown(b.ctx, { reason: scenario === "reload" ? "reload" : "quit" });
  }
  const deleted = scenario === "quit" || scenario === "disconnect";
  const retained = !disconnect && !deleted && !interrupted && scenario !== "preflight";
  const snapshot = topics.snapshot("711");
  assert.equal(remove.mock.callCount(), deleted || interrupted ? 1 : 0);
  assert.equal(snapshot.links[0].deletion?.status, deleted ? "deleted" : interrupted ? "intent" : undefined);
  if (interrupted) {
    assert.equal(failedWrites, 1);
    assert.equal(snapshot.links[0].deletion?.savedQuit?.assignmentId, next.assignmentId);
    await assert.rejects(topics.beginDelete(snapshot, snapshot.links[0], () => true));
  }
  assert.equal(!!snapshot.links[0].assignment, retained);
  assert.equal(!!(await b.inbox.peekState())?.telegram, retained);
  assert.equal(!!topics.resumeLink(snapshot, transition.session), scenario === "quit");
});

for (const outcome of ["rejected", "uncertain", "deleted"] as const) test("dormant topic deletion: " + outcome, async t => {
  const { b, topics, scope, dir } = await linkedSession(t, () => assert.fail());
  await topics.disconnect(scope, () => true, true);
  const target = topics.snapshot("710");
  const request = t.mock.method(TelegramClient.prototype, "deleteForumTopic", async (chat: string, topic: number) => {
    assert.equal(chat, "42");
    assert.equal(topic, 101);
    assert.equal(topics.snapshot("710").links[0].deletion?.status, "intent");
    if (outcome === "rejected") throw new TelegramError("rate_limited", true, 37);
    if (outcome === "uncertain") throw new TelegramError("invalid_response");
  });
  const remove = () => deleteTelegramTopic(b, target, target.links[0], b.life.signal);
  if (outcome === "deleted") await remove();
  else await assert.rejects(remove());
  assert.equal(topics.snapshot("710").links[0].deletion?.status, outcome);
  if (outcome === "rejected") assert.throws(() => new TopicBudget(dir, "710").check());
  await assert.rejects(topics.beginDelete(target, target.links[0], () => true));
  assert.equal(request.mock.callCount(), 1);
});

test("shared publication distinguishes preflight, local cooldown and native outcomes without retry", { timeout: 15000 }, async t => {
  const { b, coordinator, dir } = await readyOutput(t);
  const write = telegramWrite(coordinator, b.ctx)!;
  const send = (id: string) => publishTelegram(write, id, { destination: "telegram:710:42:101", body: "Hello" },
    replyTransaction(coordinator, b.ctx, id, "telegram"));
  const native = t.mock.method(TelegramClient.prototype, "publish", async () => { throw new TelegramError("rejected", true); });
  const verify = t.mock.method(TelegramClient.prototype, "getWebhookInfo", async () => { throw new TelegramError("rejected", true); });
  assert.deepEqual((await send("verify")).structuredContent, { status: "failed", reason: "verification_failed" });
  verify.mock.restore();
  const budget = new TopicBudget(dir, "710");
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  await budget.limited(30);
  const limited = await send("local");
  assert.deepEqual(limited.structuredContent, { status: "failed", reason: "rate_limited" });
  assert.match(limited.content[0].text, /30 seconds/);
  assert.equal(native.mock.callCount(), 0);
  clock.mock.mockImplementation(() => now + 31_000);
  assert.deepEqual((await send("reject")).structuredContent, { status: "failed", reason: "write_rejected" });
  clock.mock.mockImplementation(() => now + 33_000);
  native.mock.mockImplementation(async () => { throw new TelegramError("rate_limited", true, 12); });
  const remote = await send("remote");
  assert.deepEqual(remote.structuredContent, { status: "failed", reason: "rate_limited" });
  assert.match(remote.content[0].text, /12 seconds/);
  clock.mock.mockImplementation(() => now + 46_000);
  native.mock.mockImplementation(async () => { throw new TelegramError("rate_limited"); });
  assert.equal((await send("unknown")).structuredContent.status, "uncertain");
  assert.equal(native.mock.callCount(), 3);
});

test("shared feedback restores only unsent reservations and retains the original deadline", { timeout: 15000 }, async t => {
  const { b, coordinator, dir, requests } = await readyOutput(t);
  const record = Object.values(b.state!.messages)[0];
  assert.ok(isTelegramRecord(record));
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const firstAttemptAt = new Date(now - 1000).toISOString();
  const previous = { status: "attempted" as const, attempts: 2, firstAttemptAt, retryAt: new Date(now).toISOString() };
  assert.ok(await coordinator.patchRecord(b, { ...record, status: "delivered", dispatchedAt: firstAttemptAt,
    deliveredAt: firstAttemptAt, envelopeDigest: digest("confirmed"), feedback: previous }));
  const saved = async () => {
    const current = (await b.inbox.peekState())!.messages[record.messageId];
    assert.ok(isTelegramRecord(current));
    return current.feedback;
  };
  const budget = new TopicBudget(dir, "710");
  await budget.limited(30);
  const before = requests();
  for (let i = 0; i < 4; i++) assert.equal(telegramFeedback(b), 30_000);
  const run = b.telegram.run!;
  clock.mock.mockImplementation(() => now + 31_000);
  const reserve = TopicBudget.prototype.reserve;
  const race = t.mock.method(TopicBudget.prototype, "reserve", async function(this: TopicBudget, ...args: Parameters<typeof reserve>) {
    await reserve.apply(this, args);
    // A sibling can trigger a cooldown even after reservation, before fetch.
    await budget.limited(15);
  });
  telegramFeedback(b);
  await Promise.all(run.writes.keys());
  assert.equal(requests(), before + 2); // getMe and getWebhookInfo only
  assert.deepEqual(await saved(), previous);
  assert.equal(telegramFeedback(b), 15_000);
  race.mock.restore();
  const submitted = deferred<void>();
  const response = deferred<void>();
  const react = t.mock.method(TelegramClient.prototype, "react", async () => {
    submitted.resolve();
    await response.promise;
    throw new TelegramError("rate_limited", true, 10);
  });
  clock.mock.mockImplementation(() => now + 47_000);
  telegramFeedback(b);
  await submitted.promise;
  try {
    assert.deepEqual(await saved(), { ...previous, attempts: 3, retryAt: new Date(now + 77_000).toISOString() });
  } finally { response.resolve(); }
  await Promise.all(run.writes.keys());
  assert.equal(react.mock.callCount(), 1);
  assert.deepEqual(await saved(), { ...previous, attempts: 3, retryAt: new Date(now + 57_000).toISOString(), rateLimited: true });
  clock.mock.mockImplementation(() => now + 60_000);
  assert.equal(telegramFeedback(b), undefined);
  assert.equal(react.mock.callCount(), 1);
});

test("administrative disconnect leaves a foreign paused inbox untouched until its writer observes retirement", async t => {
  const { b, coordinator, dir, topics, requests, scope } = await linkedSession(t, () => assert.fail());
  const id = "paused-admin-target";
  const file = join(dir, "paused-admin-target.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
  const sibling = new SessionCoordinator({} as ExtensionAPI, () => dir, () => assert.fail(), async () => assert.fail());
  const other = { id, file, coordinator: sibling, life: new AbortController(), telegram: {}, holds: new Map(), inbox: new Inbox(dir, id, file),
    ctx: { sessionManager: { getSessionId: () => id, getSessionFile: () => file } } } as unknown as SessionRuntime;
  sibling.current = other;
  sibling.status = () => {};
  const transition = { session: { sessionId: id, sessionFile: file }, fence: () => true };
  const snapshot = topics.snapshot("710");
  const link = await topics.prepare(snapshot, transition, "Other", { async verify() {}, async create() { return { topicId: 102 }; } });
  const active = await topics.activate(snapshot, transition, link);
  const paused = await topics.update(active, { paused: true }, transition.fence);
  await sibling.claimWriter(other);
  try {
    await sibling.projectTopic(other, paused);
    const before = await other.inbox.peekState();
    const network = requests();
    await disconnectTelegramSession(b, paused.botId, paused, b.life.signal);
    assert.deepEqual(await other.inbox.peekState(), before);
    assert.equal(b.state?.telegram?.config.assignmentId, scope.assignmentId);
    assert.ok(topics.current(scope));
    assert.throws(() => topics.current(paused));
    assert.equal(requests(), network);
    assert.ok(await sibling.serialized(() => detachRemovedTelegram(other)));
    assert.equal((await other.inbox.peekState())?.telegram, undefined);
    assert.equal(coordinator.registry().list().some(account => account.botId === paused.botId), true);
  } finally { await other.writer?.close(); }
});

for (const action of ["removal", "access revocation"]) test(action + " from a paused participant fences the receiver; each writer detaches only its retired projection", { timeout: 15000 }, async t => {
  const polling = deferred<void>();
  const late = deferred<Response>();
  const { b, coordinator, dir, topics, requests, scope } = await linkedSession(t, () => assert.fail(),
    async () => Response.json({ ok: true, result: { total_count: 1, photos: [[{}]] } }),
    () => { polling.resolve(); return late.promise; });
  coordinator.schedulePump = () => {};
  startTelegram(b);
  await polling.promise;
  await b.telegram.run!.avatarTask;
  const old = b.state!.telegram!.config;
  const write = telegramWrite(coordinator, b.ctx)!;
  assert.ok(write);
  const accounts = coordinator.registry();
  const id = "paused";
  const file = join(dir, "paused.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
  const sibling = new SessionCoordinator({} as ExtensionAPI, () => dir, () => assert.fail(), async () => assert.fail());
  const other = { id, file, coordinator: sibling, life: new AbortController(), telegram: {}, holds: new Map(), inbox: new Inbox(dir, id, file),
    ctx: { sessionManager: { getSessionId: () => id, getSessionFile: () => file } } } as unknown as SessionRuntime;
  sibling.current = other;
  sibling.status = () => {};
  const transition = { session: { sessionId: id, sessionFile: file }, fence: () => true };
  const snapshot = topics.snapshot("710");
  const link = await topics.prepare(snapshot, transition, "Other", { async verify() {}, async create() { return { topicId: 102 }; } });
  const active = await topics.activate(snapshot, transition, link);
  const paused = await topics.update(active, { paused: true }, transition.fence);
  await sibling.claimWriter(other);
  try {
    await sibling.projectTopic(other, paused);
    const preview = accounts.removalSnapshot("710");
    assert.equal(preview.count, 2);
    const before = requests();
    if (action === "removal") assert.ok(await removeTelegram(other, "710", preview, other.life.signal));
    else assert.equal((await revokeTelegramAccess(other, topics.snapshot("710"), other.life.signal)).operator, undefined);
    assert.equal((await other.inbox.peekState())?.telegram, undefined);
    assert.equal((await b.inbox.peekState())?.telegram?.config.assignmentId, scope.assignmentId);
    assert.equal(telegramWrite(coordinator, b.ctx), undefined);
    assert.throws(() => write.assertLive("telegram:710:42:101", { botId: "710", chatId: "42", topicId: 101 }));
    const run = b.telegram.run!;
    late.resolve(Response.json({ ok: true, result: [{ update_id: 1, message: {
      chat: { id: 42, type: "private" }, from: { id: 42, first_name: "Operator", is_bot: false },
      message_id: 27, date: Math.ceil(Date.now() / 1000) + 10, message_thread_id: 101, is_topic_message: true, text: "Late request",
    } }] }));
    await run.task;
    assert.ok(await reconcileRemovedTelegram(b));
    const detached = await b.inbox.peekState();
    assert.equal(detached?.telegram, undefined);
    assert.deepEqual(detached?.messages, {});
    assert.equal(b.telegram.run, undefined);
    assert.equal(requests(), before);
    if (action === "removal") {
      assert.deepEqual(accounts.list().map(a => a.botId), ["711"]);
      await accounts.importToken("710:fixture", { mode: "shared" });
    } else assert.deepEqual(accounts.list().map(a => a.botId), ["710", "711"]);
    await topics.pair(topics.snapshot("710"), "42", transition.fence);
    const fresh = topics.snapshot("710");
    const local = { ...transition, session: { sessionId: b.id, sessionFile: b.file! } };
    const next = await topics.prepare(fresh, local, "Fresh", { async verify() {}, async create() { return { topicId: 103 }; } });
    const current = await topics.activate(fresh, local, next);
    await coordinator.projectTopic(b, current);
    await assert.rejects(removeTelegram(b, "710", preview, b.life.signal), /changed/);
    await coordinator.serialized(() => detachRemovedTelegram(b, old));
    assert.equal((await b.inbox.peekState())?.telegram?.config.assignmentId, current.assignmentId);
  } finally { await other.writer?.close(); }
});

for (const suppressWatch of [false, true]) test(
  "foreign token rotation reconciles idle active, paused and offline owners" + (suppressWatch ? " without watch hints" : ""),
  { timeout: 15000 }, async t => {
  if (suppressWatch) {
    t.mock.timers.enable({ apis: ["setInterval"] });
    // Successful subscriptions, but no change events, including for the
    // worker and receiver. Only durable reconciliation can wake the owners.
    const watch = t.mock.method(fs, "watch", () => {
      const watcher = new EventEmitter();
      return Object.assign(watcher, { close() { watcher.emit("close"); } });
    });
    syncBuiltinESMExports();
    t.after(() => {
      watch.mock.restore();
      syncBuiltinESMExports();
    });
  }
  const started = deferred<void>();
  const aborted = deferred<void>();
  const nextPoll = deferred<void>();
  const late = deferred<void>();
  const submitted = deferred<void>();
  const confirmation = deferred<void>();
  t.after(() => { late.resolve(); confirmation.resolve(); });
  const { b, coordinator, dir, topics, scope } = await linkedSession(t, () => assert.fail("Unexpected topic creation"),
    async () => Response.json({ ok: true, result: { total_count: 1, photos: [[{}]] } }),
    async (credential, signal) => {
      if (credential.endsWith(":fixture")) {
        started.resolve();
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        await late.promise;
        return Response.json({ ok: true, result: [{ update_id: 1, message: {
          chat: { id: 42, type: "private" }, from: { id: 42, is_bot: false }, message_id: 27,
          date: Math.ceil(Date.now() / 1000) + 10, text: "Old authority", is_topic_message: true, message_thread_id: 101,
        } }] });
      }
      assert.equal(credential, "bot710:replacement");
      nextPoll.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
  const enableWake = (runtime: SessionRuntime, projected?: () => void) => {
    runtime.coordinator.status = () => {
      watchTelegramBinding(runtime);
      observeTelegramMove(runtime);
      projected?.();
    };
  };
  coordinator.reconcile = async () => {};
  coordinator.schedulePump = () => {};
  enableWake(b);
  t.after(() => b.life.abort());

  const pausedProjection = deferred<void>();
  async function participant(id: string, topicId: number) {
    const file = join(dir, id + ".jsonl");
    writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
    const controller = new SessionCoordinator({} as ExtensionAPI, () => dir, () => assert.fail(), async () => assert.fail("Paused owner used Telegram"));
    const open = () => {
      const runtime = { id, file, coordinator: controller, life: new AbortController(), telegram: {}, holds: new Map(),
        inbox: new Inbox(dir, id, file), ctx: { sessionManager: { getSessionId: () => id, getSessionFile: () => file },
          ui: { notify: assert.fail } } } as unknown as SessionRuntime;
      controller.current = runtime;
      t.after(async () => { runtime.life.abort(); await runtime.writer?.close(); });
      return runtime;
    };
    controller.reconcile = async () => {};
    const runtime = open();
    const snapshot = topics.snapshot("710");
    const transition = { session: { sessionId: id, sessionFile: file }, fence: () => true };
    const link = await topics.prepare(snapshot, transition, id, { async verify() {}, async create() { return { topicId }; } });
    const active = await topics.activate(snapshot, transition, link);
    const paused = await topics.update(active, { paused: true }, transition.fence);
    await controller.claimWriter(runtime);
    await controller.projectTopic(runtime, paused);
    return { runtime, paused, open };
  }

  const online = await participant("online-paused", 102);
  enableWake(online.runtime, () => {
    if (online.runtime.state?.telegram?.config.assignmentId !== online.paused.assignmentId) pausedProjection.resolve();
  });
  online.runtime.coordinator.status(online.runtime);
  const offline = await participant("offline", 103);
  await offline.runtime.writer!.close();
  offline.runtime.writer = undefined;
  offline.runtime.life.abort();

  startTelegram(b);
  await started.promise;
  await b.telegram.run!.avatarTask;
  const oldRun = b.telegram.run!;
  const output = telegramWrite(coordinator, b.ctx)!;
  assert.ok(output);
  const publish = t.mock.method(TelegramClient.prototype, "publish", async () => {
    submitted.resolve();
    await confirmation.promise;
    return { botId: "710", chatId: "42", topicId: 101, messageId: 88 };
  });
  const result = publishTelegram(output, "old-output", { destination: "telegram:710:42:101", body: "Old authority", buttons: [["Yes"]] },
    replyTransaction(coordinator, b.ctx, "old-output", "telegram"));
  await submitted.promise;

  const oldLock = coordinator.registry().staleLocks().find(lock => lock.name === "runtime-710");
  assert.ok(oldLock);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { TelegramAccounts } from './extensions/telegram/accounts.ts';
    const accounts = new TelegramAccounts(process.argv[1], async input => {
      const method = String(input).split('/').at(-1);
      if (!['getMe', 'getWebhookInfo'].includes(method)) throw new Error('Unexpected request');
      return Response.json({ ok: true, result: method === 'getMe' ?
        { id: 710, first_name: 'Bot', is_bot: true, username: 'test_bot', has_topics_enabled: true, has_topic_sidebar: true,
          can_join_groups: true, can_read_all_group_messages: false } :
        { url: '' } });
    });
    const replace = async () => (await accounts.replaceToken(await accounts.tokenSnapshot('710'), '710:replacement')).pending;
    process.send(await replace());
    process.once('message', async () => process.send(await replace(), () => process.disconnect()));
  `, dir], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const reply = () => Promise.race([once(child, "message"), exited.then((status) => assert.fail("Rotation process exited: " + status))]);
  assert.equal((await reply())[0], true);
  if (suppressWatch) t.mock.timers.tick(5_000);
  await aborted.promise;
  assert.deepEqual(coordinator.registry().staleLocks().find(lock => lock.name === "runtime-710"), oldLock);
  assert.equal(telegramWrite(coordinator, b.ctx), undefined);
  assert.throws(() => output.assertLive("telegram:710:42:101", { botId: "710", chatId: "42", topicId: 101 }));
  late.resolve();
  // Observe actual release while the submitted publish is still unsettled.
  // Neither a watch event nor completion of the whole runtime proves this.
  const releaseDeadline = AbortSignal.any([t.signal, AbortSignal.timeout(4_000)]);
  while (coordinator.registry().staleLocks().some(lock => lock.name === "runtime-710")) {
    await delay(25, undefined, { signal: releaseDeadline });
  }
  const installed = reply();
  child.send("released");
  assert.equal((await installed)[0], false);
  assert.deepEqual(await exited, [0, null]);

  if (suppressWatch) t.mock.timers.tick(5_000);
  await pausedProjection.promise;
  assert.equal((await b.inbox.peekState())?.telegram?.config.assignmentId, scope.assignmentId, "active owner is still settling");
  confirmation.resolve();
  assert.equal((await result).structuredContent.status, "uncertain");
  assert.equal(publish.mock.callCount(), 1);
  await oldRun.task;
  await nextPoll.promise;
  const active = await b.inbox.peekState();
  assert.equal(active?.telegram?.active, true);
  assert.notEqual(active?.telegram?.config.assignmentId, scope.assignmentId);
  assert.equal(active?.telegram?.config.privateTopicId, 101);
  assert.deepEqual(active?.messages, {});
  assert.equal(active?.replies["old-output"].status, "uncertain");
  assert.equal(resolveTelegramDestination(active!, "telegram:710:42:101:88"), undefined);
  const paused = await online.runtime.inbox.peekState();
  assert.equal(paused?.telegram?.active, false);
  assert.equal(paused?.telegram?.config.privateTopicId, 102);
  assert.notEqual(paused?.telegram?.config.assignmentId, online.paused.assignmentId);
  assert.equal((await offline.runtime.inbox.peekState())?.telegram?.config.assignmentId, offline.paused.assignmentId);
  const cold = offline.open();
  enableWake(cold);
  await cold.coordinator.restore(cold);
  assert.equal(cold.state?.telegram?.active, false);
  assert.equal(cold.state?.telegram?.config.privateTopicId, 103);
  assert.notEqual(cold.state?.telegram?.config.assignmentId, offline.paused.assignmentId);
});

for (const present of [true, false]) test("shared avatar setup, existing photo: " + present, { timeout: 30000 }, async t => {
  const lookup = deferred<void>();
  const resume = deferred<void>();
  let checks = 0;
  let uploads = 0;
  let uncertain = false;
  const { b, coordinator, topics, scope, dir } = await linkedSession(t, () => assert.fail(), async (method, init) => {
    if (method === "getUserProfilePhotos") {
      checks++;
      lookup.resolve();
      await resume.promise;
      return Response.json({ ok: true, result: present ? { total_count: 1, photos: [[{}]] } : { total_count: 0, photos: [] } });
    }
    assert.ok((init!.body as FormData).get("avatar") instanceof File);
    uploads++;
    if (uncertain) throw new Error("response lost");
    return Response.json({ ok: true, result: true });
  });
  coordinator.reconcile = async () => {};
  coordinator.schedulePump = () => {};
  startTelegram(b);
  await lookup.promise;
  const setup = b.telegram.run!.avatarTask;
  const snapshot = topics.snapshot("710");
  const action = telegramProfileActions(b, "710").avatar;
  const accounts = coordinator.registry();
  try {
    assert.equal(b.telegram.run!.ready, true);
    const raw = JSON.parse(readFileSync(join(dir, "pi-bots", "telegram", "account-710"), "utf8"));
    assert.equal(raw.avatarSetupPending, undefined);
    assert.equal(raw.token, undefined);
    assert.equal(raw.sharedToken, "710:fixture");
    await assert.rejects(action(b.life.signal, true), /progress/);
    const sibling = { session: { sessionId: "other", sessionFile: join(dir, "other.jsonl") }, fence: () => true };
    writeFileSync(sibling.session.sessionFile, JSON.stringify({ type: "session", id: "other" }) + "\n");
    const link = await topics.prepare(snapshot, sibling, "Other", { async verify() {}, async create() { return { topicId: 102 }; } });
    const other = await topics.activate(snapshot, sibling, link);
    assert.equal(await accounts.claimSharedAvatar(other, snapshot.registrationId, sibling.fence, b.life.signal), undefined);
    await assert.rejects(accounts.profile("710", sibling.fence).claimAvatar(b.life.signal), /progress/);
  } finally { resume.resolve(); }
  await setup;
  assert.equal(uploads, present ? 0 : 1);
  await action(b.life.signal, false);
  await action(b.life.signal, true);
  assert.equal(uploads, present ? 2 : 3);
  assert.equal(checks, 1);
  uncertain = true;
  await assert.rejects(action(b.life.signal, false), /unconfirmed/);
  const lock = accounts.staleLocks().find(l => l.name === "avatar-710")!;
  assert.ok(lock);
  await assert.rejects(action(b.life.signal, false), /unconfirmed/);
  assert.ok(b.telegram.run!.operation!.fence());
  accounts.recoverLock(lock);
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(action(stopped.signal, false));
  assert.equal(uploads, present ? 3 : 4);
  assert.equal(scope.assignmentId, b.topicAuthority!.assignmentId);
});

test("shared avatar lookup flood evidence defers manual work without holding the avatar lock", { timeout: 15000 }, async t => {
  const started = deferred<void>();
  let photos = 0;
  const { b, coordinator, dir } = await linkedSession(t, () => assert.fail(), async method => {
    photos++;
    assert.equal(method, "getUserProfilePhotos");
    started.resolve();
    return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 120 } }, { status: 429 });
  });
  coordinator.reconcile = async () => {};
  coordinator.schedulePump = () => {};
  startTelegram(b);
  await started.promise;
  await assert.rejects(b.telegram.run!.avatarTask!, /rate limit/);
  assert.throws(() => new TopicBudget(dir, "710").check());
  assert.ok(!coordinator.registry().staleLocks().some(l => l.name === "avatar-710"));
  await assert.rejects(telegramProfileActions(b, "710").avatar(b.life.signal, false), /rate limit/);
  assert.equal(photos, 1);
});

test("verified profile refresh updates only the current shared projection", async t => {
  const { b, dir, coordinator, rename, scope, topics } = await linkedSession(t, () => assert.fail());
  await editTelegramTopic(b, scope, { paused: true }, b.life.signal);
  const old = (await b.inbox.peekState())!.telegram!;
  const sibling = { session: { sessionId: "other", sessionFile: join(dir, "other.jsonl") }, fence: () => true };
  writeFileSync(sibling.session.sessionFile, JSON.stringify({ type: "session", id: "other" }) + "\n");
  const snapshot = topics.snapshot("710");
  const link = await topics.prepare(snapshot, sibling, "Other", { async verify() {}, async create() { return { topicId: 102 }; } });
  await topics.activate(snapshot, sibling, link);
  rename("new_handle_bot");
  await telegramProfileActions(b, "710").refresh(b.life.signal);
  const next = (await b.inbox.peekState())!.telegram!;
  assert.equal(next.config.metadata?.self?.username, "new_handle_bot");
  const { metadata: _metadata, ...unchanged } = next.config;
  assert.deepEqual({ ...next, config: unchanged }, old);
  assert.equal(coordinator.registry().list().find(account => account.botId === "710")?.username, "new_handle_bot");
  assert.equal(topics.snapshot("710").generation, snapshot.generation);
  assert.equal((await new Inbox(dir, sibling.session.sessionId, sibling.session.sessionFile).peekState()), undefined);
});

test("local readiness, receiver claim, observed contact and paused mailbox stages stay distinct", { timeout: 5000 }, async t => {
  const started = deferred<void>();
  const first = deferred<Response>();
  const second = deferred<void>();
  let polls = 0;
  const { b, coordinator, dir, topics, scope } = await linkedSession(t, () => assert.fail(),
    async () => Response.json({ ok: true, result: { total_count: 1, photos: [[{}]] } }),
    async (_credential, signal) => {
      if (++polls === 1) { started.resolve(); return first.promise; }
      second.resolve();
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
  t.after(() => first.resolve(Response.json({ ok: true, result: [] })));
  coordinator.reconcile = async () => {};
  coordinator.schedulePump = () => {};
  const inspect = () => inspectTelegramStatus(b, b.life.signal);
  startTelegram(b);
  await started.promise;
  try {
    assert.equal(b.telegram.run!.ready, true);
    assert.deepEqual(await inspect(), { claimed: true, recent: false, waiting: 0, contact: undefined });
  } finally { first.resolve(Response.json({ ok: true, result: [] })); }
  await second.promise;
  const actual = (await inspect())!;
  assert.ok(actual.claimed && actual.recent && actual.contact);

  await editTelegramTopic(b, scope, { paused: true }, b.life.signal);
  assert.deepEqual(await inspect(), { claimed: false, recent: false, contact: actual.contact, waiting: 0 });
  const accounts = coordinator.registry();
  const snapshot = topics.snapshot("710");
  const receiver = await accounts.openReceiver("710", snapshot.generation, b.life.signal);
  try {
    const address = mailboxScope(snapshot, snapshot.links[0]);
    const mailbox = new TelegramMailbox(dir);
    assert.equal(mailbox.stage(address, { update_id: 1, message: { message_id: 1, chat: { id: 42, type: "private" },
      from: { id: 42, is_bot: false }, is_topic_message: true, message_thread_id: 101, text: "waiting" } }, receiver.fence), "staged");
    assert.deepEqual(await inspect(), { claimed: true, recent: false, contact: actual.contact, waiting: 1 });
    writeFileSync(join(mailbox.root, "mailbox-710-" + scope.assignmentId), "corrupted");
    assert.deepEqual(await inspect(), { claimed: true, recent: false, contact: actual.contact, waiting: "unavailable" });
  } finally { await receiver.close(); }
});

test("manual replacement requires UI and current authority; cold repair sees only the committed new route", async t => {
  let creates = 0;
  const { b, topics, coordinator, scope } = await linkedSession(t, body => {
    creates++;
    assert.equal(body.name, "Work");
    assert.equal(coordinator.topicScope(b).topicId, 101);
    return Response.json({ ok: true, result: { ...body, message_thread_id: 202 } });
  });
  await editTelegramTopic(b, scope, { typingEnabled: true }, b.life.signal);
  const optedIn = coordinator.topicScope(b);
  const snapshot = topics.snapshot("710");
  const replace = () => replaceTelegramTopic(b, snapshot, snapshot.links[0], b.life.signal);
  Object.assign(b.ctx, { hasUI: false });
  await assert.rejects(replace());
  Object.assign(b.ctx, { hasUI: true });
  b.telegram.changingMode = true;
  await assert.rejects(replace());
  b.telegram.changingMode = false;
  assert.equal(creates, 0);
  const projection = t.mock.method(coordinator, "projectTopic", async () => { throw new Error("interrupted"); });
  await assert.rejects(replace(), /interrupted/);
  projection.mock.restore();
  assert.throws(() => topics.current(optedIn));
  assert.equal((await b.inbox.peekState())!.telegram!.config.privateTopicId, 101);
  b.topicAuthority = undefined;
  await coordinator.repairTopic(b);
  assert.equal(coordinator.topicScope(b).topicId, 202);
  assert.equal(b.state?.telegram?.active, true);
  assert.notEqual(b.state?.telegram?.config.assignmentId, scope.assignmentId);
  assert.equal(typingScopeLabel(b.state!.telegram!.config, true), "Off");
  await assert.rejects(replace());
  assert.equal(creates, 1);
});

for (const status of [403, 500]) test("linked replacement retains source after " + status, async t => {
  let creates = 0;
  const { b, topics, coordinator, scope } = await linkedSession(t, () => {
    creates++;
    return Response.json({ ok: false, error_code: status, description: "fixture" }, { status });
  });
  const snapshot = topics.snapshot("710");
  const old = snapshot.links[0];
  const replace = () => replaceTelegramTopic(b, snapshot, old, b.life.signal);
  await assert.rejects(replace(), status === 403 ? /unblock/ : /unavailable/);
  assert.deepEqual(coordinator.topicScope(b), scope);
  const fresh = coordinator.registry().topics.snapshot("710");
  const attempt = fresh.attempts.at(-1)!;
  assert.equal(attempt.status, status === 403 ? "rejected" : "pending");
  if (status === 403) return;
  await b.writer!.close();
  b.writer = undefined;
  b.topicAuthority = undefined;
  b.state = await b.inbox.loadState();
  await coordinator.repairTopic(b);
  assert.deepEqual(coordinator.topicScope(b), scope);
  await assert.rejects(replace(), /Recover/);
  const code = await coordinator.recoverTopic(b, fresh, attempt.attemptId, "challenge", b.life.signal, old);
  assert.ok(typeof code === "string");
  await topics.observeRecovery(fresh, { chatId: "42", senderId: "42", topicId: 222, code }, () => true);
  await coordinator.recoverTopic(b, fresh, attempt.attemptId, { code, topicId: 222 }, b.life.signal, old);
  await replaceTelegramTopic(b, fresh, old, b.life.signal, attempt.attemptId);
  assert.equal(coordinator.topicScope(b).topicId, 222);
  assert.throws(() => topics.current(scope));
  assert.equal(creates, 1);
});

test("a mode change during creation fences the result without stopping or replacing the source", async t => {
  const { b, topics, coordinator, scope } = await linkedSession(t, body => {
    b.telegram.changingMode = true;
    return Response.json({ ok: true, result: { ...body, message_thread_id: 203 } });
  });
  const snapshot = topics.snapshot("710");
  await assert.rejects(replaceTelegramTopic(b, snapshot, snapshot.links[0], b.life.signal));
  assert.deepEqual(coordinator.topicScope(b), scope);
  assert.equal(topics.snapshot("710").attempts.at(-1)?.status, "pending");
});

test("dormant replacement leaves the other active bot and inbox untouched", async t => {
  const { b, topics, coordinator, scope } = await linkedSession(t, body =>
    Response.json({ ok: true, result: { ...body, message_thread_id: 204 } }));
  const target = topics.snapshot("711");
  const transition = { session: { sessionId: b.id, sessionFile: b.file! }, fence: () => true };
  await topics.prepare(target, { ...transition, replace: scope }, "Dormant", { async verify() {}, async create() { return { topicId: 103 }; } });
  const dormant = topics.snapshot("711");
  const before = await b.inbox.peekState();
  await replaceTelegramTopic(b, dormant, dormant.links[0], b.life.signal);
  const next = topics.snapshot("711").links[0];
  assert.equal(next.topicId, 204);
  assert.equal(next.assignment, undefined);
  assert.deepEqual(coordinator.topicScope(b), scope);
  assert.deepEqual(await b.inbox.peekState(), before);
});

test("a local reservation failure closes the attempt without blaming Telegram or submitting", async t => {
  let creates = 0;
  const { b, topics } = await linkedSession(t, () => { creates++; throw new Error("Unexpected create"); });
  t.mock.method(TopicBudget.prototype, "reserve", async () => { throw new Error("private fixture"); });
  await assert.rejects(connectTelegramTopic(b, topics.snapshot("711"), b.life.signal), /not sent.*local/);
  assert.equal(creates, 0);
  assert.equal(topics.snapshot("711").attempts[0].status, "rejected");
});

for (const [code, description, remedy] of [
  [400, "Bad Request: chat not found", /paired.*https:\/\/t\.me\/test_bot.*Start.*unblock/],
  [403, "private fixture", /https:\/\/t\.me\/test_bot.*unblock/],
  [401, "private fixture", /token/],
  [400, "private fixture", /BotFather/],
  [429, "private fixture", /Wait 32 seconds/],
  [500, "private fixture", /unavailable/],
] as const) {
  test(`topic switch keeps the source on ${code} ${description}`, async t => {
    let creates = 0;
    const { b, topics, scope, requests } = await linkedSession(t, () => {
      creates++;
      return Response.json({ ok: false, error_code: code, description, parameters: { retry_after: 32 } }, { status: code });
    });
    const target = () => topics.snapshot("711");
    const connect = () => connectTelegramTopic(b, target(), b.life.signal);
    await assert.rejects(connect(), (error: Error) => {
      assert.match(error.message, remedy);
      assert.doesNotMatch(error.message, /fixture|Bad Request/);
      return true;
    });
    const before = requests();
    if (code === 429) {
      await assert.rejects(connect(), /not sent.*Wait \d+ seconds/);
      assert.equal(requests(), before);
    }
    if (code === 500) await assert.rejects(connect(), /Recover/);
    assert.equal(creates, 1);
    assert.deepEqual(target().attempts.map(a => a.status), [code === 500 ? "pending" : "rejected"]);
    assert.equal(target().links.length, 0);
    assert.equal(topics.snapshot("710").links[0].assignment?.assignmentId, scope.assignmentId);
    assert.equal((await b.inbox.peekState())?.telegram?.config.assignmentId, scope.assignmentId);
  });
}

test("credential attention allows profile abandonment and exact saved-session local disconnect", async t => {
  const { b, dir, id, save, coordinator, topics, scope, requests } = await linkedSession(t, () => { throw new Error("Unknown result"); });
  await assert.rejects(connectTelegramTopic(b, topics.snapshot("711"), b.life.signal), /unavailable/);
  const signal = b.life.signal;
  await assert.rejects(disconnectLocalTelegramTopic(b, scope, signal));
  for (const botId of ["710", "711"]) {
    const path = join(dir, "pi-bots", "telegram", "account-" + botId);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), needsAttention: true }));
  }
  const before = requests();
  assert.throws(() => coordinator.topicScope(b));
  const pending = topics.disconnectSnapshot("711");
  const attempt = pending.attempts[0];
  save("other");
  await assert.rejects(disconnectLocalTelegramTopic(b, scope, signal));
  await topics.abandonInitial(pending, attempt, () => true);
  save(id);
  assert.equal(topics.disconnectSnapshot("711").attempts[0].status, "replaced");
  await assert.rejects(disconnectLocalTelegramTopic(b, { ...scope, revision: "stale" }, signal));
  assert.equal((await b.inbox.peekState())?.telegram?.config.assignmentId, scope.assignmentId);
  assert.equal(await disconnectLocalTelegramTopic(b, scope, signal), true);
  assert.equal((await b.inbox.peekState())?.telegram, undefined);
  assert.equal(topics.disconnectSnapshot("710").links[0].assignment, undefined);
  assert.equal(requests(), before);
});
