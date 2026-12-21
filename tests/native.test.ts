import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, ModelRuntime, SessionManager, SettingsManager, type AgentSessionRuntime, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Inbox, envelope } from "../extensions/core/inbox.ts";
import { digest, hasGitHub, isTelegramRecord, isGitHubRecord, type GitHubState, type ProviderState, type TelegramState } from "../extensions/core/model.ts";
import type { Github } from "../extensions/github/github.ts";
import { contextPreview, isGitHubContext, type IncomingMessage } from "../extensions/github/model.ts";
import { telegramEventId } from "../extensions/telegram/model.ts";
import { registerBot } from "../extensions/index.ts";
import { TelegramAccounts } from "../extensions/telegram/accounts.ts";

async function nativeRuntime(dir: string, agentDir: string, sessionManager: SessionManager,
  faux: ReturnType<typeof fauxProvider>, configure: (pi: ExtensionAPI) => void) {
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  return createAgentSessionRuntime(async options => {
    const services = await createAgentSessionServices({
      cwd: options.cwd, agentDir: options.agentDir, modelRuntime,
      settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
        extensionFactories: [configure] },
    });
    assert.deepEqual(services.diagnostics, []);
    return { ...(await createAgentSessionFromServices({ services, sessionManager: options.sessionManager,
      sessionStartEvent: options.sessionStartEvent, model: faux.getModel(), tools: ["bot_send"] })), services, diagnostics: services.diagnostics };
  }, { cwd: dir, agentDir, sessionManager });
}

async function until<T>(check: () => T | Promise<T>, description: string): Promise<NonNullable<T>> {
  const deadline = performance.now() + 10_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error("Timed out: " + description);
}

