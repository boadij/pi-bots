import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import timers from "node:timers/promises";
import { inboundLimit, TelegramClient, TelegramError, normalizeTelegramMessage, telegramLegacyConversationControl, telegramMessageSource, pollTelegram, selectTelegramPublication } from "../extensions/telegram/telegram.ts";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { registerManaged, startTelegram, telegramWrite } from "../extensions/telegram/runtime.ts";
import type { TelegramState } from "../extensions/core/model.ts";
import { telegramKeyboardMarkup, validTelegramButtons, telegramEventId, telegramTypingRoute, type TelegramSource, type TelegramMetadata } from "../extensions/telegram/model.ts";
import type { TelegramIdentity, TelegramUpdate } from "../extensions/telegram/telegram.ts";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

const token = "123:synthetic_test_token";
const bot = { id: 123, is_bot: true, first_name: "Bot" };
const human = { id: 42, is_bot: false, first_name: "Human" };
const identity: TelegramIdentity = { botId: "123", name: "Bot", username: "Review_bot", usernames: ["review_bot", "alias"],
  canJoinGroups: true, canReadAllGroupMessages: false, canManageBots: true, hasTopicsEnabled: false };
const chat = { id: -1001, type: "supergroup" };
const base = { message_id: 50, date: 1_800_000_000, from: human, chat, message_thread_id: 13, is_topic_message: true };
const target = { botId: "123", chatId: "-1001", topicId: 13, messageId: 50 };
const keyboard = { assignmentId: "c368a8ba-0c71-42cc-97f6-282f104805ed", rows: [["Yes", "No"], ["Other"]] };
const markup = telegramKeyboardMarkup({ id: "send", target, keyboard })!;
const choice = markup.inline_keyboard[0][0];
const origin = { ...base, from: bot, chat: { ...chat, is_forum: true }, rich_message: { blocks: [] }, reply_markup: markup };
const query = { id: "opaque", from: human, chat_instance: "chat", message: origin, data: choice.callback_data };
const ok = (result: unknown) => Response.json({ ok: true, result });
const update = (id: number, message: object) => ({ update_id: id, message });
const entity = (type: string, offset: number, length: number) => ({ type, offset, length });

function fixture(fn: (method: string, body: unknown) => Response | Promise<Response>): TelegramClient {
  return new TelegramClient(token, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.telegram.org");
    assert.equal(url.pathname.split("/")[1], "bot" + token);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    return fn(url.pathname.split("/")[2], typeof init?.body === "string" ? JSON.parse(init.body) as unknown : init?.body);
  });
}

test("profile photo lookup fails closed; update sends a native JPEG attachment", async () => {
  for (const [result, present] of [
    [{ total_count: 0, photos: [] }, false],
    [{ total_count: 1, photos: [[{ file_id: "photo" }]] }, true],
  ] as const) {
    assert.equal(await fixture((method, body) => {
      assert.equal(method, "getUserProfilePhotos");
      assert.deepEqual(body, { user_id: 123, limit: 1 });
      return ok(result);
    }).hasProfilePhoto(), present);
  }
  for (const result of [{}, { total_count: 0, photos: [[{}]] }, { total_count: 1, photos: [] }]) {
    await assert.rejects(fixture(() => ok(result)).hasProfilePhoto(), TelegramError);
  }
  const bytes = Buffer.from([255, 216, 255, 0]);
  await fixture(async (method, body) => {
    assert.equal(method, "setMyProfilePhoto");
    assert.ok(body instanceof FormData);
    assert.deepEqual(JSON.parse(String(body.get("photo"))), { type: "static", photo: "attach://avatar" });
    const file = body.get("avatar");
    assert.ok(file instanceof File);
    assert.equal(file.type, "image/jpeg");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
    return ok(true);
  }).setProfilePhoto(bytes);
});

async function receive(values: unknown[]): Promise<TelegramUpdate[]> {
  const received: TelegramUpdate[] = [];
  const requests: unknown[] = [];
  const signal = AbortSignal.timeout(2000);
  await pollTelegram(fixture((method, request) => {
    assert.equal(method, "getUpdates");
    requests.push(request);
    return ok(requests.length === 1 ? values : []);
  }), { signal, fence() {}, handle(value) { received.push(value); },
    shouldStop: () => received.length === values.length, allowedUpdates: ["message", "managed_bot", "message_reaction", "my_chat_member"], onError(error) { throw error; } });
  assert.equal(signal.aborted, false);
  assert.equal(received.length, values.length);
  assert.deepEqual(requests[0], { allowed_updates: ["message", "managed_bot", "message_reaction", "my_chat_member"], limit: 20, timeout: 30 });
  return received;
}

void test("button labels are exact bounded Unicode and tokens bind publication, assignment and position", () => {
  const rows = Array.from({ length: 8 }, (_, i) => [String(i), String(i + 8)]);
  assert.ok(validTelegramButtons(rows));
  assert.ok(validTelegramButtons([["🌕".repeat(64), "é", "e\u0301"]]));
  for (const invalid of [null, [], [[]], [...rows, ["extra"]], [[...rows.flat(), "extra"]], [["a"], ["a"]],
    ...[1, "", " a", "a ", "a\x00b", "a\x85b", "a\u2028b", "a\u2029b", "\ud800", "🌕".repeat(65)].map(v => [[v]])]) {
    assert.equal(validTelegramButtons(invalid), false);
  }
  assert.deepEqual(markup.inline_keyboard.map(row => row.map(b => b.text)), keyboard.rows);
  assert.equal(new Set(markup.inline_keyboard.flat().map(b => b.callback_data)).size, 3);
  assert.match(choice.callback_data, /^pb1:[A-Za-z0-9_-]{43}$/);
  const intent = { id: "send", target, keyboard };
  assert.deepEqual(telegramKeyboardMarkup(intent), markup);
  for (const changed of [{ id: "other" }, { target: { ...target, botId: "124" } },
    { keyboard: { ...keyboard, assignmentId: "c368a8ba-0c71-42cc-97f6-282f104805ee" } }]) {
    assert.notEqual(telegramKeyboardMarkup({ ...intent, ...changed })!.inline_keyboard[0][0].callback_data, choice.callback_data);
  }
});

void test("anchored publish verifies pinned keyboard sender and exact markup without retry", async () => {
  const sent = { ...origin, message_id: 51, reply_to_message: base };
  const ordinary = fixture(() => ok({ ...sent, from: undefined, reply_markup: undefined }));
  assert.equal((await ordinary.publish(target, "?", "rich")).messageId, 51);
  const calls: unknown[] = [];
  const client = fixture((method, body) => { calls.push({ method, body }); return ok(sent); });
  await assert.rejects(client.publish(target, "?", "rich", undefined, false, { inline_keyboard: [[]] }), { kind: "invalid_request" });
  assert.equal((await client.publish(target, "?", "rich", undefined, false, markup)).messageId, 51);
  assert.deepEqual(calls, [{ method: "sendRichMessage", body: { chat_id: chat.id, message_thread_id: 13,
    reply_parameters: { message_id: 50, allow_sending_without_reply: false }, rich_message: { markdown: "?" }, reply_markup: markup } }]);
  const mismatches = [undefined, { inline_keyboard: [markup.inline_keyboard.flat()] },
    ...[{ url: "https://example.org" }, { text: "changed" }, { callback_data: markup.inline_keyboard[0][1].callback_data }]
      .map(change => ({ inline_keyboard: [[{ ...choice, ...change }, markup.inline_keyboard[0][1]], markup.inline_keyboard[1]] }))];
  for (const fields of [{ from: undefined }, { from: { ...bot, is_bot: false } }, { from: { ...bot, id: 124 } },
    ...mismatches.map(reply_markup => ({ reply_markup }))]) {
    let attempts = 0;
    await assert.rejects(fixture(() => { attempts++; return ok({ ...sent, ...fields }); }).publish(target, "?", "rich", undefined, false, markup),
      { kind: "invalid_response", definitive: false });
    assert.equal(attempts, 1);
  }
});

void test("keyboard edits verify the registered target and only accept a specific already-applied rejection", async () => {
  const selected = telegramKeyboardMarkup({ id: "send", target, keyboard }, { row: 0, col: 0 })!;
  await fixture((method, body) => {
    assert.equal(method, "editMessageReplyMarkup");
    assert.deepEqual(body, { chat_id: chat.id, message_id: target.messageId, reply_markup: selected });
    return ok({ ...origin, reply_markup: selected });
  }).editKeyboard(target, selected);
  await assert.rejects(fixture(() => ok({ ...origin, message_id: 51, reply_markup: selected })).editKeyboard(target, selected), { kind: "invalid_response" });
  const rejection = (description: string) => Response.json({ ok: false, error_code: 400, description }, { status: 400 });
  await fixture(() => rejection("Bad Request: message is not modified")).editKeyboard(target, selected);
  await assert.rejects(fixture(() => rejection("Bad Request: message can't be edited")).editKeyboard(target, selected), { kind: "rejected" });
});

