import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DiscordAccounts, discordConfig } from "../extensions/discord/accounts.ts";
import { DiscordClient, DiscordError } from "../extensions/discord/discord.ts";
import { discordButtonId, type DiscordRecord } from "../extensions/discord/model.ts";
import { DiscordRuntime } from "../extensions/discord/runtime.ts";
import { Inbox } from "../extensions/core/inbox.ts";
import { replyTransaction } from "../extensions/core/publication.ts";
import { SessionCoordinator, type SessionRuntime } from "../extensions/core/session.ts";

const bot = { id: "10", username: "test", bot: true };
const application = { id: "11", bot, flags: 1 << 19 };
const author = { id: "12" };
const message = { type: 0, id: "31", channel_id: "20", author, mentions: [], content: "hello", attachments: [] };
const channel = { type: 1, id: "20", recipients: [author] };
const secrets = "fixture_secret";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, { writesEnabled = true, activityEnabled = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "discord-runtime-"));
  const file = join(dir, "session.jsonl");
  const id = "a";
  const accounts = new DiscordAccounts(dir);
  const verify = async () => ({ user: bot, application });
  await accounts.importToken("fixture", verify);
  const snapshot = await accounts.claimBinding(accounts.bindingSnapshot(bot.id), { sessionId: id, sessionFile: file }, {
    operatorId: author.id, senderIds: [], channels: [{ channelId: "20", mode: "all" }], writesEnabled,
    uploadsEnabled: false, activityEnabled,
  });
  const inbox = new Inbox(dir, id, file);
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => id, getSessionFile: () => file } } as ExtensionContext;
  const coordinator = new SessionCoordinator({} as never, () => dir, () => { throw new Error(); });
  t.mock.method(coordinator, "status", () => {});
  const b: SessionRuntime = { id, file, ctx, inbox, coordinator, life: new AbortController(), holds: new Map(),
    blocked: false, telegram: {}, working: false, github: {} as never };
  coordinator.current = b;
  const config = discordConfig(snapshot);
  assert.ok(await coordinator.commit(b, { ...coordinator.sessionHistory(b), discord: { active: true, config } }));
  t.mock.method(DiscordClient.prototype, "request", async (_: string, path: string) => {
    if (path === "/users/@me") return bot;
    if (path === "/applications/@me") return application;
    throw new Error("Unexpected verification");
  });
  let gateway!: Parameters<DiscordClient["gateway"]>[0];
  const presence: string[] = [];
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const events = { wake: deferred<void>(), callback: deferred<void>(),
    beforeSubmit: async () => {}, request: async (_path: string): Promise<unknown> => channel };
  const runtime = new DiscordRuntime(b, { accounts, changed() {}, wakeDelivery() { events.wake.resolve(); }, client: () => ({
    async gateway(options) {
      gateway = options;
      return { async stop() {}, presence(state) { presence.push(state); } };
    },
    async request(method, path, options) {
      options.fence();
      calls.push(method + " " + path);
      if (path.startsWith("/interactions/")) { bodies.push(options.body); events.callback.resolve(); return; }
      if (path.startsWith("/webhooks/")) bodies.push(options.body);
      if (path.endsWith("/messages")) {
        assert.equal((await inbox.peekState())?.replies.call?.status, "publishing");
        await events.beforeSubmit();
        options.fence();
        bodies.push(JSON.parse(options.prepared!.bytes.toString()));
      }
      return events.request(path);
    },
  }) });
  b.discord = runtime;
  t.after(async () => { await runtime.stop(); await b.writer?.close(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start();
  const dispatch = (t: string, d: unknown, s = 1, sessionId = "session") => gateway.dispatch({ t, d, s, sessionId });
  dispatch("READY", { user: bot, application, session_id: "session" });
  assert.equal(runtime.status().ready, true);
  assert.deepEqual(runtime.status().identity, { botId: bot.id, username: bot.username });
  const publish = () => runtime.publish(replyTransaction(coordinator, ctx, "call", "discord"), ctx, "call",
    { destination: "discord:10:20", body: "Choose", buttons: [["Yes"]] });
  return { runtime, b, accounts, inbox, config, events, calls, bodies, dispatch, gateway, presence, publish };
}

test("durable publication, independent button acknowledgement during acquisition and replay deduplication", async t => {
  const { runtime, b, inbox, events, calls, bodies, dispatch, gateway, publish } = await fixture(t);
  events.request = async path => path.endsWith("/messages") ? { id: "32", channel_id: "20", author: bot } : channel;
  assert.equal((await publish()).structuredContent.status, "published");
  assert.equal((await publish()).structuredContent.status, "published");
  assert.equal(calls.filter(c => c.endsWith("/messages")).length, 1);
  const reply = b.state!.replies.call;
  assert.ok(reply.provider === "discord" && reply.status === "published");
  const started = deferred<void>();
  const response = deferred<Response>();
  t.mock.method(globalThis, "fetch", (_url: string, options: RequestInit) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    started.resolve();
    return response.promise;
  });
  const incoming = { ...message, attachments: [
    { id: "41", filename: "../one.txt", size: 2, url: "https://cdn.discordapp.com/attachments/20/41/one.txt?secret" },
    { id: "42", filename: "two.txt", size: 3, url: "https://invalid.example/two.txt" },
  ] };
  dispatch("MESSAGE_CREATE", incoming);
  await started.promise;
  gateway.closed(1006);
  dispatch("MESSAGE_CREATE", incoming);
  dispatch("RESUMED", {});
  const interaction = { type: 3, id: "51", application_id: "11", channel_id: "20", user: author, token: secrets,
    message: { id: "32", channel_id: "20", author: bot }, authorizing_integration_owners: { 0: "0" },
    data: { component_type: 2, custom_id: discordButtonId(reply, 0, 0) } };
  dispatch("INTERACTION_CREATE", interaction);
  dispatch("INTERACTION_CREATE", interaction);
  await events.callback.promise;
  assert.deepEqual(bodies.slice(1), [{ type: 6 }]);
  assert.equal(Object.keys(b.state!.messages).length, 0);
  response.resolve(new Response("ok"));
  await events.wake.promise;
  events.wake = deferred<void>();
  await events.wake.promise;
  dispatch("INTERACTION_CREATE", interaction);
  dispatch("INTERACTION_CREATE", { ...interaction, id: "52", user: { id: "19" } });
  assert.equal((bodies.at(-1) as { type: number }).type, 4);
  const state = (await inbox.peekState())!;
  assert.doesNotMatch(JSON.stringify([state, runtime.status()]), /fixture_secret|cdn.discordapp|[?]secret/);
  assert.equal(Object.keys(state.messages).length, 2);
  const source = state.messages["discord:10:message:31"].source;
  assert.ok(source.provider === "discord" && source.kind === "message");
  assert.deepEqual(source.attachments?.map(a => a.status), ["available", "unavailable"]);
  const selection = state.messages["discord:10:interaction:51"];
  assert.equal(await inbox.readArtifact(selection), "Yes");
  assert.equal(await inbox.readReference(selection), "Choose");
});

test("reactions retain transition and session; confirmed receipt permits eyes, not contextual typing", async t => {
  const { runtime, b, events, calls, dispatch, gateway, presence } = await fixture(t);
  b.working = true;
  runtime.reconcileActivity();
  runtime.reconcileActivity();
  assert.deepEqual(presence, ["online", "working"]);
  assert.equal(presence.at(-1), "working");
  dispatch("MESSAGE_CREATE", message);
  await events.wake.promise;
  const original = Object.values(b.state!.messages)[0] as DiscordRecord;
  assert.ok(!calls.some(path => path.includes("typing") || path.includes("reactions")));
  const record: DiscordRecord = { ...original, status: "delivered", deliveredAt: new Date().toISOString(), feedback: { status: "pending" } };
  await b.coordinator.patchRecord(b, record);
  const committed = deferred<void>();
  const patch = b.coordinator.patchRecord.bind(b.coordinator);
  t.mock.method(b.coordinator, "patchRecord", async (_: unknown, r: DiscordRecord) => {
    const result = await patch(b, r); committed.resolve(); return result;
  });
  runtime.wakeFeedback();
  await committed.promise;
  assert.ok(calls.includes("PUT /channels/20/messages/31/reactions/%F0%9F%91%80/@me"));
  const reaction = { channel_id: "20", message_id: "31", user_id: author.id, emoji: { id: null, name: "🎯" } };
  dispatch("MESSAGE_REACTION_ADD", { ...reaction, user_id: bot.id }, 3);
  for (const [sequence, type] of [[4, "ADD"], [5, "REMOVE"], [6, "ADD"]] as const) {
    events.wake = deferred<void>();
    dispatch("MESSAGE_REACTION_" + type, reaction, sequence);
    await events.wake.promise;
    dispatch("MESSAGE_REACTION_" + type, reaction, sequence);
  }
  gateway.closed(1006);
  dispatch("READY", { user: bot, application, session_id: "other" }, 1, "other");
  events.wake = deferred<void>();
  dispatch("MESSAGE_REACTION_ADD", reaction, 6, "other");
  await events.wake.promise;
  assert.deepEqual(presence, ["online", "working", "working"]);
  b.working = false;
  runtime.reconcileActivity();
  assert.equal(presence.at(-1), "online");
  assert.ok(!calls.some(path => path.endsWith("/typing")));
  assert.match(runtime.status().coverage, /could not resume/);
  assert.equal(Object.keys(b.state!.messages).length, 5);
});

for (const activityEnabled of [true, false]) test("Discord reconnect uses the current session bit with writes off (activity " + activityEnabled + ")", async t => {
  const { runtime, b, dispatch, gateway, presence, calls } = await fixture(t, { writesEnabled: false, activityEnabled });
  gateway.closed(1006);
  b.working = true;
  runtime.reconcileActivity();
  assert.deepEqual(presence, ["online"]);
  dispatch("RESUMED", {}, 2);
  assert.equal(presence.at(-1), activityEnabled ? "working" : "online");
  b.working = false;
  runtime.reconcileActivity();
  assert.equal(presence.at(-1), "online");
  await runtime.stop();
  b.working = true;
  runtime.reconcileActivity();
  assert.equal(presence.at(-1), "online");
  assert.deepEqual(calls, []);
});

test("stale captured policy cannot admit after native access resolves; shutdown releases the account lock", async t => {
  const { runtime, b, events, dispatch, accounts, config } = await fixture(t);
  const pending = deferred<unknown>();
  const started = deferred<void>();
  events.request = () => { started.resolve(); return pending.promise; };
  dispatch("MESSAGE_CREATE", message);
  await started.promise;
  await accounts.savePolicy(accounts.bindingSnapshot(bot.id), { ...accounts.bindingSnapshot(bot.id).configuration.policy!, senderIds: ["99"] });
  assert.equal(runtime.live(), false);
  pending.resolve(channel);
  await runtime.stop();
  assert.equal(accounts.bindingSnapshot(config.botId).lock, undefined);
  assert.deepEqual(b.state!.messages, {});
});

test("lost create response registers uncertainty and never resends", async t => {
  const { events, publish, calls, inbox } = await fixture(t);
  events.request = async path => { if (path.endsWith("/messages")) throw new DiscordError(true); return channel; };
  assert.equal((await publish()).structuredContent.status, "uncertain");
  assert.equal((await publish()).structuredContent.status, "uncertain");
  assert.equal(calls.filter(c => c.endsWith("/messages")).length, 1);
  assert.equal((await inbox.peekState())?.replies.call.status, "uncertain");
});

test("reassignment while waiting for submission fences a reserved write", async t => {
  const { events, accounts, publish, inbox, bodies } = await fixture(t);
  events.beforeSubmit = async () => {
    const snapshot = accounts.bindingSnapshot(bot.id);
    await accounts.claimBinding(snapshot, { sessionId: "replacement" }, snapshot.configuration.policy!);
  };
  assert.deepEqual((await publish()).structuredContent, { status: "failed", reason: "authority_changed" });
  assert.equal((await inbox.peekState())?.replies.call.status, "failed");
  assert.deepEqual(bodies, []);
});

test("backpressure stops unsafe reception and retains an actionable coverage warning", async t => {
  const { runtime, dispatch, b, accounts } = await fixture(t);
  for (let i = 0; i < 300 && runtime.live(); i++) dispatch("MESSAGE_CREATE", { ...message, id: String(100 + i) });
  assert.equal(runtime.live(), false);
  await runtime.stop();
  assert.match(runtime.status().coverage, /interrupted/);
  assert.match(runtime.status().problem!, /capacity/);
  assert.deepEqual(b.state!.messages, {});
  assert.equal(accounts.bindingSnapshot(bot.id).lock, undefined);
});

test("acknowledged button receives ephemeral failure when native access disappears", async t => {
  const { events, publish, dispatch, b, bodies } = await fixture(t);
  events.request = async path => path.endsWith("/messages") ? { id: "32", channel_id: "20", author: bot } : channel;
  await publish();
  const reply = b.state!.replies.call;
  assert.ok(reply.provider === "discord" && reply.status === "published");
  const notified = deferred<void>();
  events.request = async path => {
    if (path === "/webhooks/11/" + secrets) notified.resolve();
    else throw new DiscordError(false, 403);
  };
  dispatch("INTERACTION_CREATE", { type: 3, id: "51", application_id: "11", channel_id: "20", user: author, token: secrets,
    message: { id: "32", channel_id: "20", author: bot }, authorizing_integration_owners: { 0: "0" },
    data: { component_type: 2, custom_id: discordButtonId(reply, 0, 0) } });
  await notified.promise;
  assert.deepEqual(bodies[1], { type: 6 });
  assert.equal((bodies[2] as { flags: number }).flags, 64);
  assert.deepEqual(b.state!.messages, {});
});
