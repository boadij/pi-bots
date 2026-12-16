import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deliver, isPassiveDelivery } from "../extensions/core/delivery.ts";
import { Inbox } from "../extensions/core/inbox.ts";
import { fileArtifact, isSlackRecord } from "../extensions/core/model.ts";
import { replyTransaction } from "../extensions/core/publication.ts";
import { SessionCoordinator, type SessionRuntime } from "../extensions/core/session.ts";
import { slackConfig, type SlackSnapshot } from "../extensions/slack/accounts.ts";
import { slackButtonId } from "../extensions/slack/model.ts";
import { SlackRuntime } from "../extensions/slack/runtime.ts";
import { SlackClient, SlackError, type SlackEnvelope } from "../extensions/slack/slack.ts";

const ts = "1780000000.000001", later = "1780000000.000002";
const message = { type: "message", channel: "C1", user: "U2", text: "<@U1> hi", ts };
const event = (event: object, event_id = "Ev1") => ({ type: "event_callback", event, api_app_id: "A1", team_id: "T1", event_id });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, extraChannels: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "slack-runtime-"));
  const file = join(dir, "session.jsonl"), id = "session";
  const inbox = new Inbox(dir, id, file);
  const ctx = { cwd: dir, isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => id, getSessionFile: () => file } } as ExtensionContext;
  const sent: string[] = [];
  const coordinator = new SessionCoordinator({ sendUserMessage(text: string) { sent.push(text); } } as never, () => dir, () => { throw new Error(); });
  t.mock.method(coordinator, "status", () => {});
  const b: SessionRuntime = { id, file, ctx, inbox, coordinator, life: new AbortController(), holds: new Map(),
    blocked: false, telegram: {}, github: {} as never };
  t.after(async () => { clearTimeout(b.pumpTimer); await b.slack?.stop(); await b.writer?.close(); await rm(dir, { recursive: true, force: true }); });
  coordinator.current = b;
  const identity = { teamId: "T1", appId: "A1", userId: "U1", botId: "B1", name: "bot" };
  const snapshot: SlackSnapshot = { ...identity, generation: randomUUID(),
    reservation: { sessionId: id, sessionFile: file, assignmentId: randomUUID() },
    configuration: { revision: randomUUID(), policy: { operatorId: "U2", senderIds: [],
      channels: [{ channelId: "C1", mode: "addressed" }, { channelId: "C2", mode: "all" }, { channelId: "D1", mode: "addressed" },
        ...extraChannels.map(channelId => ({ channelId, mode: "addressed" as const }))],
      writesEnabled: true, uploadsEnabled: true, activityEnabled: true } } };
  assert.ok(await coordinator.commit(b, { ...coordinator.sessionHistory(b), slack: { active: true, config: slackConfig(snapshot) } }));
  let socket!: Parameters<SlackClient["socket"]>[0];
  const bot = new SlackClient("fixture");
  const calls: string[] = [], statuses: unknown[] = [];
  const processing = deferred(), reacted = deferred();
  const control = { member: (_channel: string) => true, current: true, failDownload: false, uncertain: false, closed: 0, botUser: false };
  bot.socket = async options => { options.fence(); assert.equal(options.appId, "A1"); socket = options; return { async stop() {} }; };
  bot.request = async (method, options) => {
    options.fence();
    if (options.beforeSubmit) await options.beforeSubmit();
    options.fence();
    calls.push(method);
    const body = options.body!;
    switch (method) {
      case "users.info": return { user: { id: body.user, team_id: "T1", deleted: false, is_bot: control.botUser, is_app_user: false } };
      case "conversations.info": {
        return { channel: { id: body.channel, is_archived: false, is_member: control.member(String(body.channel)), is_channel: true, is_shared: false,
          is_im: body.channel === "D1", user: "U2", is_mpim: false } };
      }
      case "reactions.add": {
        assert.deepEqual(body, { channel: "D1", timestamp: ts, name: "eyes" });
        reacted.resolve();
        throw new SlackError(false, "already_reacted");
      }
      case "files.info": return { file: { id: body.file, size: 2, name: "test.txt" } };
      case "assistant.threads.setStatus": statuses.push(body); processing.resolve(); return {};
      case "chat.postMessage": {
        if (control.uncertain) throw new SlackError(true);
        return { channel: body.channel, ts: later, message: { ts: later, bot_id: "B1", thread_ts: body.thread_ts } };
      }
      default: throw new Error(method);
    }
  };
  let wake = deferred(), problem = deferred();
  async function start() {
    const runtime = new SlackRuntime(b, { accounts: { bindingSnapshot: () => snapshot, async open() {
      return { identity, bot, app: bot, async enroll() { throw new Error("Unexpected enrollment"); }, fence: () => control.current, async close() { control.closed++; },
        async download({ name }, _, authority) {
          authority.fence();
          if (control.failDownload) throw new SlackError();
          const bytes = Buffer.from("ok");
          return { bytes, artifact: fileArtifact(bytes, name) };
        } };
    } }, wakeDelivery() { if (Object.keys(b.state!.messages).length) wake.resolve(); },
    changed() { if (runtime.status().problem) problem.resolve(); } });
    b.slack = runtime;
    await runtime.start();
    assert.ok(runtime.status().ready);
    return runtime;
  }
  const runtime = await start();
  const dispatch = async (body: SlackEnvelope["body"], ack = async () => {}) => socket.dispatch({
    type: body.type === "block_actions" ? "interactive" : "events_api", envelope_id: "env", body, ack });
  const send = async (id: string, buttons?: string[][]) => (await runtime.publish(replyTransaction(coordinator, ctx, id, "slack"),
    ctx, id, { destination: "slack:T1:A1:C1", body: "choose", buttons })).structuredContent;
  return { runtime, b, sent, inbox, start, calls, control, dispatch, statuses, processing, send, reacted,
    async received() { await wake.promise; wake = deferred(); },
    async deferred() { await problem.promise; problem = deferred(); } };
}