void test("callback spinner answers precede handling even for unsupported actors, origins and data", async () => {
  const decorated = telegramKeyboardMarkup({ id: "send", target, keyboard }, { row: 0, col: 0 })!;
  const queries = [query, { ...query, message: { ...origin, edit_date: origin.date + 1, reply_markup: decorated } }, { ...query, from: bot }, { ...query, inline_message_id: "inline" }, { ...query, game_short_name: "game" },
    ...["", "🌕".repeat(17), "\ud800", null].map(data => ({ ...query, data })),
    ...[{ date: 0 }, { message_id: 0 }, { from: human }, { sender_chat: chat }, { forward_origin: {} }, { ephemeral_message_id: 1 },
      { business_connection_id: "x" }, { guest_query_id: "x" }, { widget: {} }, { reply_markup: undefined }, { message_thread_id: -1 },
      { chat: { ...chat, type: "channel" } }, { chat: { ...chat, is_direct_messages: true } },
      { chat: { type: "private", id: 43 } }].map(fields => ({ ...query, message: { ...origin, ...fields } }))];
  const answers: unknown[] = [];
  const received: TelegramUpdate[] = [];
  const polls: unknown[] = [];
  await pollTelegram(fixture((method, body) => {
    if (method === "getUpdates") {
      const start = polls.length * 20;
      polls.push(body);
      return ok(queries.slice(start, start + 20).map((q, i) => ({ update_id: start + i + 1, callback_query: { ...q, id: String(start + i) } })));
    }
    answers.push({ method, body, handled: received.length });
    return answers.length === 1 ? Response.json({ ok: false, error_code: 400 }) : ok(true);
  }), { signal: AbortSignal.timeout(2000), fence() {}, allowedUpdates: ["callback_query"], onError(error) { throw error; },
    handle(value) { received.push(value); }, shouldStop: () => received.length === queries.length });
  assert.deepEqual(answers, queries.map((_, i) => ({ method: "answerCallbackQuery", body: { callback_query_id: String(i), cache_time: 0 }, handled: i })));
  assert.deepEqual(polls.at(-1), { allowed_updates: ["callback_query"], limit: 20, timeout: 0, offset: queries.length + 1 });
  for (const [i, value] of received.entries()) {
    assert.equal(value.kind, "callback");
    assert.equal(value.queryId, String(i));
    assert.equal(new Date(value.observedAt).toISOString(), value.observedAt);
    if (i > 1) assert.equal(value.candidate, undefined);
    else {
      assert.deepEqual(value.candidate?.target, target);
      assert.equal(value.candidate?.senderId, "42");
      assert.equal(value.candidate?.data, query.data);
      assert.deepEqual(value.candidate?.markup, i ? decorated : markup);
      assert.equal(value.candidate?.isTopicMessage, true);
      assert.equal(value.candidate?.context.chat.isForum, true);
    }
  }
});

void test("unsafe callback IDs hold the offset; cancelled or invalid answers never imply success", async () => {
  const calls: string[] = [];
  const client = fixture(method => { calls.push(method); return ok(false); });
  for (const id of ["", "🌕".repeat(65), "\ud800"]) await assert.rejects(client.answerCallbackQuery(id), { kind: "invalid_request" });
  await assert.rejects(client.answerCallbackQuery(query.id, AbortSignal.abort()), { kind: "cancelled" });
  await assert.rejects(client.answerCallbackQuery(query.id), { kind: "invalid_response" });
  await assert.rejects(pollTelegram(fixture(method => { calls.push(method); return ok([{ update_id: 1, callback_query: { id: "" } }]); }),
    { signal: AbortSignal.timeout(2000), fence() {}, allowedUpdates: ["callback_query"], handle() { assert.fail(); }, onError(error) { throw error; } }),
    { kind: "invalid_response" });
  assert.deepEqual(calls, ["answerCallbackQuery", "getUpdates"]);
});

void test("a prepared Telegram write cannot survive application or revoke/regrant within one receiver", () => {
  const ctx = { sessionManager: { getSessionId: () => "session", getSessionFile: () => "file" } };
  const config = { botId: "123", assignmentId: keyboard.assignmentId, writesEnabled: true, chats: { "42": "2026-01-01T00:00:00.000Z" } };
  const state = { telegram: { active: true, config, policyRevision: "original" } };
  const b = { id: "session", file: "file", state, ctx, coordinator: { bound: () => true },
    telegram: { run: { controller: new AbortController(), ready: true, operation: { fence: () => true } } } } as unknown as SessionRuntime;
  b.coordinator.current = b;
  const prepared = telegramWrite(b.coordinator, b.ctx)!;
  const check = () => prepared.assertLive("telegram:123:42:0", { botId: "123", chatId: "42" });
  check();
  b.telegram.policyApplying = true;
  assert.throws(check, { reason: "authority_changed" });
  b.telegram.policyApplying = false;
  state.telegram = { ...state.telegram, policyRevision: "revoked", config: { ...config, writesEnabled: false } };
  assert.equal(telegramWrite(b.coordinator, b.ctx), undefined);
  state.telegram = { ...state.telegram, policyRevision: "regranted", config };
  assert.throws(check, { reason: "authority_changed" });
  assert.ok(telegramWrite(b.coordinator, b.ctx));
});

void test("receiver retries opening but reports terminal failure and warns once per assignment and visibility outage", async t => {
  const policy = { botId: identity.botId, operatorId: "42" };
  const config = { ...policy, assignmentId: "first" };
  const state = { telegram: { active: true, config, policyRevision: "current" } };
  let opening = true;
  let privacy = true;
  const notices: string[] = [];
  const accounts = {
    reservation: () => ({ sessionId: "session", assignmentId: config.assignmentId }),
    nameRecordStatus: () => "absent", nameRecord: () => undefined, nameGeneration: () => "gen", saveNameRecord: async () => { throw new Error("unused"); },
    withAuthority: (_operation: unknown, work: (authority: unknown) => Promise<void>) => work({ read: () => ({ policy, revision: "current" }) }),
    async open() {
      if (opening) { opening = false; throw new TelegramError("unavailable"); }
      return { identity, fence: () => true, close() {} };
    },
    setGroupReception() { if (privacy) throw new TelegramError("rejected"); },
    enablePeerReception() { throw new TelegramError("rejected"); },
  };
  const b = {
    id: "session", telegram: {}, state, inbox: { peekState() { throw new TelegramError("unavailable"); } },
    ctx: { ui: { notify: (message: string) => notices.push(message) } },
    coordinator: { bound: () => true, status() {}, registry: () => accounts,
      serialized: (work: () => Promise<void>) => work() },
  } as unknown as SessionRuntime;
  function start() {
    startTelegram(b);
    return b.telegram.run!.task!;
  }
  await retryOnce(t, start(), 500, () => assert.equal(b.telegram.problem?.kind, "retrying"));
  assert.equal(b.telegram.problem?.kind, "blocked");
  const initial = notices.splice(0);
  assert.ok(initial.length);
  await start();
  assert.deepEqual(notices, []);
  privacy = false;
  await start();
  privacy = true;
  await start();
  assert.ok(notices.length && notices.every(message => initial.includes(message)));
  notices.length = 0;
  config.assignmentId = "replacement";
  await start();
  assert.deepEqual(notices, initial);
});

void test("cancelled creation account retries never degrade the listening agent", async t => {
  const manager = { botId: "200", username: "CreatorBot", role: "manager" } as const;
  const state = { telegram: { active: true, config: { botId: identity.botId, assignmentId: "first" }, policyRevision: "current" } };
  let ready!: () => void, respond!: (updates: never[]) => void;
  const listening = new Promise<void>(resolve => { ready = resolve; });
  const contact = new Promise<never[]>(resolve => { respond = resolve; });
  const agent = { getUpdates() {
    if (b.telegram.contact) b.telegram.run!.controller.abort();
    ready();
    return contact;
  } };
  const accounts = {
    reservation: () => ({ sessionId: "session", assignmentId: "first" }),
    nameRecordStatus: () => "absent", nameRecord: () => undefined, nameGeneration: () => "gen", saveNameRecord: async () => { throw new Error("unused"); },
    managedBotLink: () => "https://t.me/newbot/CreatorBot",
    withAuthority: (_operation: unknown, work: (authority: unknown) => Promise<void>) => work({ read: () => ({ policy: { botId: identity.botId }, revision: "current" }) }),
    open(botId: string) {
      const client = botId === manager.botId ? fixture(() => new Response(null, { status: 503 })) : agent;
      return { identity: { ...identity, botId }, client, fence: () => true, close() {} };
    },
  };
  let cancel!: () => void;
  const dialog = new Promise<string>(resolve => { cancel = () => resolve("Cancel"); });
  const b = {
    id: "session", telegram: {}, state, inbox: { peekState: () => state }, cwd: "/tmp/project",
    ctx: { cwd: "/tmp/project", sessionManager: { getSessionName: () => undefined }, ui: { select: () => dialog,
      custom(factory: (tui: unknown, theme: never, keys: KeybindingsManager, done: (value: unknown) => void) => { handleInput?: (data: string) => void }) {
        const results: unknown[] = [];
        const component = factory({ terminal: { rows: 24 }, requestRender() {} },
          { fg: (_c: string, v: string) => v, bold: (v: string) => v } as never, new KeybindingsManager(TUI_KEYBINDINGS), result => results.push(result));
        component.handleInput?.("\r"); component.handleInput?.("\r"); component.handleInput?.("\r");
        return Promise.resolve(results[0]);
      } } },
    coordinator: { bound: () => true, status() {}, registry: () => accounts, commit: () => true,
      serialized: (work: () => Promise<void>) => work(), reconcile() {}, schedulePump() {} },
  } as unknown as SessionRuntime;
  startTelegram(b);
  const receiver = b.telegram.run!.task!;
  await Promise.race([listening, receiver]);
  assert.ok(b.telegram.run?.ready);
  const setup = registerManaged(b, manager, new AbortController().signal);
  await retryOnce(t, setup, 500, cancel);
  assert.equal(b.telegram.problem, undefined);
  respond([]);
  await receiver;
  assert.ok(b.telegram.contact);
  assert.equal(b.telegram.problem, undefined);
});

async function retryOnce(t: TestContext, poll: Promise<unknown>, ms: number, beforeRetry: () => void) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeout = timers.setTimeout;
  const scheduled = new Promise<number | undefined>(resolve => {
    t.mock.method(timers, "setTimeout", (...args: Parameters<typeof timeout>) => {
      const pending = timeout(...args);
      resolve(args[0]);
      return pending;
    });
  });
  try {
    assert.equal(await Promise.race([scheduled, poll]), ms);
    t.mock.timers.tick(ms - 1);
    beforeRetry();
    t.mock.timers.tick(1);
    await poll;
  } finally {
    // Forget the spy before restoring real time, including at automatic test cleanup.
    t.mock.reset();
  }
}