test("native Pi fans in passive peers, runs button selections and deduplicates after reopening", { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-native-"));
  const agentDir = join(dir, "agent");
  const sessions = join(dir, "sessions");
  await mkdir(agentDir);
  const manager = SessionManager.create(dir, sessions);
  const sessionId = manager.getSessionId();
  const sessionFile = manager.getSessionFile()!;
  assert.ok(sessionFile);
  assert.equal(existsSync(sessionFile), false);
  const inbox = new Inbox(agentDir, sessionId, sessionFile);
  const botId = "710";
  const chatId = "42";
  const groupId = "-73";
  const token = "710:synthetic_native_fixture";
  const assignmentId = randomUUID();
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const message = (id: number, text: string, chat = { id: 42, type: "private" }) => ({
    update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text,
      chat, from: { id: 42, is_bot: false, first_name: "Fixture" } },
  });
  const a = message(2, "Request A\r\nUnicode: café 雪\n  ");
  const b = message(1, "The build is ready.\n", { id: Number(groupId), type: "group" });
  b.message.from = { id: 711, is_bot: true, first_name: "Peer" };
  const c = message(3, "Peer C", { id: Number(groupId), type: "group" });
  c.message.from = b.message.from;
  const d = message(4, "Peer D", { id: Number(groupId), type: "group" });
  d.message.from = b.message.from;
  const bytes = Buffer.from([0, 0xff, 0x80, 42]);
  const file = { file_id: "temporary", file_unique_id: "fixture", file_size: bytes.length };
  const { text: caption, ...sender } = message(5, "Request E").message;
  const e = { update_id: 5, message: { ...sender, caption, document: { ...file, file_name: "fixture.bin" } } };
  const question = "Which **solution** should I implement?";
  const choice = "Refactor";
  const origin = { message_id: 183, date: a.message.date, chat: a.message.chat,
    from: { id: 710, is_bot: true, first_name: "Fixture", username: "Native_bot" },
    rich_message: { blocks: [{ type: "paragraph", text: "Which solution should I implement?" }] } };
  const publications: (typeof origin & { reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } })[] = [];
  const answers: unknown[] = [];
  const edits: typeof publications = [];
  const pending: unknown[] = [b];
  const updates = new EventEmitter();
  function enqueue(...batch: unknown[]) {
    pending.push(...batch);
    updates.emit("ready");
  }
  const blocked: unknown[] = [];
  const uploads: string[] = [];
  const acknowledgements: number[] = [];
  const reactions: number[] = [];
  const errors: string[] = [];
  const actions: unknown[] = [];
  let typingSignal: AbortSignal | undefined;
  const lifecycle: unknown[] = [];
  const submitted = new Set<string>();
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const telegramFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.telegram.org");
    if (url.pathname === "/file/bot" + token + "/documents/fixture.bin") return new Response(bytes);
    const credential = url.pathname.split("/")[1];
    const method = url.pathname.split("/")[2];
    if (credential === "bot711:synthetic_peer_fixture") {
      assert.equal(method, "getMe");
      return ok({ id: 711, is_bot: true, first_name: "Peer", username: "Peer_bot", can_join_groups: true, can_read_all_group_messages: true });
    }
    assert.equal(credential, "bot" + token);
    if (method === "getMe") return ok({ id: 710, is_bot: true, first_name: "Fixture", username: "Native_bot",
      can_join_groups: true, can_read_all_group_messages: true });
    if (method === "getWebhookInfo") return ok({ url: "" });
    if (method === "getMyDescription") return ok({ description: "Native acceptance bot" });
    if (method === "getMyShortDescription") return ok({ short_description: "Fixture agent" });
    if (method === "getUserProfilePhotos") return ok({ total_count: 1, photos: [[{}]] });
    if (method === "getChat") return ok({ id: Number(groupId), type: "group", title: "Native group", description: "Fixture group" });
    if (method === "getChatMemberCount") return ok(3);
    if (method === "getChatMember") return ok({ status: "member", user: { id: 710, is_bot: true, first_name: "Fixture" } });
    if (method === "getChatAdministrators") return ok([]);
    if (method === "sendDocument" || method === "sendPhoto") {
      uploads.push(method);
      return assert.fail("Blocked publication reached Telegram");
    }
    const body = JSON.parse(String(init?.body));
    if (method === "sendRichMessage") {
      assert.equal(body.chat_id, 42);
      assert.deepEqual(body.rich_message, { markdown: question });
      const sent = { ...origin, reply_markup: body.reply_markup };
      publications.push(sent);
      return ok(sent);
    }
    if (method === "editMessageReplyMarkup") {
      assert.equal(body.chat_id, 42);
      assert.equal(body.message_id, origin.message_id);
      const edited = { ...origin, edit_date: origin.date + 1, reply_markup: body.reply_markup };
      edits.push(edited);
      return ok(edited);
    }
    if (method === "answerCallbackQuery") {
      answers.push(body);
      return ok(true);
    }
    if (method === "sendChatAction") {
      actions.push(body);
      const signal = init?.signal;
      assert.ok(signal);
      typingSignal = signal;
      signal.throwIfAborted();
      await once(signal, "abort");
      throw signal.reason;
    }
    if (method === "getFile") {
      assert.deepEqual(body, { file_id: file.file_id });
      return ok({ ...file, file_path: "documents/fixture.bin" });
    }
    if (method === "setMySettings") {
      assert.deepEqual(body, { can_communicate_with_bots: true });
      return ok(true);
    }
    if (method === "setMessageReaction") {
      reactions.push(body.message_id);
      assert.equal(String(body.chat_id), [b, c, d].some(event => event.message.message_id === body.message_id) ? groupId : chatId);
      return ok(true);
    }
    if (method === "getUpdates") {
      if (body.offset !== undefined) {
        acknowledgements.push(body.offset);
        return ok([]);
      }
      if (!pending.length) await once(updates, "ready", { signal: init?.signal ?? undefined });
      return ok(pending.splice(0));
    }
    errors.push("Unexpected Telegram method: " + method);
    return assert.fail("Unexpected Telegram method");
  };
  // No actual external network calls are part of this acceptance test.
  t.mock.method(globalThis, "fetch", async () => {
    errors.push("Unexpected network request");
    return assert.fail("Unexpected network request");
  });
  const accounts = new TelegramAccounts(agentDir, telegramFetch);
  const faux = fauxProvider();
  const modelInputs: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let finish!: () => void;
  const continuation = new Promise<void>(resolve => { finish = resolve; });
  let finishSelection!: () => void;
  const selectionGate = new Promise<void>(resolve => { finishSelection = resolve; });
  let releaseStartup!: () => void;
  const startupGate = new Promise<void>(resolve => { releaseStartup = resolve; });
  let firstStartup = true;
  let runtime: AgentSessionRuntime | undefined;
  t.after(async () => {
    releaseStartup();
    release();
    finish();
    finishSelection();
    try { await runtime?.dispose(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const response = (hold?: Promise<void>): FauxResponseFactory => async context => {
    modelInputs.push(context.messages.flatMap(message => message.role === "user" ?
      (typeof message.content === "string" ? [message.content] : message.content.flatMap(part => part.type === "text" ? [part.text] : [])) : []));
    if (hold) await hold;
    return fauxAssistantMessage("Fixture response");
  };
  faux.setResponses([response(gate), response(continuation), response()]);
  async function open(sessionManager: SessionManager) {
    const created = await nativeRuntime(dir, agentDir, sessionManager, faux, pi => {
    pi.on("before_agent_start", async () => {
      if (firstStartup) {
        firstStartup = false;
        await startupGate;
      }
    });
    pi.on("agent_start", (_event, ctx) => { lifecycle.push(["start", ctx.isIdle()]); });
    pi.on("message_start", ({ message }) => {
      if (message.role === "user") lifecycle.push(message.content);
      if (message.role === "custom" && ["pi-bots-telegram", "fixture"].includes(message.customType)) {
        lifecycle.push(message.content);
      }
    });
    pi.on("agent_end", () => {
      lifecycle.push("end");
      if (faux.state.callCount === 1) {
        pi.sendMessage({ customType: "fixture", content: "Continue", display: false }, { deliverAs: "steer" });
      }
    });
    pi.on("agent_settled", (_event, ctx) => { lifecycle.push(["settled", ctx.isIdle()]); });
    pi.on("tool_call", event => {
      if (event.toolName !== "bot_send" || !("attachment" in event.input)) return;
      blocked.push(event.input);
      return { block: true, reason: "Fixture policy denied upload" };
    });
    const sendMessage = pi.sendMessage.bind(pi);
    pi.sendMessage = (message, options) => {
      sendMessage(message, options);
      if (message.customType === "pi-bots-telegram" && typeof message.content === "string") submitted.add(digest(message.content));
    };
    registerBot(pi, () => agentDir, undefined, undefined, telegramFetch);
  });
    runtime = created;
    await created.session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.event + ": " + error.error) });
    return created.session;
  }
  await accounts.importToken(token);
  accounts.reserve(botId, { sessionId, sessionFile, assignmentId });
  const state: TelegramState = { version: 6, sessionId, sessionFile, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: true, activatedAt: cutoff, config: { botId, assignmentId, writesEnabled: true,
      senders: { [chatId]: cutoff }, chats: { [chatId]: cutoff, [groupId]: cutoff },
      conversationReception: { [groupId]: { allSince: cutoff, topics: {}, senders: { [chatId]: new Date((b.message.date - 1) * 1000).toISOString() } } } } } };
  const lock = await accounts.lockBinding(botId, { sessionId, sessionFile, assignmentId });
  try {
    await accounts.withAuthority(lock, policy => {
      const { assignmentId: _, ...fields } = state.telegram.config;
      state.telegram.policyRevision = policy.save(policy.read().revision, fields).revision;
    });
  } finally { await lock.close(); }
  await inbox.saveState(state);
  // Observe atomically replaced state snapshots without taking ownership or
  // running validation concurrently with the writer (particularly on Windows).
  const snapshot = async () => JSON.parse(await readFile(join(agentDir, "pi-bots", "sessions", sessionId, "state.json"), "utf8")) as ProviderState;
  const recordId = (id: number) => telegramEventId({ botId, chatId: [b, c, d].some(event => event.message.message_id === id) ? groupId : chatId, messageId: id });
  const record = async (id: number) => (await snapshot()).messages[recordId(id)];
  const delivered = (id: number) => until(async () => {
    const value = await record(id);
    if (value?.status !== "delivered" || !isTelegramRecord(value)) return;
    return value.feedback?.status === "applied" ? value : undefined;
  }, "delivery and feedback " + id);
  const exactEnvelope = async (id: number, body: string) => {
    const value = await record(id);
    assert.ok(value);
    const text = envelope(value, "", body, inbox.exposedPath(value));
    assert.equal(value.envelopeDigest, digest(text));
    return text;
  };
  const receipts = (entries: readonly unknown[]) => entries.flatMap(entry => {
    const e = entry as { type?: string; customType?: string; content?: string; message?: { role: string; content: string | { type: string; text?: string }[] } };
    if (e.type === "custom_message" && e.customType === "pi-bots-telegram") return [{ kind: "custom", text: e.content }];
    if (e.type === "message" && e.message?.role === "user") {
      const content = e.message.content;
      const text = typeof content === "string" ? content : content.length === 1 && content[0].type === "text" ? content[0].text : undefined;
      if (text?.startsWith("Incoming Telegram message\n")) return [{ kind: "user", text }];
    }
    return [];
  });
  const diskReceipts = async () => receipts((await readFile(sessionFile, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)));
  const session = await open(manager);
  const publication = session.getAllTools().find(tool => tool.name === "bot_send");
  assert.equal(publication?.exposure, "direct");
  assert.deepEqual(session.getActiveToolNames(), ["bot_send"]);
  assert.deepEqual("required" in publication.parameters && publication.parameters.required, ["destination"]);
  await until(async () => (await record(1))?.status === "pending", "fresh passive backlog");
  await until(() => acknowledgements.includes(2), "fresh backlog admitted");
  assert.equal(faux.state.callCount, 0);
  assert.equal(existsSync(sessionFile), false);
  enqueue(a);
  await until(() => !firstStartup, "fresh startup boundary");
  await until(() => acknowledgements.includes(3), "human update acknowledged");
  releaseStartup();
  await until(() => modelInputs.length === 1, "first model invocation");
  assert.equal(session.isIdle, false);
  const textA = await exactEnvelope(2, a.message.text);
  const textB = await exactEnvelope(1, b.message.text);
  assert.ok(modelInputs[0].includes(textA));
  assert.ok(modelInputs[0].includes(textB));
  const expected = [{ kind: "user", text: textA }, { kind: "custom", text: textB }];
  assert.deepEqual(await diskReceipts(), expected);
  assert.deepEqual(receipts(manager.getEntries()), expected);
  enqueue(c);
  await until(async () => {
    const value = await record(3);
    return value?.status === "dispatching" && value.envelopeDigest && submitted.has(value.envelopeDigest);
  }, "passive context submitted while busy");
  const textC = await exactEnvelope(3, c.message.text);
  await until(() => acknowledgements.includes(4), "busy backlog acknowledged");
  assert.equal(faux.state.callCount, 1);
  assert.deepEqual(await diskReceipts(), expected);
  const initial = [["start", false], [{ type: "text", text: textA }], textB];
  assert.deepEqual(lifecycle, initial);
  release();
  await until(() => modelInputs.length === 2, "queued continuation");
  assert.ok(modelInputs[1].includes("Continue"), "hidden custom messages reach the model");
  assert.ok(modelInputs[1].includes(textC), "passive context reaches the existing continuation");
  const continued = [...initial, "end", ["start", false], "Continue"];
  assert.deepEqual(lifecycle, continued);
  await until(() => actions.length, "private request typing during continuation");
  assert.equal(typingSignal?.aborted, false);
  finish();
  await session.waitForIdle();
  assert.equal(typingSignal?.aborted, true);
  await delivered(3);
  await session.waitForIdle();
  enqueue(d);
  const confirmed = await Promise.all([1, 2, 3, 4].map(delivered));
  await session.waitForIdle();
  const textD = await exactEnvelope(4, d.message.text);
  expected.push({ kind: "custom", text: textC }, { kind: "custom", text: textD });
  assert.deepEqual(await diskReceipts(), expected);
  assert.deepEqual(receipts(manager.getEntries()), expected);
  assert.equal(faux.state.callCount, 2);
  assert.deepEqual(lifecycle, [...continued, "end", ["settled", true]]);
  assert.deepEqual(actions, [{ chat_id: 42, action: "typing" }]);
  await runtime!.dispose();
  runtime = undefined;
  const writer = await inbox.claimWriter();
  await writer.close();
  assert.ok(!accounts.staleLocks().some(lock => lock.name === "runtime-" + botId));

  enqueue(b, a, c, d, e);
  const reopened = SessionManager.open(sessionFile, sessions);
  assert.equal(reopened.getSessionId(), sessionId);
  assert.ok(reopened.buildSessionProjection().messages.some(message => message.role === "custom" &&
    message.customType === "fixture" && message.content === "Continue" && !message.display));
  const resumed = await open(reopened);
  const received = await delivered(5);
  await resumed.waitForIdle();
  await until(() => acknowledgements.includes(6), "replayed batch acknowledged");
  const textE = modelInputs[2].find(text => text.endsWith("\n\n" + caption));
  assert.ok(textE);
  assert.equal(received.envelopeDigest, digest(textE));
  const metadata = /^Attachment: (.+)$/m.exec(textE);
  assert.ok(metadata);
  const attachment = JSON.parse(metadata[1]);
  assert.deepEqual(await readFile(attachment.path), bytes);
  expected.push({ kind: "custom", text: textE });
  assert.deepEqual(await diskReceipts(), expected);
  assert.deepEqual(receipts(reopened.getEntries()), expected);
  for (const [i, value] of confirmed.entries()) assert.deepEqual(await record(i + 1), value);
  assert.ok(modelInputs[2].includes(textC));
  assert.ok(modelInputs[2].includes(textD));
  assert.equal(faux.state.callCount, 3);
  assert.deepEqual(reactions.sort((x, y) => x - y), [1, 2, 3, 4, 5]);
  const request = { destination: "telegram:710:42:0", attachment: { path: attachment.path } };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("bot_send", request), { stopReason: "toolUse" }), response()]);
  await resumed.prompt("Exercise upload policy");
  assert.deepEqual(blocked, [request]);
  const result = resumed.messages.find(message => message.role === "toolResult" && message.toolName === "bot_send");
  assert.ok(result?.role === "toolResult" && result.isError);
  assert.deepEqual(result.content, [{ type: "text", text: "Fixture policy denied upload" }]);
  assert.deepEqual((await snapshot()).replies, {});
  assert.deepEqual(uploads, []);

  const send = { destination: request.destination, body: question, buttons: [["Minimal fix", choice]] };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("bot_send", send), { stopReason: "toolUse" }), response(), response(selectionGate)]);
  await resumed.prompt("Offer a choice");
  assert.equal(publications.length, 1);
  const published = publications[0];
  assert.ok(published.reply_markup, "sendRichMessage must include the keyboard");
  const button = published.reply_markup.inline_keyboard[0][1];
  assert.equal(button.text, choice);
  const query = { id: "fixture-selection", from: a.message.from, chat_instance: "123", message: published, data: button.callback_data };
  const answer = { callback_query_id: query.id, cache_time: 0 };
  const priorActions = actions.length;
  const priorCalls = faux.state.callCount;
  const priorInputs = modelInputs.length;
  enqueue({ update_id: 6, callback_query: query });
  await until(() => acknowledgements.includes(7), "selection update acknowledged");
  assert.deepEqual(answers, [answer]);
  const input = await until(() => modelInputs[priorInputs], "selection triggered inference");
  const selection = input.at(-1)!;
  assert.match(selection, /button selection/i);
  assert.match(selection, /context/i);
  assert.ok(selection.includes(question));
  assert.ok(selection.endsWith("\n\n" + choice));
  await until(() => actions.length > priorActions, "typing during selection execution");
  assert.deepEqual(actions.slice(priorActions), [{ chat_id: 42, action: "typing" }]);
  finishSelection();
  await resumed.waitForIdle();
  assert.equal(typingSignal?.aborted, true);
  const selectionRecord = await until(async () => Object.values((await snapshot()).messages).find(r =>
    r.envelopeDigest === digest(selection) && r.status === "delivered" && isTelegramRecord(r) && r.feedback?.status === "applied"), "selection receipt and keyboard feedback");
  const highlighted = structuredClone(published.reply_markup);
  Object.assign(highlighted.inline_keyboard[0][1], { text: "✓ " + choice, style: "success" });
  assert.deepEqual(edits.map(edited => edited.reply_markup), [highlighted]);
  expected.push({ kind: "custom", text: selection });
  assert.deepEqual(await diskReceipts(), expected);
  await runtime!.dispose();
  runtime = undefined;

  enqueue({ update_id: 7, callback_query: { ...query, message: edits[0] } });
  const replay = SessionManager.open(sessionFile, sessions);
  const afterReplay = await open(replay);
  await until(() => acknowledgements.includes(8), "replayed query acknowledged");
  await afterReplay.waitForIdle();
  assert.deepEqual(answers, [answer, answer]);
  const messages = (await snapshot()).messages;
  assert.equal(Object.keys(messages).length, 6);
  assert.deepEqual(messages[selectionRecord.messageId], selectionRecord);
  assert.deepEqual(receipts(replay.getEntries()), expected);
  assert.deepEqual(await diskReceipts(), expected);
  assert.equal(faux.state.callCount, priorCalls + 1);
  assert.deepEqual(reactions, [1, 2, 3, 4, 5]);
  assert.equal(edits.length, 1);
  assert.equal(faux.getPendingResponseCount(), 0);
  assert.deepEqual(errors, []);

  // Both active messages must reach Pi's steering queue before the held inference finishes.
  const first = message(8, "Change the approach");
  const second = message(9, "Keep the existing interface");
  let releaseSteering!: () => void;
  const steeringGate = new Promise<void>(resolve => { releaseSteering = resolve; });
  const start = modelInputs.length;
  const lifecycleStart = lifecycle.length;
  faux.setResponses([response(steeringGate), response(), response()]);
  const work = afterReplay.prompt("Work in progress");
  try {
    await until(() => modelInputs.length > start, "active local inference");
    enqueue(first, second);
    // Pi previews only the next steering batch, not the entire native queue.
    await until(async () => {
      const records = [await record(8), await record(9)];
      return records.every(r => r?.status === "dispatching" && r.envelopeDigest && submitted.has(r.envelopeDigest)) &&
        afterReplay.agent.peekQueuedMessages().some(m => m.role === "custom" && m.customType === "pi-bots-telegram");
    }, "both requests submitted before settlement");
    assert.equal(modelInputs.length, start + 1);
  } finally {
    releaseSteering();
    await work;
  }
  await Promise.all([delivered(8), delivered(9)]);
  const steeringInputs = modelInputs.slice(start + 1).flat();
  assert.ok(steeringInputs.includes(await exactEnvelope(8, first.message.text)));
  assert.ok(steeringInputs.includes(await exactEnvelope(9, second.message.text)));
  assert.equal(lifecycle.slice(lifecycleStart).filter(event => Array.isArray(event) && event[0] === "start").length, 1);
  assert.deepEqual(errors, []);
});