test("durable token-free stage precedes ACK and file acquisition; recovery deduplicates native messages", async t => {
  const f = await fixture(t);
  f.control.failDownload = true;
  const body = event({ ...message, files: [{ id: "F1", url_private: "private-capability" }] });
  let ack = false;
  await f.dispatch(body, async () => {
    const state = await f.inbox.peekState();
    assert.equal(Object.keys(state!.slackStages!).length, 1);
    assert.equal(JSON.stringify(state).includes("private-capability"), false);
    assert.deepEqual(f.calls, []);
    ack = true;
  });
  assert.ok(ack);
  await f.deferred();
  await f.runtime.stop();
  f.control.failDownload = false;
  f.b.state = await f.inbox.loadState();
  await f.start();
  await f.received();
  await f.dispatch(body);
  await f.dispatch({ ...body, event_id: "Ev2" });
  const state = await f.inbox.peekState();
  assert.deepEqual(state?.slackStages, {});
  const [record] = Object.values(state!.messages);
  assert.ok(isSlackRecord(record) && record.source.kind === "message");
  assert.equal(record.source.attachments?.[0].status, "available");
  assert.equal(f.calls.filter(c => c === "files.info").length, 2);
});

test("addressing rejects lookalikes, wrong workspace, self, DM and addressed peers; all peers remain passive", async t => {
  const f = await fixture(t);
  for (const body of [event({ ...message, text: "<@U10>" }), event({ ...message, user: "U1" }),
    event({ ...message, blocks: [{ type: "rich_text", elements: [{ type: "text", text: message.text }] }] }),
    { ...event(message), team_id: "T2" }, event({ ...message, bot_id: "B2" }), event({ ...message, channel: "D1", bot_id: "B2" }),
    event({ ...message, channel: "C2", bot_id: "B1" }), event({ ...message, channel: "D1", user: "U3" }),
    event({ ...message, ts: later, thread_ts: ts, text: "untrusted thread" })]) await f.dispatch(body);
  assert.deepEqual(f.calls, []);
  await f.dispatch(event({ ...message, channel: "C2", bot_profile: { id: "B2", app_id: "A2" } }));
  await f.received();
  assert.ok(isPassiveDelivery(Object.values(f.b.state!.messages)[0]));
});