void test("callback answer credential and conflict errors stop admission; rate limits defer the next answer", async t => {
  for (const status of [401, 409, 429]) {
    const events: string[] = [];
    const run = pollTelegram(fixture(method => {
      events.push(method);
      if (method === "getUpdates") return ok(events.length === 1 ? [1, 2].map(update_id => ({ update_id, callback_query: query })) : []);
      if (events.length === 2) return Response.json({ ok: false, error_code: status, parameters: { retry_after: 1 } });
      return ok(true);
    }), { signal: AbortSignal.timeout(3000), allowedUpdates: ["callback_query"], fence() {}, onError(error) { events.push(error.kind); },
      handle(value) { events.push(String(value.updateId)); }, shouldStop: () => events.includes("2") });
    if (status !== 429) {
      const kind = status === 401 ? "credential" : "conflict";
      await assert.rejects(run, { kind });
      assert.deepEqual(events, ["getUpdates", "answerCallbackQuery", kind]);
    } else {
      await retryOnce(t, run, 1000, () => assert.deepEqual(events, ["getUpdates", "answerCallbackQuery", "rate_limited", "1"]));
      assert.deepEqual(events, ["getUpdates", "answerCallbackQuery", "rate_limited", "1", "answerCallbackQuery", "2", "getUpdates"]);
    }
  }
});

void test("typing sends only pinned native action parameters and requires true", async () => {
  const calls: unknown[] = [];
  const client = fixture((method, body) => { assert.equal(method, "sendChatAction"); calls.push(body); return ok(true); });
  const signal = AbortSignal.timeout(2000);
  const route = { botId: "123", chatId: "42" };
  await client.typing(route, signal);
  await client.typing({ ...route, chatId: "-1001", messageThreadId: 13 }, signal);
  for (const invalid of [{ botId: "124" }, { chatId: "@name" }, { chatId: "042" }, { messageThreadId: 0 }, { messageThreadId: 2 ** 53 }]) {
    await assert.rejects(client.typing({ ...route, ...invalid }, signal), { kind: "invalid_request" });
  }
  await assert.rejects(client.typing(route, AbortSignal.abort()), { kind: "cancelled" });
  assert.deepEqual(calls, [{ chat_id: 42, action: "typing" }, { chat_id: -1001, action: "typing", message_thread_id: 13 }]);
  for (const result of [false, "true"]) await assert.rejects(fixture(() => ok(result)).typing(route, signal), { kind: "invalid_response" });
  await assert.rejects(fixture(() => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7 } }, { status: 429 }))
    .typing(route, signal), { kind: "rate_limited", retryAfter: 7 });
});

void test("typing requires compatible topology and exact positive reaction ancestry", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const group = { botId: "123", chatId: "-1001" };
  const personal = { botId: "123", chatId: "42" };
  const metadata: TelegramMetadata = { senders: {}, chats: { "-1001": { type: "supergroup", isForum: true, observedAt: at,
    topics: { 13: { messageId: 13 } } } } };
  const state: TelegramState = { version: 6, sessionId: "s", messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: true, activatedAt: at, config: { botId: "123", assignmentId: "a", writesEnabled: true,
      chats: { "42": at, "-1001": at }, senders: { "42": at }, metadata } } };
  const source: TelegramSource = { provider: "telegram", id: telegramEventId(target), target, senderId: "42", triggeredAt: at,
    format: "text", addressing: { kind: "reply" }, context: { chat: { type: "supergroup", isForum: true } }, conversationTopic: "13" };
  const named = { ...group, messageThreadId: 13 };
  assert.deepEqual(telegramTypingRoute(state, source, false), named);
  assert.deepEqual(telegramTypingRoute(state, { ...source, conversationTopic: "1" }, false), group);
  const reaction: TelegramSource = { ...source, addressing: { kind: "reaction" }, conversationTopic: undefined };
  assert.equal(telegramTypingRoute(state, reaction, false), undefined);
  state.messages[source.id] = { source, messageId: source.id, deliveryId: "d", artifactPath: "p", fileName: "f",
    contentDigest: "digest", status: "delivered", receivedAt: at };
  assert.deepEqual(telegramTypingRoute(state, reaction, false), named);
  assert.equal(telegramTypingRoute(state, { ...reaction, target: { ...target, topicId: 14 } }, false), undefined);
  const result = { ...target, messageId: 51 };
  state.replies.r = { provider: "telegram", id: "r", target, result, status: "published", publishedAt: at, startedAt: at, bodyDigest: "digest" };
  const published = () => telegramTypingRoute(state, { ...reaction, target: result }, false);
  assert.deepEqual(published(), named);
  source.conversationTopic = undefined;
  assert.equal(published(), undefined);
  source.conversationTopic = "1";
  assert.deepEqual(published(), group);
  const forum = metadata.chats[group.chatId];
  forum.topics = { 1: { messageId: 1, state: "hidden" }, 13: { messageId: 13, state: "closed" } };
  assert.equal(published(), undefined);
  source.conversationTopic = "13";
  assert.equal(published(), undefined);
  forum.isForum = false;
  assert.equal(published(), undefined);
  assert.deepEqual(telegramTypingRoute(state, { ...source, conversationTopic: undefined, context: { chat: { type: "supergroup" } } }, false), group);
  const direct: TelegramSource = { ...source, target: { ...personal, messageId: 52 }, conversationTopic: undefined,
    addressing: { kind: "private" }, context: { chat: { type: "private" } } };
  assert.deepEqual(telegramTypingRoute(state, direct, false), personal);
  assert.equal(telegramTypingRoute(state, direct, true), undefined);
  direct.target.topicId = 1;
  assert.deepEqual(telegramTypingRoute(state, direct, true), { ...personal, messageThreadId: 1 });
  assert.equal(telegramTypingRoute(state, direct, false), undefined);
});

void test("private topic capability and targeted group preflight use strict native identity and flags", async () => {
  const me = { ...bot, username: "Review_bot", can_join_groups: true, can_read_all_group_messages: false };
  assert.equal((await fixture(() => ok({ ...me, has_topics_enabled: true })).getMe()).hasTopicsEnabled, true);
  await assert.rejects(fixture(() => ok({ ...me, has_topics_enabled: 1 })).getMe(), TelegramError);
  const calls: unknown[] = [];
  for (const info of [chat, { ...chat, is_forum: true }, { ...chat, type: "group" }]) {
    const client = fixture((method, body) => { calls.push([method, body]); return ok(info); });
    const group = await client.getGroupChat("-1001");
    assert.equal(group.type, info.type);
    assert.equal(group.isForum, "is_forum" in info ? true : undefined);
  }
  assert.deepEqual(calls, Array(3).fill(["getChat", { chat_id: -1001 }]));
  for (const info of [{ ...chat, id: -1 }, { ...chat, type: "channel" }, { ...chat, is_forum: 1 },
    { ...chat, is_direct_messages: true }, { ...chat, type: "group", is_forum: true }]) {
    await assert.rejects(fixture(() => ok(info)).getGroupChat("-1001"), { kind: "invalid_response" });
  }
  await assert.rejects(fixture(() => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7 } }))
    .getGroupChat("-1001"), { kind: "rate_limited", retryAfter: 7 });
});

void test("optional profile reads distinguish empty, malformed and rate-limited descriptions", async () => {
  const client = fixture(method => {
    if (method === "getMyDescription") return ok({ description: "" });
    assert.equal(method, "getMyShortDescription");
    return ok({ short_description: "Review agent" });
  });
  assert.deepEqual(await client.getProfileDescriptions(), { description: "", shortDescription: "Review agent" });
  const malformed = fixture(method => method === "getMyDescription" ? ok({ description: "x".repeat(513) }) : ok({ short_description: 42 }));
  assert.deepEqual(await malformed.getProfileDescriptions(), {});
  const rateLimited = fixture(method => {
    assert.equal(method, "getMyDescription");
    return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7 } }, { status: 429 });
  });
  assert.deepEqual(await rateLimited.getProfileDescriptions(), { retryAfter: 7 });
});

void test("group details verify native chat, count, self membership and administrators", async () => {
  const client = fixture((method, body) => {
    assert.equal((body as { chat_id: number }).chat_id, -1001);
    if (method === "getChat") return ok({ ...chat, title: "Development", description: "Group", is_forum: true });
    if (method === "getChatMemberCount") return ok(3);
    if (method === "getChatMember") {
      assert.deepEqual(body, { chat_id: -1001, user_id: 123 });
      return ok({ status: "member", user: bot });
    }
    assert.equal(method, "getChatAdministrators");
    assert.deepEqual(body, { chat_id: -1001, return_bots: true });
    return ok([{ status: "creator", user: human }]);
  });
  const result = await client.getGroupDetails("-1001");
  assert.deepEqual(result.details, { description: "Group", memberCount: 3, selfStatus: "member", administratorIds: ["42"] });
  assert.equal(result.chat?.name, "Development");
  await assert.rejects(fixture(() => ok({ ...chat, id: -1002 })).getGroupDetails("-1001"), TelegramError);
});

void test("native bot membership distinguishes addition, removal and role changes", async () => {
  const membership = (status: string, is_member?: boolean) => ({ status, user: bot, is_member });
  const event = (oldStatus: string, newStatus: string, isMember?: boolean) => ({
    chat, from: human, date: base.date, old_chat_member: membership(oldStatus), new_chat_member: membership(newStatus, isMember),
  });
  const received = await receive([event("left", "member"), event("member", "administrator"),
    event("administrator", "restricted", true), event("member", "restricted", false), event("member", "kicked")].map((value, i) =>
      ({ update_id: i + 1, my_chat_member: value })));
  assert.deepEqual(received.map(v => v.kind === "membership" ? v.present : v.kind), [true, "ignored", "ignored", false, false]);
  const first = received[0];
  assert.ok(first.kind === "membership");
  assert.equal(first.actorId, "42");
  assert.equal(first.botId, "123");
  assert.equal(first.chatId, "-1001");
});