test("native Pi appends only new GitHub context alongside its request across reopen", { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-native-"));
  const agentDir = join(dir, "agent");
  const sessions = join(dir, "sessions");
  await mkdir(agentDir);
  let manager = SessionManager.create(dir, sessions);
  const sessionId = manager.getSessionId();
  const sessionFile = manager.getSessionFile()!;
  const inbox = new Inbox(agentDir, sessionId, sessionFile);
  let runtime: AgentSessionRuntime | undefined;
  t.after(async () => {
    try { await runtime?.dispose(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const account = { id: "A", login: "sender" };
  const repository = { id: "R", nameWithOwner: "owner/repo" };
  let verificationGate: Promise<void> | undefined;
  const github = { pin: async () => {
    await verificationGate;
    return { account: async () => account, recheck: async () => "same",
      repository: async () => repository, scan: async () => ({ messages: [], rejectedEdits: 0 }) };
  } } as unknown as Github;
  const contextSince = "2025-01-01T00:00:00.000Z";
  let state: GitHubState = { version: 6, sessionId, sessionFile, messages: {}, replies: {}, reactionTargets: {},
    github: { active: true, account, activatedAt: contextSince, checkpoints: {}, config: { contextSince,
      repositories: [repository], authors: [account], sources: ["issue", "issue_comment"], handle: "@bot",
      pollIntervalSeconds: 30, writesEnabled: false } } };
  const contribution = (contentId: string, body: string, number = 1) => ({
    contentId, body, repository, thread: { repositoryId: repository.id, kind: "issue" as const, number },
    source: "issue_comment" as const, url: "https://github.com/owner/repo/issues/" + number + "#issuecomment-" + contentId,
    snapshot: { rootId: "root" + number, publishedAt: contextSince, author: { id: "P", login: "peer", kind: "user" as const } },
  });
  const root = { ...contribution("root1", "雪".repeat(3000)), source: "issue" as const,
    title: "Restart", url: "https://github.com/owner/repo/issues/1" };
  const a = contribution("1", "Reproduced on Linux.");
  const c = contribution("3", "Also on Windows.");
  const admit = async (id: string, number: number, candidates: (typeof a | typeof root)[]) => {
    const item = contribution(id, "@bot request " + id, number);
    const request: IncomingMessage = { ...item, id, sender: account, triggeredAt: contextSince, trigger: { kind: "published" },
      snapshot: { ...item.snapshot, author: { ...account, kind: "user" } } };
    const coverage = { rootId: item.snapshot.rootId, contextSince, accountId: account.id, status: "bounded" as const };
    await inbox.acceptGitHubBatch(state, [request], [{ coverage, candidates }]);
  };
  await inbox.saveState(state);
  // Leave a valid passive reservation with no participating request, even on local startup.
  await admit("9", 2, [contribution("8", "Unrelated", 2)]);
  state.messages["9"].status = "discarded";
  await inbox.saveState(state);
  const faux = fauxProvider();
  const inputs: string[][] = [];
  const errors: string[] = [];
  const expected: string[] = [];
  const response = (hold?: Promise<void>): FauxResponseFactory => async context => {
    inputs.push(context.messages.flatMap(m => m.role !== "user" ? [] : typeof m.content === "string" ? [m.content] :
      m.content.flatMap(p => p.type === "text" ? [p.text] : [])));
    if (hold) await hold;
    return fauxAssistantMessage("Received");
  };
  for (const [id, fresh] of [["2", [root, a]], ["4", [c]], ["5", []]] as const) {
    if (id === "5") {
      // Exercise Pi's native compacted history without a summarization call.
      manager.appendCompaction("Fixture summary", null, 3000);
      expected.length = 0;
    }
    await admit(id, 1, id === "2" ? [root, a] : [root, a, c]);
    const start = manager.getEntries().length;
    const calls = inputs.length;
    faux.setResponses([response()]);
    runtime = await nativeRuntime(dir, agentDir, manager, faux, pi => registerBot(pi, () => agentDir, () => github));
    await runtime.session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
    await until(() => inputs.length > calls, "GitHub request " + id);
    await runtime.session.waitForIdle();
    await until(async () => {
      const snapshot: ProviderState = JSON.parse(await readFile(join(agentDir, "pi-bots", "sessions", sessionId, "state.json"), "utf8"));
      return snapshot.messages[id].status === "delivered" && !Object.values(snapshot.messages).some(r => r.status === "dispatching");
    }, "GitHub receipts " + id);
    if (id === "5") {
      faux.setResponses([fauxAssistantMessage("Local")]);
      await runtime.session.prompt("Local prompt");
    }
    await runtime.dispose();
    runtime = undefined;
    const saved = await inbox.loadState();
    assert.ok(hasGitHub(saved));
    state = saved;
    manager = SessionManager.open(sessionFile, sessions);
    const records = Object.values(state.messages).filter(isGitHubRecord);
    const entries = manager.getEntries().slice(start).flatMap(e => {
      if (e.type === "custom_message" && e.customType === "pi-bots-github") return [{ text: e.content, details: e.details }];
      if (e.type === "message" && e.message.role === "user") {
        const body = e.message.content;
        const text = typeof body === "string" ? body : body[0].type === "text" ? body[0].text : "";
        if (text.startsWith("Incoming GitHub")) return [{ text, details: undefined }];
      }
      return [];
    });
    assert.equal(entries.length, 1 + fresh.length);
    const active = state.messages[id];
    assert.equal(active.status, "delivered");
    assert.doesNotMatch(String(entries[0].text), /^(?:GitHub )?Context /im);
    const delivered = String(entries[0].text);
    assert.equal(active.envelopeDigest, digest(delivered));
    assert.ok(inputs[calls].includes(delivered));
    assert.ok(delivered.endsWith("\n\n@bot request " + id));
    const passive = entries.slice(1);
    for (const item of fresh) {
      const record = records.find(r => r.source.contentId === item.contentId);
      assert.ok(record && isGitHubContext(record));
      assert.equal(record.status, "delivered");
      assert.equal(record.feedback, undefined);
      const text = envelope(record, "@bot", item.body, inbox.exposedPath(record));
      assert.equal(record.envelopeDigest, digest(text));
      const receipt = passive.find(e => e.text === text);
      assert.ok(receipt);
      assert.equal(text.slice((receipt.details as { bodyStart: number }).bodyStart), contextPreview(item.body));
      expected.push(text);
    }
    assert.deepEqual(inputs[calls].filter(text => text.startsWith("GitHub context")).sort(), [...expected].sort());
    assert.equal(records.find(r => r.source.contentId === "8")?.status, "pending");
    assert.equal(faux.state.callCount, calls + (id === "5" ? 2 : 1));
    assert.deepEqual(errors, []);
  }
  // Gate credential verification until a local model invocation is already active.
  // The pending request and its independently admitted snapshot must enter that run.
  const fresh = contribution("10", "New evidence during work.");
  await admit("6", 1, [fresh]);
  let releaseVerification!: () => void;
  verificationGate = new Promise<void>(resolve => { releaseVerification = resolve; });
  let releaseModel!: () => void;
  const hold = new Promise<void>(resolve => { releaseModel = resolve; });
  const before = inputs.length;
  faux.setResponses([response(hold), response()]);
  let work: Promise<void> | undefined;
  const snapshot = async () => JSON.parse(await readFile(join(agentDir, "pi-bots", "sessions", sessionId, "state.json"), "utf8")) as ProviderState;
  const newContext = (saved: ProviderState) => Object.values(saved.messages).find(r => isGitHubRecord(r) && r.source.contentId === fresh.contentId);
  try {
    runtime = await nativeRuntime(dir, agentDir, manager, faux, pi => registerBot(pi, () => agentDir, () => github));
    await runtime.session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
    work = runtime.session.prompt("Local work");
    await until(() => inputs.length > before, "local inference before GitHub verification");
    releaseVerification();
    await until(async () => {
      const saved = await snapshot();
      return runtime!.session.agent.peekQueuedMessages().some(m => m.role === "custom" && m.customType === "pi-bots-github") &&
        saved.messages["6"].status === "dispatching" && newContext(saved)?.status === "dispatching";
    }, "request and context submitted during inference");
    assert.equal(inputs.length, before + 1);
  } finally {
    releaseVerification();
    releaseModel();
    await work;
  }
  const confirmed = await until(async () => {
    const saved = await snapshot();
    return saved.messages["6"].status === "delivered" && newContext(saved)?.status === "delivered" ? saved : undefined;
  }, "mid-run GitHub receipts");
  assert.equal(inputs.length, before + 2);
  assert.ok(inputs[before + 1].some(text => digest(text) === confirmed.messages["6"].envelopeDigest));
  assert.ok(inputs[before + 1].some(text => digest(text) === newContext(confirmed)?.envelopeDigest));
  assert.equal(Object.values(confirmed.messages).find(r => isGitHubRecord(r) && r.source.contentId === "8")?.status, "pending");
  assert.deepEqual(errors, []);
  await runtime!.dispose();
  runtime = undefined;
  manager = SessionManager.open(sessionFile, sessions);
  const branch = manager.createBranchedSession(manager.getLeafId()!);
  assert.ok(branch);
  assert.notEqual(manager.getSessionId(), sessionId);
  assert.equal(await new Inbox(agentDir, manager.getSessionId(), branch).loadState(), undefined);
});

test("native session-file path precedes the transcript in reservation and persisted inbox", { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-native-availability-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const sessions = join(dir, "sessions");
  await mkdir(agentDir);
  // Real Pi SDK session creation: the session-file path is assigned before
  // Pi persists any transcript (no message has been sent in this session).
  const manager = SessionManager.create(dir, sessions);
  const sessionId = manager.getSessionId();
  const sessionFile = manager.getSessionFile()!;
  assert.ok(sessionFile);
  assert.equal(existsSync(sessionFile), false);
  const botId = "710";
  const assignmentId = randomUUID();
  const owner = { sessionId, sessionFile, assignmentId };
  const accounts = new TelegramAccounts(agentDir, async () => Response.json({ ok: true,
    result: { id: 710, is_bot: true, first_name: "Fixture", username: "Native_bot", can_join_groups: true, can_read_all_group_messages: true } }));
  await accounts.importToken(botId + ":synthetic_native_fixture");
  accounts.reserve(botId, owner);
  assert.deepEqual(accounts.reservation(botId), owner);
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const state: TelegramState = { version: 6, sessionId, sessionFile, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: true, activatedAt: cutoff, config: { botId, assignmentId, writesEnabled: true,
      senders: { "42": cutoff }, chats: { "42": cutoff } } } };
  const inbox = new Inbox(agentDir, sessionId, sessionFile);
  await inbox.saveState(state);
  const persisted = JSON.parse(await readFile(join(agentDir, "pi-bots", "sessions", sessionId, "state.json"), "utf8")) as TelegramState;
  assert.equal(persisted.sessionFile, sessionFile);
  assert.equal(existsSync(sessionFile), false);
  const availability = () => Inbox.botAvailability(agentDir, "telegram", botId, owner,
    () => accounts.reservation(botId), false);
  let writer = await inbox.claimWriter();
  try {
    assert.equal(await availability(), "In use");
    assert.equal(writer.fence(), true);
  } finally { await writer.close(); }
  // Message-free exit: writer released, transcript still never created.
  assert.equal(existsSync(sessionFile), false);
  assert.equal(await availability(), "Available");
  // Resume: a fresh writer makes the same assignment in use again.
  writer = await inbox.claimWriter();
  try { assert.equal(await availability(), "In use"); }
  finally { await writer.close(); }
  assert.equal(await availability(), "Available");
});

test("native Pi Telegram display name follows session titles across startup, reload and pause without irrelevant work", { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-native-title-"));
  const agentDir = join(dir, "agent");
  const sessions = join(dir, "sessions");
  await mkdir(agentDir);
  const manager = SessionManager.create(dir, sessions);
  const sessionId = manager.getSessionId();
  const sessionFile = manager.getSessionFile()!;
  const botId = "710";
  const token = botId + ":synthetic_native_title";
  const assignmentId = randomUUID();
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const sets: Record<string, unknown>[] = [];
  let currentName = "Old Name";
  let reads = 0;
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const telegramFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.telegram.org");
    const method = url.pathname.split("/")[2];
    if (method === "getMe") return ok({ id: 710, is_bot: true, first_name: "Fixture", username: "Native_bot",
      can_join_groups: true, can_read_all_group_messages: true });
    if (method === "getWebhookInfo") return ok({ url: "" });
    if (method === "getMyDescription") return ok({ description: "" });
    if (method === "getMyShortDescription") return ok({ short_description: "" });
    if (method === "getUserProfilePhotos") return ok({ total_count: 1, photos: [[{}]] });
    if (method === "getMyName") { reads++; assert.deepEqual(JSON.parse(String(init?.body)), {}); return ok({ name: currentName }); }
    if (method === "setMyName") { const body = JSON.parse(String(init?.body)); sets.push(body); currentName = body.name; return ok(true); }
    if (method === "getUpdates") {
      if (init?.body && JSON.parse(String(init.body)).offset !== undefined) return ok([]);
      await once(new EventEmitter(), "never", { signal: init?.signal ?? undefined }).catch(() => undefined);
      return ok([]);
    }
    return assert.fail("Unexpected Telegram method: " + method);
  };
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
  const accounts = new TelegramAccounts(agentDir, telegramFetch);
  await accounts.importToken(token);
  accounts.reserve(botId, { sessionId, sessionFile, assignmentId });
  const state: TelegramState = { version: 6, sessionId, sessionFile, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: true, activatedAt: cutoff, config: { botId, assignmentId, writesEnabled: true,
      senders: { "42": cutoff }, chats: { "42": cutoff } } } };
  const lock = await accounts.lockBinding(botId, { sessionId, sessionFile, assignmentId });
  try {
    await accounts.withAuthority(lock, policy => {
      const { assignmentId: _, ...fields } = state.telegram!.config;
      state.telegram!.policyRevision = policy.save(policy.read().revision, fields).revision;
    });
  } finally { await lock.close(); }
  const generation = accounts.nameGeneration(botId);
  await accounts.saveNameRecord(botId, generation, "", { v: 1, generation, revision: "rev-title",
    source: "{session_name}", targets: { default: { expected: "Old Name" } } });
  const inbox = new Inbox(agentDir, sessionId, sessionFile);
  await inbox.saveState(state);
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("unused")]);
  let runtime: AgentSessionRuntime | undefined;
  t.after(async () => {
    try { await runtime?.dispose(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const open = async (sessionManager: SessionManager) => {
    runtime = await nativeRuntime(dir, agentDir, sessionManager, faux, pi => {
      registerBot(pi, () => agentDir, undefined, undefined, telegramFetch);
    });
    await runtime.session.bindExtensions({ mode: "rpc", onError: error => assert.fail(error.error) });
    return runtime.session;
  };
  const session = await open(manager);
  await delay(50);
  assert.deepEqual(sets, []);
  session.setSessionName("Alpha");
  await until(() => sets.length === 1 ? sets : undefined, "title naming write");
  assert.deepEqual(sets, [{ name: "Alpha" }]);
  assert.equal(faux.state.callCount, 0);
  const record = accounts.nameRecord(botId)!;
  await accounts.saveNameRecord(botId, generation, record.revision,
    { ...record, revision: "rev-cwd", source: "{cwd_basename}" });
  const readsBefore = reads;
  session.setSessionName("Beta");
  await delay(50);
  assert.equal(reads, readsBefore);
  assert.equal(sets.length, 1);
  await runtime!.dispose();
  runtime = undefined;
  await until(async () => {
    try { const writer = await new Inbox(agentDir, sessionId, sessionFile).claimWriter(); await writer.close(); return true; }
    catch { return undefined; }
  }, "writer release");
  const resumed = await open(manager);
  await until(() => sets.length === 2 ? sets : undefined, "reload naming write");
  assert.deepEqual(sets[1], { name: basename(dir) });
  resumed.setSessionName("Gamma");
  await delay(50);
  assert.equal(sets.length, 2);
  await runtime!.dispose();
  runtime = undefined;
  const pausedDir = await mkdtemp(join(tmpdir(), "pi-bots-native-paused-"));
  t.after(() => rm(pausedDir, { recursive: true, force: true }));
  const pausedAgentDir = join(pausedDir, "agent");
  await mkdir(pausedAgentDir);
  const pausedManager = SessionManager.create(pausedDir, join(pausedDir, "sessions"));
  const pausedAssignments = randomUUID();
  const pausedAccounts = new TelegramAccounts(pausedAgentDir, telegramFetch);
  await pausedAccounts.importToken(token);
  pausedAccounts.reserve(botId, { sessionId: pausedManager.getSessionId(),
    sessionFile: pausedManager.getSessionFile()!, assignmentId: pausedAssignments });
  const pausedState: TelegramState = { version: 6, sessionId: pausedManager.getSessionId(),
    sessionFile: pausedManager.getSessionFile()!, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: false, activatedAt: cutoff, config: { botId, assignmentId: pausedAssignments, writesEnabled: true,
      senders: { "42": cutoff }, chats: { "42": cutoff } } } };
  const pausedLock = await pausedAccounts.lockBinding(botId, { sessionId: pausedManager.getSessionId(),
    sessionFile: pausedManager.getSessionFile()!, assignmentId: pausedAssignments });
  try {
    await pausedAccounts.withAuthority(pausedLock, policy => {
      const { assignmentId: _, ...fields } = pausedState.telegram!.config;
      pausedState.telegram!.policyRevision = policy.save(policy.read().revision, fields).revision;
    });
  } finally { await pausedLock.close(); }
  const pausedGeneration = pausedAccounts.nameGeneration(botId);
  await pausedAccounts.saveNameRecord(botId, pausedGeneration, "", { v: 1, generation: pausedGeneration,
    revision: "rev-paused", source: "{session_name}", targets: { default: { expected: "Old Name" } } });
  await new Inbox(pausedAgentDir, pausedManager.getSessionId(), pausedManager.getSessionFile()!).saveState(pausedState);
  sets.length = 0;
  reads = 0;
  runtime = await nativeRuntime(pausedDir, pausedAgentDir, pausedManager, faux, pi => {
    registerBot(pi, () => pausedAgentDir, undefined, undefined, telegramFetch);
  });
  await runtime.session.bindExtensions({ mode: "rpc", onError: error => assert.fail(error.error) });
  runtime.session.setSessionName("Paused Title");
  await delay(50);
  assert.equal(reads, 0);
  assert.deepEqual(sets, []);
});
