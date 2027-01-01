import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Inbox } from "../extensions/core/inbox.ts";
import { digest, hasTelegram, isTelegramRecord, type TelegramState } from "../extensions/core/model.ts";
import { matchesTelegramDelivery, matchesTelegramReception, projectTelegramConfig, resolveTelegramCallback, resolveTelegramDestination,
  telegramKeyboardMarkup, validTelegramReply, validateTelegramBinding } from "../extensions/telegram/model.ts";
import { decodeTelegramUpdate, normalizeTelegramMessage, TelegramClient, telegramTopicColors } from "../extensions/telegram/telegram.ts";

const bot = { id: 710, first_name: "Bot", is_bot: true };
const human = { id: 42, first_name: "Operator", is_bot: false };
const chat = { id: 42, type: "private" };
const target = { botId: "710", chatId: "42", topicId: 101 };
const result = { ...target, messageId: 28 };
const message = { chat, from: bot, message_id: 28, date: 1800000000, message_thread_id: 101, is_topic_message: true };
const rich = { ...message, rich_message: { blocks: [] } };
const assignmentId = "c368a8ba-0c71-42cc-97f6-282f104805ed";
const since = new Date(1799999999000).toISOString();
const publication = { id: "send", provider: "telegram" as const, target, status: "published" as const, result, bodyStored: true as const,
  startedAt: since, publishedAt: since, bodyDigest: digest("choose"), keyboard: { assignmentId, rows: [["Yes", "No"]] } };
const markup = telegramKeyboardMarkup(publication)!;
const state: TelegramState = { version: 6, sessionId: "session", messages: {}, reactionTargets: {}, replies: { send: publication },
  telegram: { active: true, activatedAt: since, config: { botId: "710", assignmentId, privateTopicId: 101,
    writesEnabled: true, operatorId: "42", senders: { "42": since }, chats: { "42": since } } } };

function fixture(response: unknown, calls: unknown[] = []) {
  return new TelegramClient("710:synthetic", async (input, init) => {
    calls.push([String(input).split("/").at(-1), typeof init?.body === "string" ? JSON.parse(init.body) as unknown : init?.body]);
    return Response.json({ ok: true, result: response });
  });
}
const ambiguous = { kind: "invalid_response", definitive: false };