void test("native group migration is a service event independent of sender and addressing", async () => {
  const old = { message_id: 7, date: base.date, chat: { id: -22, type: "group" } };
  const successor = { message_id: 1, date: base.date, chat: { id: -1001, type: "supergroup", is_forum: true } };
  const to = { ...old, migrate_to_chat_id: -1001 };
  const from = { ...successor, migrate_from_chat_id: -22, from: bot };
  const received = await receive([to, from, { ...to, migrate_to_chat_id: -22 }, { ...to, migrate_to_chat_id: 1 },
    { ...to, migrate_from_chat_id: -23 }, { ...to, text: "@Review_bot" }, { ...to, forward_origin: {} },
    { ...successor, migrate_to_chat_id: -23 }].map((message, i) => update(i + 1, message)));
  for (const [i, event] of received.entries()) {
    if (i > 1) assert.equal(event.kind, "ignored");
    else {
      assert.equal(event.kind, "migration");
      if (event.kind !== "migration") assert.fail("migration expected");
      assert.equal(event.fromChatId, "-22");
      assert.equal(event.toChatId, "-1001");
      assert.equal(event.triggeredAt, new Date(base.date * 1000).toISOString());
    }
  }
});

void test("verify identity aliases, webhook state and management wire contracts", async () => {
  const calls: unknown[] = [];
  const client = fixture((method, body) => {
    calls.push([method, body]);
    switch (method) {
      case "getMe": return ok({ ...bot, username: "Review_bot", active_usernames: ["REVIEW_BOT", "Alias"],
        can_join_groups: true, can_read_all_group_messages: false, can_manage_bots: true });
      case "getWebhookInfo": return ok({ url: "https://private.example/secret" });
      case "getManagedBotToken": return ok("612:synthetic_managed_token");
      default: return ok(true);
    }
  });
  assert.deepEqual(await client.getMe(), identity);
  assert.deepEqual(await client.getWebhookInfo(), { active: true });
  await client.setMySettings({ can_manage_bots: true });
  await client.setMySettings({ can_communicate_with_bots: true });
  assert.equal(await client.getManagedBotToken("612"), "612:synthetic_managed_token");
  await client.react(target);
  assert.deepEqual(calls.slice(2), [
    ["setMySettings", { can_manage_bots: true }], ["setMySettings", { can_communicate_with_bots: true }],
    ["getManagedBotToken", { user_id: 612 }],
    ["setMessageReaction", { chat_id: -1001, message_id: 50, reaction: [{ type: "emoji", emoji: "👀" }] }],
  ]);
  assert.deepEqual(await receive([{ update_id: 22, managed_bot: { user: human, bot } }]),
    [{ updateId: 22, kind: "managed_bot", creatorId: "42", botId: "123" }]);
});

void test("only native regular entities address aliases, with UTF-16 and qualified suffix guards", async () => {
  const cases = [
    ["🗂 @ALIAS: please", [entity("mention", 3, 6)], true],
    ["🗂 @alias:réviser", [entity("mention", 3, 6)], false],
    ["/ask@Review_bot:next", [entity("bot_command", 0, 15)], false],
    ["/ask@Review_bot do this", [entity("bot_command", 0, 15)], true],
    ["@alias:next @ALIAS", [entity("mention", 0, 6), entity("mention", 12, 6)], true],
    ["@Review_bot", [], false],
    ["@alias_suffix", [entity("mention", 0, 6)], false],
  ] as const;
  const received = await receive(cases.map(([text, entities], index) => update(index + 1, { ...base, text, entities })));
  received.forEach((value, index) => {
    assert.equal(value.kind, "message");
    const source = normalizeTelegramMessage(identity, value.message);
    assert.ok(source);
    assert.equal(source.addressing.kind, cases[index][2] ? "username" : "unaddressed");
    assert.deepEqual(source.target, target);
    assert.equal(source.body, cases[index][0]);
    assert.equal(source.id, "telegram:123:-1001:50");
  });
});

void test("conversation controls require an exact native command for this bot from a human in a group", async () => {
  const command = (text: string) => ({ ...base, text, entities: [entity("bot_command", 0, text.length)] });
  const grant = command("/allow_conversation@Review_bot");
  const peer = { ...bot, id: 456 };
  const updates = await receive([
    grant, command("/revoke_conversation@ALIAS"), command("/allow_conversation@other"),
    command("/allow_conversation"), { ...grant, text: grant.text + " now" }, { ...grant, entities: [] },
    { ...grant, entities: [...grant.entities, entity("blockquote", 0, grant.text.length)] },
    { ...grant, rich_message: { blocks: [{ type: "paragraph", text: grant.text }] } },
    { ...grant, chat: { id: 42, type: "private" }, message_thread_id: undefined, is_topic_message: undefined },
    { ...grant, sender_chat: chat }, { ...grant, forward_origin: {} },
    { message_id: 51, chat: { id: 456, type: "private" }, date: base.date, from: peer, text: "private" },
    { ...grant, from: peer, chat: { ...chat, is_forum: true } },
  ].map((message, index) => update(index + 1, message)));
  const controls = updates.map(v => v.kind === "message" ? telegramLegacyConversationControl(identity, v.message) : undefined);
  assert.deepEqual(controls, [true, false, ...Array(updates.length - 2).fill(undefined)]);
  assert.equal(updates.at(-2)?.kind, "ignored");
  const addressed = updates.at(-1)!;
  assert.equal(addressed.kind, "message");
  const source = normalizeTelegramMessage(identity, addressed.message)!;
  assert.equal(source.senderBot, true);
  assert.equal(source.addressing.kind, "username");
  assert.equal(source.conversationTopic, "13");
});

void test("forum policy and discovery distinguish topics from General reply threads without changing native targets", async () => {
  const forum = { ...base, chat: { ...chat, is_forum: true }, text: "ordinary" };
  const general = { ...forum, is_topic_message: undefined };
  const updates = await receive([
    forum, { ...general, message_thread_id: undefined }, { ...general, reply_to_message: {
      ...general, message_id: 13, text: undefined, forum_topic_edited: { name: "General" },
    } },
    { ...forum, chat },
  ].map((message, index) => update(index + 1, message)));
  const messages = updates.map(v => { assert.equal(v.kind, "message"); return v.message; });
  const sources = messages.map(message => normalizeTelegramMessage(identity, message)!);
  assert.deepEqual(sources.map(s => s.conversationTopic), ["13", "1", "1", undefined]);
  assert.deepEqual(sources.map(s => s.target.topicId), [13, undefined, 13, 13]);
  assert.deepEqual(messages.map(m => m.topic?.id), [13, undefined, undefined, undefined]);
  await assert.rejects(receive([update(1, { ...forum, message_thread_id: undefined })]), TelegramError);
});

void test("private provenance, same-topic replies, and gated messages", async () => {
  const reply = { ...base, message_id: 30, from: bot };
  const privateMessage = { message_id: 51, chat: { id: 42, type: "private" }, date: base.date, from: human, text: " hello  ",
    entities: [{ ...entity("text_link", 1, 5), url: "https://example.com" }] };
  const group = { ...base, text: "reply", reply_to_message: reply };
  const received = await receive([
    privateMessage, group, { ...group, reply_to_message: { ...reply, message_thread_id: 14 } },
    { ...group, from: bot }, { ...group, from: undefined }, { ...group, sender_chat: chat },
    { ...group, text: undefined, caption: "@alias" },
  ].map((message, index) => update(index + 1, message)));
  const sources = received.map(value => value.kind === "message" ? normalizeTelegramMessage(identity, value.message) : undefined);
  assert.deepEqual(sources.map(source => source?.addressing.kind), ["private", "reply", "unaddressed", ...Array(4).fill(undefined)]);
  assert.equal(sources[0]?.body, privateMessage.text);
  assert.deepEqual(sources[0]?.entities, privateMessage.entities);
  assert.equal(received[3].kind, "message"); // Self-authored messages decode but cannot become requests.
  assert.equal(received[6].kind, "unsupported");
});

void test("rich native entities use visible boundaries and preserve complete JSON", async () => {
  const mention = { type: "mention", text: "@Alias", username: "Alias" };
  const rich = { is_rtl: false, blocks: [{ type: "paragraph", text: ["🗂 ", { type: "bold", text: mention }, ": please"] }] };
  const received = await receive([
    rich, { blocks: [{ type: "paragraph", text: [mention, { type: "bold", text: ":次" }] }] },
    { blocks: [{ type: "pre", text: mention }] }, { blocks: [{ type: "photo", caption: mention }] },
    { blocks: [{ type: "paragraph", text: [{ type: "bot_command", text: "/ask@Alias", bot_command: "/ask@Alias" }] }] },
  ].map((rich_message, i) => update(i + 1, { ...base, rich_message })));
  const sources = received.map(value => value.kind === "message" ? normalizeTelegramMessage(identity, value.message) : undefined);
  assert.equal(sources[0]?.body, JSON.stringify(rich));
  assert.equal(sources[0]?.format, "rich");
  assert.equal(sources[0]?.entities, undefined);
  assert.deepEqual(sources.map(source => source?.addressing), [
    { kind: "username", username: "alias" }, { kind: "unaddressed" }, { kind: "unaddressed" }, undefined,
    { kind: "username", username: "alias" },
  ]);
});