test("queued Slack access failures hold only that channel and retry on the next wake", async t => {
  const f = await fixture(t);
  await f.dispatch(event(message));
  await f.received();
  f.control.member = () => { throw new SlackError(); };
  await deliver(f.b);
  assert.equal(f.b.pumpTimer, undefined);
  assert.equal(f.b.holds.size, 1);
  assert.deepEqual(f.sent, []);
  f.control.member = () => { f.control.current = false; return true; };
  await deliver(f.b);
  assert.deepEqual(f.sent, []);
  f.control.current = true;
  f.control.member = channel => channel !== "C1";
  await f.dispatch(event({ ...message, channel: "C2", text: "unaffected" }, "Ev2"));
  await f.received();
  await deliver(f.b);
  clearTimeout(f.b.pumpTimer);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /unaffected/);
  const records = Object.values((await f.inbox.peekState())!.messages);
  assert.deepEqual(records.map(r => r.status), ["pending", "dispatching"]);
});

test("queued access shares one deadline and yields finite sweeps past denied Slack channels", async t => {
  const channels = ["C1", "C2", "C3", "C4", "C5", "C6"];
  const f = await fixture(t, channels.slice(2));
  for (const channel of channels) {
    await f.dispatch(event({ ...message, channel, text: message.text + channel }, "Ev" + channel));
    await f.received();
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const checked: string[] = [];
  f.control.member = channel => {
    checked.push(channel);
    if (channel === "C2") deadline.abort();
    return false;
  };
  await deliver(f.b);
  timeout.mock.restore();
  assert.deepEqual(checked, channels.slice(0, 2));
  const resume = async () => {
    assert.ok(f.b.pumpTimer);
    t.mock.timers.tick(0);
    await f.b.coordinator.serialized(async () => {});
  };
  await resume();
  assert.deepEqual(checked, channels);
  assert.equal(f.b.pumpTimer, undefined);
  assert.deepEqual(f.sent, []);
  checked.length = 0;
  f.control.member = channel => { checked.push(channel); return channel === "C6"; };
  await deliver(f.b);
  assert.deepEqual(checked, channels.slice(0, 4));
  await resume();
  assert.deepEqual(checked, channels);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /hiC6/);
});

test("publication rejects access lost between preflight and native submission", async t => {
  const f = await fixture(t);
  let checks = 0;
  f.control.member = () => ++checks === 1;
  assert.deepEqual(await f.send("removed"), { status: "failed", reason: "destination_rejected" });
  assert.equal(f.calls.includes("chat.postMessage"), false);
  assert.equal(f.b.state!.replies.removed.status, "failed");
});