test("delete only the exact private topic, accepting only literal true", async () => {
  const calls: unknown[] = [];
  for (const chatId of ["-42", "0", "042", "4503599627370496"]) await assert.rejects(fixture(true, calls).deleteForumTopic(chatId, 101));
  for (const topic of [0, 1, 1.5, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(fixture(true, calls).deleteForumTopic("42", topic));
  await fixture(true, calls).deleteForumTopic("42", 101);
  assert.deepEqual(calls, [["deleteForumTopic", { chat_id: 42, message_thread_id: 101 }]]);
  await assert.rejects(fixture("true").deleteForumTopic("42", 101), ambiguous);
});

test("private topic edits distinguish operator, bot echo and incomplete actor evidence", () => {
  for (const from of [human, bot, { id: human.id, first_name: human.first_name }, undefined]) {
    const update = decodeTelegramUpdate({ update_id: 29, message: { ...message, from, forum_topic_edited: { name: "New" } } });
    assert.equal(update.kind, "topic");
    assert.equal(update.observation.topic?.name, "New");
    assert.equal(update.observation.senderBot, from && "is_bot" in from ? from.is_bot : undefined);
    assert.equal(update.observation.senderId, from && "is_bot" in from ? String(from.id) : undefined);
  }
});

test("private topic setup changes only requested settings, validates flags, creation and scoped edit/activity", async () => {
  const me = { ...bot, username: "test_bot", can_join_groups: true, can_read_all_group_messages: false,
    has_topics_enabled: true, allows_users_to_create_topics: false, has_topic_sidebar: true };
  const identity = await fixture(me).getMe();
  assert.equal(identity.hasTopicSidebar, true);
  assert.equal((await fixture({ ...me, has_topics_enabled: false }).getMe()).hasTopicsEnabled, false);
  assert.equal((await fixture({ ...me, has_topics_enabled: undefined }).getMe()).hasTopicsEnabled, undefined);
  await assert.rejects(fixture(false).setThreadedMode(false), ambiguous);
  assert.equal(identity.allowsUsersToCreateTopics, false);
  await assert.rejects(fixture({ ...me, has_topic_sidebar: 1 }).getMe(), ambiguous);
  const calls: unknown[] = [];
  const client = fixture(true, calls);
  await client.setThreadedMode(false);
  await client.setThreadedMode(true);
  await client.setPrivateTopicSettings(false);
  await client.setPrivateTopicSettings(true);
  const color = telegramTopicColors[0];
  const topic = { name: "Work", icon_color: color, message_thread_id: 101 };
  assert.equal(await fixture(topic, calls).createForumTopic("42", "Work", color), 101);
  await client.editForumTopic("42", 101, "Next");
  await client.typing(target, AbortSignal.timeout(1000));
  for (const id of [0, 1, NaN]) {
    await assert.rejects(client.typing({ ...target, topicId: id }, AbortSignal.timeout(1000)), { kind: "invalid_request" });
    await assert.rejects(client.editForumTopic("42", id, "Next"), { kind: "invalid_request" });
  }
  const settings = { has_topics_enabled: true, has_topic_sidebar: true, callback_query_mode: "default" };
  assert.deepEqual(calls, [["setMySettings", { has_topics_enabled: false }], ["setMySettings", { has_topics_enabled: true }],
    ["setMySettings", settings], ["setMySettings", { ...settings, allows_users_to_create_topics: false }],
    ["createForumTopic", { chat_id: 42, name: "Work", icon_color: color }],
    ["editForumTopic", { chat_id: 42, message_thread_id: 101, name: "Next" }],
    ["sendChatAction", { chat_id: 42, message_thread_id: 101, action: "typing" }]]);
  for (const mismatch of [{ message_thread_id: 1 }, { name: "Other" }, { icon_color: 1 }]) {
    await assert.rejects(fixture({ ...topic, ...mismatch }).createForumTopic("42", "Work", color), ambiguous);
  }
});

test("only exact private thread routing failures signal an unavailable topic", async () => {
  const missing = "Bad Request: message thread not found";
  const invalid = "Bad Request: TOPIC_ID_INVALID";
  const failure = (description: string, code = 400, status = code) => new TelegramClient("710:synthetic", async () =>
    Response.json({ ok: false, error_code: code, description }, { status }));
  const send = (client: TelegramClient) => client.publish(target, "Hi", "rich", undefined, false, undefined, 101);
  const unavailable = { kind: "topic_unavailable", definitive: true, message: "Telegram private topic unavailable" };
  const rejected = { kind: "rejected", definitive: true, message: "Telegram rejected the request" };
  const client = failure(missing);
  await assert.rejects(send(client), unavailable);
  const upload = { bytes: Buffer.from("ok"), fileName: "test.txt", presentation: "document" as const };
  await assert.rejects(client.publish(target, "", upload, undefined, false, undefined, 101), unavailable);
  await assert.rejects(failure(invalid).editForumTopic("42", 101, "Next"), unavailable);
  for (const [body, mode] of [["Hi", "rich"], ["", upload]] as const) {
    await assert.rejects(client.publish(result, body, mode, undefined, false, undefined, 101), rejected);
    await assert.rejects(client.publish({ ...target, chatId: "-42" }, body, mode), rejected);
    await assert.rejects(client.publish({ botId: "710", chatId: "42" }, body, mode), rejected);
  }
  await assert.rejects(client.typing(target, AbortSignal.timeout(1000)), rejected);
  await assert.rejects(failure(invalid).createForumTopic("42", "Next", telegramTopicColors[0]), rejected);
  await assert.rejects(failure("Bad Request: chat not found").createForumTopic("42", "Next", telegramTopicColors[0]),
    { kind: "private_chat", definitive: true });
  for (const description of ["Bad Request", "Bad Request: message to be replied not found", "Bad Request: TOPIC_CLOSED",
    "Bad Request: not enough rights", missing + " private detail", invalid]) {
    await assert.rejects(send(failure(description)), rejected);
  }
  await assert.rejects(send(failure(missing, 403)), rejected);
  await assert.rejects(send(failure(missing, 429)), { kind: "rate_limited" });
  await assert.rejects(send(failure(missing, 400, 502)), { kind: "unavailable", definitive: false });
  await assert.rejects(send(new TelegramClient("710:synthetic", async () => { throw new Error(missing); })),
    { kind: "unavailable", definitive: false });
});

test("private sends use an explicit thread and exact anchor without supergroup root assumptions or fallback", async () => {
  const calls: unknown[] = [];
  const anchor = { ...message, from: human, message_id: 26 };
  const destination = { ...target, messageId: 26 };
  for (const route of [{ ...target, topicId: undefined }, { ...target, topicId: 102 }, { ...destination, topicId: 1 }]) {
    await assert.rejects(fixture(rich, calls).publish(route, "Hi", "rich", undefined, false, undefined, 101),
      { kind: "invalid_request", definitive: true });
  }
  assert.deepEqual(await fixture(rich, calls).publish(target, "Hi", "rich", undefined, false, undefined, 101), result);
  assert.deepEqual(await fixture({ ...rich, reply_to_message: anchor }, calls).publish(destination, "Hi", "rich", undefined, false, undefined, 101), result);
  const body = { chat_id: 42, message_thread_id: 101, rich_message: { markdown: "Hi" } };
  assert.deepEqual(calls, [["sendRichMessage", body], ["sendRichMessage", { ...body,
    reply_parameters: { message_id: 26, allow_sending_without_reply: false } }]]);
  for (const mismatch of [{ message_thread_id: 102 }, { message_thread_id: undefined, is_topic_message: undefined },
    { from: undefined }, { from: human }, { is_topic_message: false }, { chat: { ...chat, id: 43 } }]) {
    const attempts: unknown[] = [];
    await assert.rejects(fixture({ ...rich, ...mismatch }, attempts).publish(target, "Hi", "rich", undefined, false, undefined, 101), ambiguous);
    assert.equal(attempts.length, 1);
    await assert.rejects(fixture({ ...rich, reply_to_message: anchor, ...mismatch }).publish(destination, "Hi", "rich", undefined, false, undefined, 101), ambiguous);
  }
  for (const mismatch of [{ message_id: 25 }, { is_topic_message: false }, { message_thread_id: 102 }]) {
    await assert.rejects(fixture({ ...rich, reply_to_message: { ...anchor, ...mismatch } }).publish(destination, "Hi", "rich", undefined, false, undefined, 101), ambiguous);
  }
});

test("multipart uploads and keyboard edits verify native private scope", async () => {
  const upload = { bytes: Buffer.from("ok"), fileName: "test.txt", presentation: "document" as const };
  const sent = { ...message, document: { file_id: "native", file_unique_id: "unique", file_size: 2 }, reply_markup: markup };
  const calls: unknown[][] = [];
  assert.deepEqual(await fixture(sent, calls).publish(target, "", upload, undefined, false, markup, 101), result);
  const [method, form] = calls[0];
  assert.equal(method, "sendDocument");
  assert.ok(form instanceof FormData);
  assert.equal(form.get("message_thread_id"), "101");
  assert.equal(form.get("reply_markup"), JSON.stringify(markup));
  assert.equal(form.has("reply_parameters"), false);
  await fixture(sent).editKeyboard(result, markup);
  for (const mismatch of [{ message_thread_id: 102 }, { is_topic_message: undefined }, { reply_markup: undefined }]) {
    const client = fixture({ ...sent, ...mismatch });
    await assert.rejects(client.publish(target, "", upload, undefined, false, markup, 101), ambiguous);
    await assert.rejects(client.editKeyboard(result, markup), ambiguous);
  }
});

test("private assignments require native thread evidence and the exact standalone or known reply route", async () => {
  validateTelegramBinding(state.telegram);
  for (const patch of [{ assignmentFenced: true }, { privateTopicId: 1 }, { chats: { "42": since, "-100": since } }, { operatorId: "43" }]) {
    assert.throws(() => validateTelegramBinding({ ...state.telegram, config: { ...state.telegram.config, ...patch } }));
  }
  const identity = await fixture({ ...bot, username: "test_bot", can_join_groups: true, can_read_all_group_messages: false,
    has_topics_enabled: true }).getMe();
  for (const [thread, flag, eligible] of [[101, true, true], [101, false, false], [1, true, false], [102, true, false]] as const) {
    const update = decodeTelegramUpdate({ update_id: 30, message: { ...message, from: human, text: "hello",
      message_thread_id: thread, is_topic_message: flag } });
    assert.equal(update.kind, "message");
    const request = normalizeTelegramMessage(identity, update.message)!;
    assert.equal(matchesTelegramReception(request, state.telegram, []), eligible);
  }
  const resolve = (suffix: string) => resolveTelegramDestination(state, "telegram:710:42:" + suffix);
  assert.deepEqual(resolve("101"), target);
  assert.deepEqual(resolve("101:28"), result);
  const { keyboard: _keyboard, ...plain } = publication;
  const exact = "telegram:710:42:101:28";
  assert.equal(resolveTelegramDestination({ ...state, replies: { send: plain } }, exact), undefined);
  assert.deepEqual(resolveTelegramDestination({ ...state, replies: { send: { ...plain, assignmentId } } }, exact), result);
  const reopened = { ...state, telegram: { ...state.telegram, active: true as const, activatedAt: new Date(1800000000000).toISOString() } };
  assert.equal(resolveTelegramDestination(reopened, "telegram:710:42:101:28"), undefined);
  for (const suffix of ["0", "1", "102", "101:27", "102:28", "0:28"]) assert.equal(resolve(suffix), undefined);
  assert.equal(validTelegramReply(publication, "send"), true);
  assert.equal(validTelegramReply({ ...publication, result: { ...result, topicId: 102 } }, "send"), false);
});

test("pending private messages retain their admitting assignment across pause but not reconnect", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-assignment-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new Inbox(dir, state.sessionId, undefined);
  const a = { ...structuredClone(state), replies: {} };
  await inbox.saveState(a);
  const identity = await fixture({ ...bot, username: "test_bot", can_join_groups: true, can_read_all_group_messages: false,
    has_topics_enabled: true }).getMe();
  const request = (id: number) => {
    const update = decodeTelegramUpdate({ update_id: id, message: { ...message, message_id: id, from: human, text: "hello" } });
    assert.equal(update.kind, "message");
    return normalizeTelegramMessage(identity, update.message)!;
  };
  const old = request(27);
  const anchor = "telegram:710:42:101:27";
  await assert.rejects(inbox.acceptTelegram(a, { ...old, sharedAssignmentId: assignmentId }, []), /assignment evidence/);
  assert.equal(await inbox.acceptTelegram(a, old, []), "accepted");
  await inbox.saveState({ ...a, telegram: { ...a.telegram, active: false } });
  a.telegram.config.writesEnabled = false;
  await inbox.saveState(a);
  const pending = a.messages[old.id];
  assert.ok(isTelegramRecord(pending));
  assert.equal(matchesTelegramDelivery(pending, a.telegram, []), true);
  assert.equal(matchesTelegramDelivery({ ...pending, source: { ...pending.source, sharedAssignmentId: undefined } }, a.telegram, []), false);
  await inbox.saveState({ ...a, telegram: undefined });
  // Telegram's native date is beyond both host cutoffs.
  const cutoff = new Date(message.date * 1000 - 500).toISOString();
  await inbox.saveState({ ...a, telegram: { ...a.telegram, activatedAt: cutoff, config: { ...a.telegram.config,
    writesEnabled: true, assignmentId: "e502baf1-46cf-463e-a988-66b954807692", chats: { "42": cutoff }, senders: { "42": cutoff } } } });
  const b = await inbox.loadState();
  assert.ok(hasTelegram(b));
  assert.equal(await inbox.acceptTelegram(b, old, []), "duplicate");
  const prior = b.messages[old.id];
  assert.ok(isTelegramRecord(prior));
  assert.equal(prior.status, "pending");
  assert.equal(await inbox.readArtifact(prior), "hello");
  assert.equal(prior.source.sharedAssignmentId, assignmentId);
  assert.equal(matchesTelegramDelivery(prior, b.telegram, []), false);
  assert.equal(resolveTelegramDestination(b, anchor), undefined);
  const fresh = request(29);
  assert.equal(await inbox.acceptTelegram(b, fresh, []), "accepted");
  const current = b.messages[fresh.id];
  assert.ok(isTelegramRecord(current));
  assert.equal(matchesTelegramDelivery(current, b.telegram, []), true);
  assert.deepEqual(resolveTelegramDestination(b, "telegram:710:42:101:29"), fresh.target);
});

test("converted dedicated admission and plain publications cannot reuse earlier assignments", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-telegram-converted-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new Inbox(dir, state.sessionId, join(dir, "session.jsonl"));
  const local = structuredClone(state);
  local.replies = {};
  const config = local.telegram.config;
  delete config.privateTopicId;
  await inbox.saveState(local);
  const identity = await fixture({ ...bot, username: "test_bot", can_join_groups: true, can_read_all_group_messages: false,
    has_topics_enabled: false }).getMe();
  const request = (id: number) => {
    const update = decodeTelegramUpdate({ update_id: id, message: { chat, from: human, date: message.date, message_id: id, text: "hello" } });
    assert.equal(update.kind, "message");
    return normalizeTelegramMessage(identity, update.message)!;
  };
  const route = { botId: "710", chatId: "42" };
  const anchor = (id: number) => "telegram:710:42:0:" + id;
  const intent = { id: "legacy", provider: "telegram" as const, target: route, status: "publishing" as const,
    startedAt: since, bodyDigest: digest("plain") };
  const legacy = request(27);
  assert.equal(await inbox.acceptTelegram(local, legacy, []), "accepted");
  local.replies.legacy = intent;
  await inbox.saveState(local);
  local.replies.legacy = { ...intent, status: "published", publishedAt: since, result: { ...route, messageId: 28 } };
  await inbox.saveState(local);
  const nextId = "e502baf1-46cf-463e-a988-66b954807692";
  local.telegram.config.assignmentId = nextId;
  assert.ok(resolveTelegramDestination(local, anchor(27)));
  assert.ok(resolveTelegramDestination(local, anchor(28)));
  await inbox.saveState({ ...local, telegram: state.telegram });
  const { assignmentId: _assignment, ...policy } = local.telegram.config;
  local.telegram.config = projectTelegramConfig({ revision: nextId, policy: { ...policy, assignmentFenced: true } }, nextId);
  await inbox.saveState(local);
  const old = local.messages[legacy.id];
  assert.ok(isTelegramRecord(old));
  assert.equal(matchesTelegramDelivery(old, local.telegram, []), false);
  assert.equal(resolveTelegramDestination(local, anchor(27)), undefined);
  assert.equal(resolveTelegramDestination(local, anchor(28)), undefined);
  assert.equal(matchesTelegramReception({ ...legacy, target: result }, local.telegram, []), false);
  const fresh = request(29);
  await assert.rejects(inbox.acceptTelegram(local, { ...fresh, dedicatedAssignmentId: nextId }, []), /assignment evidence/);
  assert.equal(await inbox.acceptTelegram(local, fresh, []), "accepted");
  const pending = { ...intent, id: "current", assignmentId: nextId };
  local.replies.current = { ...pending, assignmentId };
  await assert.rejects(inbox.saveState(local), /Invalid new Telegram reply intent/);
  local.replies.current = pending;
  await inbox.saveState(local);
  const published = { ...pending, status: "published" as const, publishedAt: since, result: { ...route, messageId: 30 } };
  local.replies.current = { ...published, assignmentId };
  await assert.rejects(inbox.saveState(local), /replace reply intent/);
  local.replies.current = published;
  await inbox.saveState(local);
  const loaded = await inbox.loadState();
  assert.ok(hasTelegram(loaded));
  const record = loaded.messages[fresh.id];
  assert.ok(isTelegramRecord(record));
  assert.equal(record.source.dedicatedAssignmentId, nextId);
  assert.equal(matchesTelegramDelivery(record, loaded.telegram, []), true);
  assert.ok(resolveTelegramDestination(loaded, anchor(29)));
  assert.ok(resolveTelegramDestination(loaded, anchor(30)));
  const later = { ...loaded.telegram, activatedAt: new Date(message.date * 1000 + 1).toISOString() };
  assert.equal(matchesTelegramDelivery(record, later, []), false);
  assert.equal(resolveTelegramDestination({ ...loaded, telegram: later }, anchor(30)), undefined);
  loaded.telegram.config.assignmentId = "9506aa14-2010-4731-8970-43fc962f4319";
  await inbox.saveState(loaded);
  assert.equal(await inbox.acceptTelegram(loaded, fresh, []), "duplicate");
  assert.equal(matchesTelegramDelivery(record, loaded.telegram, []), false);
  assert.equal(resolveTelegramDestination(loaded, anchor(29)), undefined);
  assert.equal(resolveTelegramDestination(loaded, anchor(30)), undefined);
});