void test("acknowledge only the durably processed prefix; process the returned suffix", async t => {
  const first = update(22, { ...base, text: "1" });
  const second = update(23, { ...base, text: "2" });
  const malformed = update(23, { ...base, text: "🗂", entities: [entity("mention", 1, 1)] });
  for (const storageFailure of [true, false]) {
    const offsets: unknown[] = [];
    const handled: number[] = [];
    const errors: string[] = [];
    let fail = storageFailure;
    const poll = pollTelegram(fixture((_, body) => {
      const { offset } = body as { offset?: number };
      offsets.push(offset);
      return ok(offset === undefined ? [first, storageFailure ? second : malformed] : offset === 23 ? [second] : []);
    }), { signal: AbortSignal.timeout(3000), fence() {}, shouldStop: () => handled.includes(23), onError(error) { errors.push(error.kind); },
      handle(value) {
        if (value.updateId === 23 && fail) { fail = false; throw new Error("local storage path"); }
        handled.push(value.updateId);
      },
    });
    await retryOnce(t, poll, 500, () => {
      assert.deepEqual(offsets, [undefined, 23]);
      assert.deepEqual(handled, [22]);
    });
    assert.deepEqual(offsets, [undefined, 23, 24]);
    assert.deepEqual(handled, [22, 23]);
    assert.deepEqual(errors, [storageFailure ? "held" : "invalid_response"]);
  }
});

void test("finite polling acknowledges only through the completed event, without draining its suffix", async () => {
  const offsets: unknown[] = [];
  const handled: number[] = [];
  const first = update(22, { ...base, text: "pairing" });
  const suffix = update(23, { ...base, text: "later" });
  await pollTelegram(fixture((_, body) => {
    const offset = (body as { offset?: number }).offset;
    offsets.push(offset);
    return ok(offset === undefined ? [first, suffix] : [suffix]);
  }), { signal: AbortSignal.timeout(3000), fence() {}, shouldStop: () => handled.includes(22),
    handle(value) { handled.push(value.updateId); } });
  assert.deepEqual(handled, [22]);
  assert.deepEqual(offsets, [undefined, 23]);
});

void test("lost ACK rediscovers with no offset; a fence prevents the next ACK", async t => {
  const offsets: unknown[] = [];
  const handled: number[] = [];
  const message = { ...base, text: "payload" };
  const client = fixture((_, body) => {
    offsets.push((body as { offset?: number }).offset);
    if (offsets.length === 2) throw new Error(token);
    return ok([update(offsets.length === 1 ? 89 : 4, message)]);
  });
  const poll = pollTelegram(client, { signal: AbortSignal.timeout(3000),
    fence() { if (handled.length === 2) throw new Error("old generation"); }, handle(value) { handled.push(value.updateId); },
  });
  await assert.rejects(retryOnce(t, poll, 500, () => assert.deepEqual(offsets, [undefined, 90])), /old generation/);
  assert.deepEqual(offsets, [undefined, 90, undefined]);
  assert.deepEqual(handled, [89, 4]);
});

void test("a clock gap invalidates the processed offset; an unordered batch never reaches handling", async t => {
  const offsets: unknown[] = [];
  const handled: number[] = [];
  const message = { ...base, text: "payload" };
  t.mock.method(Date, "now", () => handled.length ? 200_000 : 100_000);
  await assert.rejects(pollTelegram(fixture((_, body) => {
    offsets.push((body as { offset?: number }).offset);
    return ok(offsets.length === 1 ? [update(8, message)] : [update(8, message), update(7, message)]);
  }), { signal: AbortSignal.timeout(2000), fence() {}, handle(value) { handled.push(value.updateId); },
    onError(error) { throw error; },
  }), { kind: "invalid_response" });
  assert.deepEqual(offsets, [undefined, undefined]);
  assert.deepEqual(handled, [8]);
});

void test("only a just-moved receiver retries an initial polling conflict", async t => {
  for (const moving of [false, true]) {
    const controller = new AbortController();
    const errors: string[] = [];
    let calls = 0;
    const client = fixture(() => ++calls === 1 ? Response.json({ ok: false, error_code: 409 }, { status: 409 }) : ok([]));
    const poll = pollTelegram(client, { signal: controller.signal, fence() {}, handle() {},
      retryInitialConflict: moving, onContact: () => controller.abort(), onError: error => errors.push(error.kind) });
    if (moving) {
      await retryOnce(t, poll, 500, () => assert.equal(calls, 1));
      assert.deepEqual(errors, []);
      assert.equal(calls, 2);
    } else {
      await assert.rejects(poll, { kind: "conflict" });
      assert.deepEqual(errors, ["conflict"]);
      assert.equal(calls, 1);
    }
  }
});

void test("auth, conflict, rate-limit and cancellation never leak the token or raw diagnostics", async () => {
  for (const [status, kind] of [[401, "credential"], [409, "conflict"], [429, "rate_limited"]] as const) {
    const client = fixture(() => Response.json({ ok: false, error_code: status, description: token,
      parameters: { retry_after: 7 } }, { status }));
    await assert.rejects(client.getMe(), error => error instanceof TelegramError && error.kind === kind &&
      !error.message.includes(token) && error.definitive && (status !== 429 || error.retryAfter === 7));
  }
  const controller = new AbortController();
  const broken = new TelegramClient(token, async (_, request) => {
    controller.abort(token);
    throw request?.signal?.reason;
  });
  await assert.rejects(broken.getMe(controller.signal), error => error instanceof TelegramError &&
    error.kind === "cancelled" && !error.definitive && !error.message.includes(token));
});

void test("standalone rich publication uses exact conversation routing without a reply", async () => {
  const markdown = " **hello**\n";
  const forum = { ...chat, is_forum: true };
  for (const [conversation, topicId] of [[{ id: 42, type: "private" }], [chat], [forum, 1], [forum, 13]] as const) {
    const destination = { botId: "123", chatId: String(conversation.id), topicId };
    const named = topicId === 13;
    const reply_markup = named ? markup : undefined;
    const sent = { chat: conversation, date: base.date, from: bot, message_id: 51, reply_markup,
      ...(named ? { message_thread_id: 13, is_topic_message: true } : {}) };
    const client = fixture((method, body) => {
      assert.equal(method, "sendRichMessage");
      assert.deepEqual(body, { chat_id: conversation.id, ...(named ? { message_thread_id: 13, reply_markup } : {}), rich_message: { markdown } });
      return ok({ ...sent, rich_message: { blocks: [] },
        ...(named ? { reply_to_message: { ...base, chat: forum, message_id: 13 } } : {}) });
    });
    assert.deepEqual(await client.publish(destination, markdown, "rich", undefined, false, reply_markup), {
      botId: "123", chatId: destination.chatId, ...(named ? { topicId: 13 } : {}), messageId: 51,
    });
  }
});

void test("standalone publications reject invalid requests and never retry ambiguous results", async () => {
  const destination = { botId: "123", chatId: "-1001", topicId: 13 };
  const forum = { ...chat, is_forum: true };
  const sent = { ...base, chat: forum, from: bot, rich_message: { blocks: [] } };
  let sends = 0;
  const client = fixture(() => { sends++; return Response.json({ ok: false, error_code: 400 }); });
  for (const invalid of [{ ...destination, botId: "456" }, { ...destination, chatId: "42" }, { ...destination, messageId: 0 }]) {
    await assert.rejects(client.publish(invalid, "test", "rich"), { kind: "invalid_request", definitive: true });
  }
  assert.equal(sends, 0);
  await assert.rejects(client.publish(destination, "test", "rich"), { kind: "rejected", definitive: true });
  assert.equal(sends, 1);
  const ambiguous = { kind: "invalid_response", definitive: false };
  for (const result of [undefined, { ...sent, message_id: 0 }, { ...sent, message_id: 13 }, { ...sent, chat }, { ...sent, chat: { ...forum, id: -12 } },
    { ...sent, chat: { ...forum, type: "channel" } }, { ...sent, message_thread_id: 14 }, { ...sent, is_topic_message: false },
    { ...sent, reply_to_message: { ...base, chat: forum, message_id: 12 } }, { ...sent, rich_message: {} },
    { ...sent, from: human }, { ...sent, sender_chat: chat }, { ...sent, ephemeral_message_id: 2 },
    { ...sent, business_connection_id: "b" }, { ...sent, guest_query_id: "g" }, { ...sent, direct_messages_topic: {} }]) {
    let attempts = 0;
    await assert.rejects(fixture(() => { attempts++; return ok(result); }).publish(destination, "test", "rich"), ambiguous);
    assert.equal(attempts, 1);
  }
  const root = { ...sent, message_thread_id: undefined, is_topic_message: undefined };
  for (const result of [sent, { ...root, chat }, { ...root, reply_to_message: base }]) {
    await assert.rejects(fixture(() => ok(result)).publish({ ...destination, topicId: 1 }, "test", "rich"), ambiguous);
  }
  await assert.rejects(fixture(() => ok(root)).publish({ ...destination, topicId: undefined }, "test", "rich"), ambiguous);
  const document = { file_id: "file", file_unique_id: "unique", file_size: 1 };
  await assert.rejects(fixture(() => ok({ ...sent, document })).publish(destination, "a".repeat(32_769), "document"), ambiguous);
});

void test("anchored thread 1 remains native thread evidence, not logical General", async () => {
  const original = { ...base, message_thread_id: 1 };
  const client = fixture((_method, body) => {
    assert.deepEqual(body, { chat_id: -1001, message_thread_id: 1, rich_message: { markdown: "test" },
      reply_parameters: { message_id: 50, allow_sending_without_reply: false } });
    return ok({ ...original, message_id: 51, from: bot, reply_to_message: original, rich_message: { blocks: [] } });
  });
  assert.deepEqual(await client.publish({ ...target, topicId: 1 }, "test", "rich"), { ...target, topicId: 1, messageId: 51 });
});