test("verified published buttons and reactions use stored context; ambiguous writes never replay", async t => {
  const f = await fixture(t);
  assert.equal((await f.send("choice", [["Yes"]])).status, "published");
  const reply = f.b.state!.replies.choice;
  assert.ok(reply.provider === "slack");
  const action = { type: "block_actions", team: { id: "T1" }, api_app_id: "A1", channel: { id: "C1" }, user: { id: "U2" },
    message: { ts: later, bot_id: "B1", text: "forged" }, container: { type: "message", message_ts: later, channel_id: "C1" },
    actions: [{ type: "button", action_id: slackButtonId(reply, 0, 0), action_ts: "1780000001.000001" }] };
  await f.dispatch({ ...action, message: { ...action.message, bot_id: "B2" } });
  assert.equal(Object.keys(f.b.state!.slackStages ?? {}).length, 0);
  await f.dispatch(action);
  await f.received();
  await f.dispatch(action);
  await f.dispatch(event({ type: "reaction_added", item: { type: "message", channel: "C1", ts: later }, user: "U2", reaction: "ok" }));
  await f.received();
  const records = Object.values(f.b.state!.messages);
  assert.deepEqual(await Promise.all(records.map(r => f.inbox.readArtifact(r))), ["Yes", "add ok"]);
  f.control.uncertain = true;
  assert.equal((await f.send("lost")).status, "uncertain");
  assert.equal((await f.send("lost")).status, "uncertain");
  assert.equal(f.calls.filter(c => c === "chat.postMessage").length, 2);
});

test("only delivered execution sets status on its exact root; stop clears and fences late callbacks", async t => {
  const f = await fixture(t);
  await f.dispatch(event(message));
  await f.received();
  await f.dispatch(event({ ...message, ts: later, thread_ts: ts, text: "next" }, "Ev2"));
  await f.received();
  const record = Object.values(f.b.state!.messages)[1];
  assert.ok(isSlackRecord(record));
  f.runtime.executing(true);
  f.runtime.activity(record);
  assert.deepEqual(f.statuses, []);
  record.status = "delivered";
  f.runtime.activity(record);
  await f.processing.promise;
  await f.runtime.stop();
  assert.deepEqual(f.statuses, ["is processing…", ""].map(status => ({ channel_id: "C1", thread_ts: ts, status })));
  assert.equal(f.control.closed, 1);
  await assert.rejects(f.dispatch(event(message)));
});

test("DM actor requires native human proof; durable receipt feedback treats an existing reaction as applied", async t => {
  const f = await fixture(t);
  const dm = { ...message, channel: "D1", text: "hello" };
  f.control.botUser = true;
  const discarded = deferred();
  const discard = f.inbox.discardSlack.bind(f.inbox);
  t.mock.method(f.inbox, "discardSlack", async (...args: Parameters<typeof discard>) => {
    await discard(...args);
    discarded.resolve();
  });
  await f.dispatch(event(dm));
  await discarded.promise;
  assert.deepEqual(f.b.state!.messages, {});
  f.control.botUser = false;
  await f.dispatch(event(dm, "Ev2"));
  await f.received();
  const record = Object.values(f.b.state!.messages)[0];
  assert.ok(isSlackRecord(record));
  const saved = deferred();
  const patch = f.b.coordinator.patchRecord.bind(f.b.coordinator);
  t.mock.method(f.b.coordinator, "patchRecord", async (...args: Parameters<typeof patch>) => {
    const result = await patch(...args);
    saved.resolve();
    return result;
  });
  assert.ok(await patch(f.b, { ...record, status: "delivered", feedback: { status: "pending" } }));
  f.runtime.wakeFeedback();
  await f.reacted.promise;
  await saved.promise;
  const confirmed = (await f.inbox.peekState())!.messages[record.messageId];
  assert.ok(isSlackRecord(confirmed) && confirmed.feedback?.status === "applied");
});

test("durability failure cannot acknowledge a candidate", async t => {
  const f = await fixture(t);
  let acknowledged = false;
  t.mock.method(f.inbox, "stageSlack", async () => { throw new Error("storage"); });
  await assert.rejects(f.dispatch(event(message), async () => { acknowledged = true; }), /storage/);
  assert.equal(acknowledged, false);
  assert.deepEqual(f.calls, []);
});

test("lost operation authority prevents ACK, publication and feedback", async t => {
  const f = await fixture(t);
  f.control.current = false;
  await assert.rejects(f.dispatch(event(message), async () => assert.fail()));
  assert.equal((await f.send("revoked")).status, "failed");
  f.runtime.wakeFeedback();
  assert.deepEqual(f.calls, []);
});