test("only an accessible matching standalone-origin keyboard resolves after staged callback replay", () => {
  const raw = { update_id: 29, callback_query: { id: "opaque", from: human, chat_instance: "chat",
    data: markup.inline_keyboard[0][0].callback_data, message: { ...rich, reply_markup: markup } } };
  const update = decodeTelegramUpdate(raw, since);
  assert.equal(update.kind, "callback");
  assert.ok(update.candidate);
  const input = { ...update.candidate, queryId: update.queryId, updateId: update.updateId, observedAt: update.observedAt };
  const selected = resolveTelegramCallback(state, input);
  assert.ok(selected && selected !== "pending");
  assert.equal(selected.body, "Yes");
  assert.equal(selected.source.triggeredAt, since);
  assert.equal(resolveTelegramCallback(state, { ...input, isTopicMessage: false }), undefined);
  assert.equal(resolveTelegramCallback(state, { ...input, target: { ...result, topicId: 102 } }), undefined);
  const inaccessible = decodeTelegramUpdate({ ...raw, callback_query: { ...raw.callback_query, message: { ...message, date: 0 } } });
  assert.equal(inaccessible.kind, "callback");
  assert.equal(inaccessible.candidate, undefined);
  update.candidate.markup.inline_keyboard[0][0].text = "Changed";
  assert.equal(raw.callback_query.message.reply_markup.inline_keyboard[0][0].text, "Yes");
});