void test("strict rich reply verifies topic and original message or leaves publication uncertain", async () => {
  const markdown = "  **hello**\n";
  const sent = { ...base, message_id: 51, from: bot, reply_to_message: base, rich_message: { blocks: [] } };
  for (const reply of [sent, { ...sent, message_thread_id: 14 }, { ...sent, message_thread_id: base.message_id },
    { ...sent, is_topic_message: undefined }, { ...sent, reply_to_message: undefined }, { ...sent, from: human }]) {
    let sends = 0;
    const client = fixture((method, body) => {
      sends++;
      assert.equal(method, "sendRichMessage");
      assert.deepEqual(body, { chat_id: -1001, message_thread_id: 13, rich_message: { markdown },
        reply_parameters: { message_id: 50, allow_sending_without_reply: false } });
      return ok(reply);
    });
    if (reply === sent) assert.deepEqual(await client.publish(target, markdown, "rich"), { ...target, messageId: 51 });
    else await assert.rejects(client.publish(target, markdown, "rich"), error => error instanceof TelegramError && !error.definitive);
    assert.equal(sends, 1);
  }
});

void test("only a verified General root can acquire its own generic reply thread", async () => {
  const root = { ...base, chat: { ...chat, is_forum: true }, message_thread_id: undefined, is_topic_message: undefined };
  const anchor = { ...target, topicId: undefined };
  const sent = { ...root, message_id: 51, message_thread_id: 50, from: bot, reply_to_message: root, rich_message: { blocks: [] } };
  for (const response of [sent, { ...sent, is_topic_message: true }, { ...sent, message_thread_id: 49 },
    { ...sent, reply_to_message: { ...root, message_id: 49 } }]) {
    const client = fixture(() => ok(response));
    await assert.rejects(client.publish(anchor, "reply", "rich"), TelegramError);
    if (response !== sent) await assert.rejects(client.publish(anchor, "reply", "rich", undefined, true), TelegramError);
    else assert.deepEqual(await client.publish(anchor, "reply", "rich", undefined, true), { ...target, topicId: 50, messageId: 51 });
  }
});

void test("byte-exact Markdown document routes standalone to a named topic and replies in General", async () => {
  const markdown = "🪿".repeat(32_769);
  assert.equal(selectTelegramPublication(markdown), "document");
  assert.throws(() => selectTelegramPublication("\uD800"), TelegramError);
  const forum = { ...base, chat: { ...chat, is_forum: true } };
  for (const reply of [false, true]) {
    const client = fixture(async (method, body) => {
      assert.equal(method, "sendDocument");
      assert.ok(body instanceof FormData);
      assert.equal(body.get("chat_id"), "-1001");
      assert.equal(body.get("message_thread_id"), reply ? null : "13");
      assert.deepEqual(JSON.parse(String(body.get("reply_parameters"))), reply ? { message_id: 50, allow_sending_without_reply: false } : null);
      assert.deepEqual(JSON.parse(String(body.get("reply_markup"))), reply ? null : markup);
      const file = body.get("document");
      assert.ok(file instanceof File);
      assert.equal(file.name, reply ? "reply.md" : "message.md");
      assert.equal(await file.text(), markdown);
      const original = { ...forum, is_topic_message: undefined };
      return ok({ ...(reply ? { ...original, reply_to_message: original } : { ...forum, reply_markup: markup }),
        message_id: 51, from: bot, document: { ...nativeFile, file_size: Buffer.byteLength(markdown) } });
    });
    const destination = reply ? target : { botId: "123", chatId: "-1001", topicId: 13 };
    assert.deepEqual(await client.publish(destination, markdown, "document", undefined, reply, reply ? undefined : markup),
      { ...target, messageId: 51 });
  }
});

void test("document reply may omit size but still requires document and destination evidence", async () => {
  const markdown = "a".repeat(32_769);
  const document = { file_id: "file", file_unique_id: "unique" };
  const sent = { ...base, message_id: 51, from: bot, reply_to_message: base, document };
  assert.deepEqual(await fixture(() => ok(sent)).publish(target, markdown, "document"), { ...target, messageId: 51 });
  for (const response of [
    { ...sent, document: {} },
    { ...sent, document: { ...document, file_size: markdown.length - 1 } },
    { ...sent, document: { ...document, file_size: String(markdown.length) } },
    { ...sent, message_thread_id: 14 },
    { ...sent, reply_to_message: { ...base, message_id: 49 } },
  ]) {
    await assert.rejects(fixture(() => ok(response)).publish(target, markdown, "document"),
      error => error instanceof TelegramError && error.kind === "invalid_response" && !error.definitive);
  }
});

const nativeFile = { file_id: "file", file_unique_id: "unique" };
const photo = { ...nativeFile, width: 100, height: 100 };
const descriptor = { kind: "document", fileId: "old", fileUniqueId: "unique" } as const;

void test("decode one primary file, retaining caption entities but not granting consent", async () => {
  const command = "/allow_conversation@alias";
  const kinds = ["document", "photo", "animation", "video", "video_note", "audio", "voice", "sticker"];
  const items = await receive(kinds.map((kind, i) => update(i + 1, {
    ...base, message_id: 50 + i, [kind]: kind === "photo" ? [
      { ...photo, width: 300, file_size: inboundLimit + 1 }, { ...photo, width: 10, file_size: 1000 },
      photo, { ...photo, file_size: 10, file_id: "selected" }, { ...photo, file_size: 10 },
    ] : { ...photo, length: 10 },
    ...(kind === "animation" ? { document: nativeFile, has_protected_content: true } : {}),
    ...(kind === "document" ? { caption: command, caption_entities: [entity("bot_command", 0, command.length)] } : {}),
    ...(kind === "photo" ? { media_group_id: "album", caption: "🌕 @alias", caption_entities: [entity("mention", 3, 6)] } : {}),
  })));
  for (const [i, item] of items.entries()) {
    assert.equal(item.kind, "message");
    assert.equal(telegramLegacyConversationControl(identity, item.message), undefined);
    const request = normalizeTelegramMessage(identity, item.message)!;
    assert.equal(request.attachment?.kind, kinds[i]);
    assert.equal(request.attachment?.fileId, i === 1 ? "selected" : "file");
    assert.equal(request.body, i === 0 ? command : i === 1 ? "🌕 @alias" : "");
    assert.equal(request.protectedContent, i === 2 ? true : undefined);
    assert.equal(request.addressing.kind, i < 2 ? "username" : "unaddressed");
  }
});

void test("unsupported or malformed media never becomes a caption-only request", async () => {
  const items = await receive([{ photo: [photo] }, { paid_media: {} }, { live_photo: {} }, { widget: {} }, { text: "parallel" },
    { document: { ...nativeFile, file_size: -1 } }, { document: { ...nativeFile, file_name: "a".repeat(513) } },
    { document: { ...nativeFile, file_id: " " } }, { document: undefined, photo: [{ ...photo, width: 0 }] },
    { forward_origin: {} }, { chat: { ...chat, has_protected_content: true } }]
    .map((fields, i) => update(i + 1, { ...base, document: nativeFile, caption: "hello", ...fields })));
  assert.deepEqual(items.map(item => item.kind), [...Array<string>(9).fill("unsupported"), "ignored", "message"]);
  const last = items.at(-1)!;
  assert.equal(last.kind, "message");
  assert.equal(last.message.protectedContent, true);
});

void test("getFile binds refreshed identity, fixed encoded URL, bounds and actual bytes", async () => {
  const file = { ...nativeFile, file_path: "docs/test file.pdf" };
  const requests: string[] = [];
  const client = new TelegramClient(token, async (input, init) => {
    requests.push(String(input));
    assert.equal(init?.redirect, "error");
    if (init?.method === "POST") {
      assert.equal(init.body, JSON.stringify({ file_id: "old" }));
      return ok(file);
    }
    return new Response(new Uint8Array([0, 255]));
  });
  assert.deepEqual(await client.acquire(descriptor, true), { reason: "protected" });
  assert.deepEqual(await client.acquire({ ...descriptor, declaredSize: inboundLimit + 1 }, false), { reason: "too_large" });
  assert.deepEqual(await client.acquire(descriptor, false), { bytes: Buffer.from([0, 255]) });
  assert.deepEqual(requests, ["https://api.telegram.org/bot" + token + "/getFile",
    "https://api.telegram.org/file/bot" + token + "/docs/test%20file.pdf"]);
  for (const fields of [{ file_unique_id: "wrong" }, { file_id: "" }, { file_size: 3 },
    ...["/doc", "../doc", "a//b", "a/./b", "a\\b", "a?b", "a#b", "%2e%2e/doc", "https://other", "a\nb"].map(file_path => ({ file_path }))]) {
    let calls = 0;
    const bad = fixture(() => { calls++; return ok({ ...file, ...fields }); });
    assert.deepEqual(await bad.acquire({ ...descriptor, declaredSize: 2 }, false), { reason: "transfer_failed" });
    assert.equal(calls, 1);
  }
  assert.deepEqual(await fixture(() => ok(nativeFile)).acquire(descriptor, false), { reason: "unavailable" });
});

void test("Telegram JSON rejects invalid UTF-8 and excess bytes before EOF and releases the stream", async () => {
  for (const chunk of [Uint8Array.of(0xff), new Uint8Array(8 * 1024 * 1024 + 1)]) {
    let cancelled = false;
    const stream = new ReadableStream({ start(c) { c.enqueue(chunk); }, cancel() { cancelled = true; } });
    await assert.rejects(fixture(() => new Response(stream)).getGroupChat("-1001"), { kind: "invalid_response" });
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  }
});

void test("acquisition cancels oversized and interrupted streams and sanitizes failures", async () => {
  const acquire = (result: () => Response, signal?: AbortSignal) => new TelegramClient(token, async (_, init) =>
    init?.method === "POST" ? ok({ ...nativeFile, file_path: "doc" }) : result()).acquire(descriptor, false, signal);
  for (const response of [() => new Response("short", { headers: { "content-length": "8" } }),
    () => new Response("long", { headers: { "content-length": "3" } }),
    () => new Response(null, { status: 302 }), () => Object.defineProperty(new Response("ok"), "redirected", { value: true }),
    () => new Response(new ReadableStream({ start(c) { c.error(new Error(token)); } })), () => { throw new Error(token); }]) {
    assert.deepEqual(await acquire(response), { reason: "transfer_failed" });
  }
  for (const status of [401, 409]) await assert.rejects(acquire(() => new Response(token, { status })),
    { kind: status === 401 ? "credential" : "conflict" });
  assert.deepEqual(await acquire(() => new Response(null, { status: 429, headers: { "retry-after": "3" } })),
    { reason: "transfer_failed", retryAfter: 3 });
  let cancelled = 0;
  for (const [length, reason] of [["bad", "transfer_failed"], [String(inboundLimit + 1), "too_large"]] as const) {
    const stream = new ReadableStream({ cancel() { cancelled++; } });
    assert.deepEqual(await acquire(() => new Response(stream, { headers: { "content-length": length } })), { reason });
    assert.equal(stream.locked, false);
  }
  const oversize = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(inboundLimit)); c.enqueue(new Uint8Array(1)); }, cancel() { cancelled++; } });
  assert.deepEqual(await acquire(() => new Response(oversize)), { reason: "too_large" });
  const controller = new AbortController();
  const pending = new ReadableStream({ cancel() { cancelled++; } });
  await assert.rejects(acquire(() => { setImmediate(() => controller.abort()); return new Response(pending); }, controller.signal), { kind: "cancelled" });
  assert.equal(cancelled, 4);
  assert.equal(pending.locked, false);
});

void test("multipart documents and photos preserve native routing and literal captions", async () => {
  const forum = { ...chat, is_forum: true };
  for (const [presentation, conversation, topicId, anchored] of [
    ["document", { id: 42, type: "private" }], ["photo", forum, 1], ["document", forum, 13, true], ["photo", forum, undefined, true],
  ] as const) {
    const upload = { bytes: Buffer.from([255, 216, 255, 0]), fileName: "snapshot.jpg", presentation };
    const named = topicId === 13;
    const general = !!anchored && !named;
    const destination = { botId: "123", chatId: String(conversation.id), topicId, ...(anchored ? { messageId: 50 } : {}) };
    const reply_markup = anchored ? markup : undefined;
    const caption = anchored ? "**literal** 🌕" : "";
    const client = fixture(async (method, form) => {
      assert.equal(method, presentation === "document" ? "sendDocument" : "sendPhoto");
      assert.ok(form instanceof FormData);
      assert.equal(form.get("chat_id"), destination.chatId);
      assert.equal(form.get("message_thread_id"), named ? "13" : null);
      assert.deepEqual(JSON.parse(String(form.get("reply_parameters"))), anchored ? { message_id: 50, allow_sending_without_reply: false } : null);
      assert.equal(form.get("caption"), caption || null);
      assert.deepEqual(JSON.parse(String(form.get("reply_markup"))), anchored ? markup : null);
      assert.equal(form.has("parse_mode"), false);
      assert.equal(form.get("disable_content_type_detection"), presentation === "document" ? "true" : null);
      const file = form.get(presentation);
      assert.ok(file instanceof File);
      assert.equal(file.name, upload.fileName);
      assert.equal(file.type, presentation === "document" ? "application/octet-stream" : "image/jpeg");
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), upload.bytes);
      const original = { chat: conversation, date: base.date, message_id: 50, ...(named ? { message_thread_id: 13, is_topic_message: true } : {}) };
      return ok({ ...original, from: bot, message_id: 51, reply_markup, caption: caption || undefined,
        ...(anchored ? { reply_to_message: original } : {}), ...(general ? { message_thread_id: 50 } : {}),
        [presentation]: presentation === "photo" ? [{ ...photo, file_size: 200 }] : { ...nativeFile, file_size: 4 } });
    });
    assert.equal((await client.publish(destination, caption, upload, undefined, general, reply_markup)).messageId, 51);
  }
});

void test("invalid uploads never send; mismatched native evidence stays uncertain without fallback", async () => {
  const upload = { bytes: Buffer.from("89504e470d0a1a0a", "hex"), fileName: "a.png", presentation: "document" as const };
  let calls = 0;
  const rejected = fixture(() => { calls++; return Response.json({ ok: false, error_code: 400 }, { status: 400 }); });
  for (const caption of ["🌕".repeat(513), "\ud800"]) await assert.rejects(rejected.publish(target, caption, upload), { kind: "invalid_request" });
  await assert.rejects(rejected.publish(target, "", { ...upload, bytes: Buffer.from("bad"), presentation: "photo" }), { kind: "invalid_request" });
  assert.equal(calls, 0);
  await assert.rejects(rejected.publish(target, "🌕".repeat(512), upload), { kind: "rejected", definitive: true });
  const sent = { ...base, message_id: 51, from: bot, reply_to_message: base, document: nativeFile };
  for (const fields of [{ caption: "wrong" }, { document: { ...nativeFile, file_size: 7 } }, { reply_to_message: undefined },
    { document: { ...nativeFile, file_unique_id: "" } }, { photo: [photo] }, { document: undefined, photo: [] }]) {
    const client = fixture(() => { calls++; return ok({ ...sent, ...fields }); });
    await assert.rejects(client.publish(target, "", { ...upload, presentation: "photo" in fields ? "photo" : "document" }),
      { kind: "invalid_response", definitive: false });
  }
  assert.equal(calls, 7);
});

void test("native context and topic observations do not turn service activity into requests", async () => {
  const named = { ...base, chat: { ...chat, title: "Pi Bots", is_forum: true },
    from: { ...human, first_name: "Jeffrey", last_name: "Boadi", username: "boadij" } };
  const creation = { ...named, message_id: 13, forum_topic_created: { name: "Development", icon_color: 1 } };
  const [created, ordinary, addressed, media, other, service, renamed, closed, reopened] = await receive([
    creation, { ...named, text: "@alias", entities: [entity("mention", 0, 6)], reply_to_message: creation },
    { ...named, photo: [], caption: "@alias", caption_entities: [entity("mention", 0, 6)] },
    { ...named, sticker: {} }, { ...named, photo: [], caption: "@other", caption_entities: [entity("mention", 0, 6)] },
    { ...named, new_chat_members: [human] }, { ...named, forum_topic_edited: { name: "Review" } },
    { ...named, forum_topic_closed: {} }, { ...named, forum_topic_reopened: {} },
  ].map((message, index) => update(index + 1, message)));
  assert.equal(created.kind, "topic");
  assert.deepEqual(created.observation.topic, { id: 13, name: "Development", messageId: 13, state: "open" });
  assert.equal(ordinary.kind, "message");
  assert.equal(ordinary.message.topic?.name, "Development");
  const source = normalizeTelegramMessage(identity, ordinary.message)!;
  assert.equal(source.context?.chat.name, "Pi Bots");
  assert.equal(source.context?.sender?.name, "Jeffrey Boadi");
  assert.equal(source.context?.botUsername, "Review_bot");
  assert.equal(addressed.kind, "unsupported");
  assert.equal(telegramMessageSource(identity, addressed.message)?.addressing.kind, "username");
  assert.equal(media.kind, "unsupported");
  assert.equal(telegramMessageSource(identity, media.message)?.addressing.kind, "unaddressed");
  assert.equal(other.kind, "unsupported");
  assert.equal(telegramMessageSource(identity, other.message)?.addressing.kind, "unaddressed");
  assert.equal(service.kind, "ignored");
  assert.equal(renamed.kind, "topic");
  assert.equal(renamed.observation.topic?.name, "Review");
  assert.deepEqual([closed, reopened].map(event => event.kind === "topic" ? event.observation.topic?.state : undefined), ["closed", "open"]);
});

void test("native redundant forwarding fields require canonical provenance for messages and local parents", async () => {
  const chat = { id: 42, type: "private" };
  const legacy = { message_id: 30, from: human, chat, date: base.date, document: nativeFile, forward_date: 1, forward_from: bot };
  const forwarded = { ...legacy, forward_origin: { type: "user", date: 1, sender_user: bot } };
  const reply = { message_id: 31, from: human, chat, date: base.date, text: "see above" };
  const malformed = { ...legacy, forward_origin: {} };
  const channel = { id: -555, type: "channel", title: "News" };
  const values = await receive([
    forwarded, { ...reply, reply_to_message: forwarded },
    { ...reply, forward_origin: { type: "channel", chat: channel, date: 1, message_id: 12, author_signature: "Writer" },
      forward_date: 1, forward_from_chat: channel, forward_from_message_id: 12, forward_signature: "Writer" },
    { ...reply, forward_origin: { type: "hidden_user", sender_user_name: "Hidden", date: 1 }, forward_date: 1, forward_sender_name: "Hidden" },
    { ...forwarded, forward_from: human, forward_date: 2 }, legacy, malformed, { ...forwarded, forward_unknown: true },
    { ...reply, reply_to_message: legacy }, { ...reply, reply_to_message: malformed },
  ].map((message, index) => update(index + 1, message)));
  const sources = values.map(value => value.kind === "message" ? normalizeTelegramMessage(identity, value.message) : undefined);
  assert.equal(sources[0]?.attachment?.fileUniqueId, "unique");
  assert.equal(sources[0]?.addressing.kind, "private");
  assert.equal(sources[0]?.forwardedFrom?.kind, "user");
  assert.equal(sources[1]?.reference?.author?.id, "42");
  assert.equal(sources[1]?.reference?.attachment, "unavailable");
  assert.equal(sources[2]?.forwardedFrom?.kind, "channel");
  assert.equal(sources[3]?.forwardedFrom?.kind, "hidden_user");
  assert.deepEqual(sources[4], sources[0]);
  assert.deepEqual(values.slice(5, 8).map(v => v.kind), ["ignored", "ignored", "unsupported"]);
  assert.ok(sources.slice(8).every(s => s?.body === reply.text && !s.reference));
});

void test("forwards preserve native origins and payloads, not inherited controls or addressing", async () => {
  const channel = { id: -555, type: "channel", title: "News" };
  const origins = [
    { type: "user", sender_user: bot }, { type: "hidden_user", sender_user_name: "Hidden" },
    { type: "chat", sender_chat: chat, author_signature: "Writer" }, { type: "channel", chat: channel, message_id: 600 },
  ].map(value => ({ ...value, date: 1 }));
  const text = "/allow_conversation@alias";
  const command = { ...base, text, entities: [entity("bot_command", 0, text.length)] };
  const rich = { blocks: [{ type: "paragraph", text: [{ type: "mention", text: "@Alias", username: "Alias" }] }] };
  const forwarded = { ...base, forward_origin: origins[0], caption: "@alias", caption_entities: [entity("mention", 0, 6)], document: nativeFile };
  const values = await receive([
    ...origins.map(forward_origin => ({ ...command, forward_origin })),
    { ...base, rich_message: rich, forward_origin: origins[1] }, forwarded,
    { ...forwarded, reply_to_message: { ...base, message_id: 40, from: bot, text: "bot" } },
    { ...command, reply_to_message: { ...forwarded, message_id: 40 } },
    { ...forwarded, is_automatic_forward: true }, { ...forwarded, forward_origin: { ...origins[3], message_id: 0 } },
    { ...forwarded, poll: {} },
    { ...base, text: "hello", reply_to_message: { ...forwarded, from: bot, message_id: 40, document: {} } },
  ].map((message, index) => update(index + 1, message)));
  const sources = values.map(value => value.kind === "message" ? normalizeTelegramMessage(identity, value.message) : undefined);
  assert.deepEqual(sources.slice(0, 4).map(s => s?.forwardedFrom?.kind), origins.map(o => o.type));
  for (const value of values.slice(0, 4)) {
    assert.ok(value.kind === "message");
    assert.equal(telegramLegacyConversationControl(identity, value.message), undefined);
  }
  assert.ok(sources.slice(0, 6).every(s => s?.addressing.kind === "unaddressed" && s.senderId === "42"));
  assert.deepEqual(sources[0]?.entities, command.entities);
  assert.equal(sources[4]?.body, JSON.stringify(rich));
  assert.equal(sources[5]?.attachment?.fileUniqueId, "unique");
  assert.equal(sources[6]?.addressing.kind, "reply");
  assert.equal(sources[7]?.reference?.author?.id, "42");
  assert.equal(sources[7]?.addressing.kind, "username");
  assert.deepEqual(values.slice(8, 11).map(v => v.kind), ["ignored", "ignored", "unsupported"]);
  assert.equal(sources[11]?.addressing.kind, "unaddressed");
  assert.equal(sources[11]?.reference, undefined);
});

void test("external replies never imply a local parent, bot address or downloadable file", async () => {
  const original = { type: "channel", date: 1, chat: { id: -500, type: "channel" }, message_id: 800 };
  const message = { ...base, text: "current", reply_to_message: { ...base, message_id: 20, from: bot, text: "local" },
    quote: { text: "@alias", position: 0, entities: [entity("mention", 0, 6)] } };
  const values = await receive([
    { origin: original, message_id: 800, document: { ...nativeFile, file_name: "file.txt" } },
    { origin: original, chat: original.chat, poll: {} }, { origin: original },
  ].map((external_reply, i) => update(i + 1, { ...message, external_reply })));
  const refs = values.map(value => {
    assert.ok(value.kind === "message");
    const source = normalizeTelegramMessage(identity, value.message)!;
    assert.equal(source.body, "current");
    assert.equal(source.addressing.kind, "unaddressed");
    assert.equal(source.referenceBody, undefined);
    assert.equal(source.attachment, undefined);
    return source.reference;
  });
  const [file, poll, partial] = refs;
  assert.ok(file?.origin === "external" && poll?.origin === "external");
  assert.deepEqual(file.media, { kind: "document", originalName: "file.txt" });
  assert.equal(file.quote?.text, "@alias");
  assert.equal(file.chat, undefined);
  assert.equal(poll.media, "unsupported");
  assert.equal(poll.chat?.id, "-500");
  assert.equal(partial?.messageId, undefined);
  const invalid = await receive([
    {}, { origin: {} }, { origin: original, message_id: 0 }, { origin: original, chat: { id: 1, type: "private" } },
    { origin: original, chat: original.chat, message_id: 799 },
  ].map((external_reply, i) => update(i + 1, { ...message, text: "@alias", entities: [entity("mention", 0, 6)], external_reply })));
  assert.ok(invalid.every(value => value.kind === "ignored"));

  const [optional, malformedEntity] = await receive([
    { text: "broken", position: -1 }, { text: "broken", position: 0, entities: [entity("", 0, 1)] },
  ].map((quote, i) => update(i + 1, { ...message, text: "@alias", entities: [entity("mention", 0, 6)],
    external_reply: { origin: original, document: {} }, quote })));
  assert.ok(malformedEntity.kind === "message" && malformedEntity.message.reference?.origin === "external");
  assert.equal(malformedEntity.message.reference.quote, undefined);
  assert.ok(optional.kind === "message");
  const request = normalizeTelegramMessage(identity, optional.message);
  assert.equal(request?.body, "@alias");
  assert.equal(request?.addressing.kind, "username");
  assert.ok(request?.reference?.origin === "external");
  assert.equal(request.reference.original.kind, "channel");
  assert.equal(request.reference.quote, undefined);
  assert.equal(request.reference.media, "unsupported");
});

void test("native reply snapshots and quotes do not address or replace the incoming request", async () => {
  const parent = { ...base, message_id: 30, from: bot, text: "First proposal 🚀\r\n" };
  const rich = { blocks: [{ type: "paragraph", text: ["First ", { type: "bold", text: "proposal" }] }] };
  const quote = { text: "proposal", position: 6, is_manual: true, entities: [entity("bold", 0, 8)] };
  const updates = await receive([
    { ...base, text: "Do this", reply_to_message: parent, quote },
    { ...base, text: "Do this", reply_to_message: { ...parent, text: undefined, rich_message: rich },
      quote: { text: "", position: 6, is_manual: true, rich_texts: [{ type: "bold", text: "proposal" }] } },
    { ...base, text: "Do this", reply_to_message: { ...parent, text: undefined, document: {} } },
    { ...base, text: "@alias Do this", entities: [entity("mention", 0, 6)], reply_to_message: { ...parent, message_thread_id: 14 } },
    { ...base, text: "Do this", reply_to_message: { ...parent, from: human, text: "@alias" } },
    { ...base, chat: { id: 42, type: "private" }, message_thread_id: undefined, is_topic_message: undefined,
      text: "Yes", reply_to_message: { ...parent, chat: { id: 42, type: "private" }, message_thread_id: undefined, is_topic_message: undefined } },
    { ...base, text: "protected", reply_to_message: { ...parent, text: undefined, document: nativeFile, has_protected_content: true } },
  ].map((message, index) => update(index + 1, message)));
  const sources = updates.map(v => v.kind === "message" ? normalizeTelegramMessage(identity, v.message) : undefined);
  assert.equal(sources[0]?.body, "Do this");
  assert.equal(sources[0]?.referenceBody, parent.text);
  assert.equal(sources[0]?.reference?.messageId, 30);
  assert.equal(sources[0]?.reference?.author?.id, "123");
  assert.equal(sources[0]?.reference?.quote?.text, quote.text);
  assert.equal(sources[0]?.reference?.quote?.isManual, true);
  assert.equal(sources[1]?.referenceBody, JSON.stringify(rich));
  assert.deepEqual(sources[1]?.reference?.quote?.richTexts, [{ type: "bold", text: "proposal" }]);
  assert.equal(sources[2]?.reference?.messageId, 30);
  assert.equal(sources[2]?.referenceBody, undefined);
  assert.equal(sources[2]?.reference?.attachment, "unavailable");
  assert.equal(sources[3]?.reference, undefined);
  assert.equal(sources[4]?.addressing.kind, "unaddressed");
  assert.equal(sources[5]?.referenceBody, parent.text);
  assert.equal(sources[5]?.addressing.kind, "private");
  assert.equal(sources[6]?.addressing.kind, "reply");
  assert.equal(sources[6]?.reference?.attachment, "unavailable");
  assert.equal(sources[6]?.reference?.author, undefined);
});

void test("native reaction updates retain standard and custom emoji changes without a whitelist", async () => {
  const yes = { type: "emoji", emoji: "🦄" };
  const custom = { type: "custom_emoji", custom_emoji_id: "9876543210123456789" };
  const reaction = { chat, message_id: 50, date: base.date, user: human, old_reaction: [],
    new_reaction: [yes, custom, { type: "paid" }] };
  const values = [
    reaction, { ...reaction, old_reaction: [yes], new_reaction: [custom] },
    { ...reaction, old_reaction: [yes], new_reaction: [] },
    { ...reaction, user: bot }, { ...reaction, actor_chat: chat }, { ...reaction, user: undefined },
    { ...reaction, new_reaction: [{ type: "paid" }] },
  ];
  const received = await receive(values.map((value, i) => ({ update_id: i + 1, message_reaction: value })));
  assert.equal(received[0].kind, "reaction");
  assert.deepEqual(received[0].next, [yes, custom]);
  assert.deepEqual(received[0].old, []);
  assert.equal(received[0].senderId, "42");
  assert.equal(received[0].messageId, 50);
  assert.equal(received[1].kind, "reaction");
  assert.deepEqual(received[1].old, [yes]);
  assert.deepEqual(received[1].next, [custom]);
  assert.ok(received.slice(2).every(v => v.kind === "ignored"));
});
