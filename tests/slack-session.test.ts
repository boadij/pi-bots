import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionCoordinator, type SessionRuntime } from "../extensions/core/session.ts";
import { hasSlack } from "../extensions/core/model.ts";
import { SlackAccounts } from "../extensions/slack/accounts.ts";
import { slackEventId } from "../extensions/slack/model.ts";
import { SlackClient, SlackError } from "../extensions/slack/slack.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, realReceiver = false) {
  const dir = mkdtempSync(join(tmpdir(), "pi-bots-slack-session-"));
  const accounts = new SlackAccounts(dir);
  const snapshot = () => accounts.bindingSnapshot("T1-A1");
  const native = { user: { id: "U2", team_id: "T1", deleted: false, is_bot: false, is_app_user: false },
    channel: { id: "C1", name: "public", is_member: true, is_private: false, is_archived: false, is_shared: false,
      is_im: false, is_mpim: false, is_channel: true }, beforeInfo: async () => {} };
  t.mock.method(SlackClient.prototype, "request", async (method: string, options: { body?: { channel?: string } }) => {
    switch (method) {
      case "auth.test": return { team_id: "T1", bot_id: "B1", user_id: "U1" };
      case "bots.info": return { bot: { id: "B1", app_id: "A1", user_id: "U1", deleted: false, name: "Orbit" } };
      case "users.info": return { user: native.user };
      case "conversations.info":
        if (options.body?.channel !== "D1") { await native.beforeInfo(); return { channel: native.channel }; }
        return { channel: { id: "D1", is_im: true, is_archived: false, user: "U2" } };
      default: throw new Error("Unexpected request");
    }
  });
  let socket!: Parameters<SlackClient["socket"]>[0];
  t.mock.method(SlackClient.prototype, "socket", async (options: typeof socket) => { socket = options; return { async stop() {} }; });
  let file: string | undefined;
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "one", getSessionFile: () => file },
    ui: { notify() {}, setStatus() {} } } as unknown as SessionRuntime["ctx"];
  const starts: (string | undefined)[] = [];
  let drain = Promise.resolve();
  class Receiver {
    closing = false;
    live() { return !this.closing; }
    status() { return { ready: this.live(), problem: undefined, coverage: "" }; }
    async deliveryAccess() { return false; }
    executing() {}
    activity() {}
    wakeFeedback() {}
    publish(): never { throw new Error("Unexpected publication"); }
    async start() { starts.push(snapshot().reservation?.sessionFile); }
    stop() { this.closing = true; return drain; }
  }
  const coordinator = new SessionCoordinator({} as never, () => dir, () => ({} as never), undefined, realReceiver ? undefined : Receiver);
  t.after(async () => {
    await coordinator.shutdown(ctx);
    rmSync(dir, { recursive: true, force: true });
  });
  await accounts.importTokens("xoxb-fixture", "xapp-fixture", {});
  await accounts.claimBinding(snapshot(), { sessionId: "one" }, { operatorId: "U2", channels: [{ channelId: "D1", mode: "addressed" }],
    senderIds: [], writesEnabled: true, uploadsEnabled: false, activityEnabled: false });
  await coordinator.start(ctx);
  const b = coordinator.current!;
  const controls = coordinator.slackControls(b, b.life.signal);
  await controls.apply(snapshot(), true);
  assert.equal(b.slack, undefined);
  file = join(dir, "one.jsonl");
  assert.ok(await coordinator.serialized(() => coordinator.commit(b, { ...b.state! })));
  await b.slackOpening;
  if (!realReceiver) assert.deepEqual(starts, [file]);
  const invite = async (inner = {}, outer = {}, ack = async () => {}) => socket.dispatch({ type: "events_api", envelope_id: "env", ack,
    body: { type: "event_callback", api_app_id: "A1", team_id: "T1", event_id: "Ev1", event: {
      type: "member_joined_channel", team: "T1", user: "U1", inviter: "U2", channel: "C1", channel_type: "C",
      event_ts: (Date.now() / 1000).toFixed(6), ...inner }, ...outer } });
  return { b, ctx, coordinator, accounts, controls, starts, snapshot, file, native, invite, delayStop() {
    const stopping = deferred();
    drain = stopping.promise;
    return stopping.resolve;
  } };
}

test("verified operator invitation grants addressed access once on the same live receiver", async t => {
  const { b, invite, snapshot } = await fixture(t, true);
  const receiver = b.slack;
  const before = snapshot().configuration.policy!;
  await invite();
  const saved = snapshot().configuration;
  assert.deepEqual(saved.policy, { ...before, channels: [...before.channels, { channelId: "C1", mode: "addressed" }] });
  assert.equal((await b.inbox.peekState())?.slack?.config.policyRevision, saved.revision);
  await invite();
  await invite({}, { event_id: "Ev2" });
  assert.deepEqual(snapshot().configuration, saved);
  assert.equal(b.slack, receiver);
  assert.ok(receiver?.live());
});

test("membership, unrelated invitations and unverified users or public visibility grant nothing", async t => {
  const { invite, snapshot, native } = await fixture(t, true);
  const before = snapshot().configuration;
  for (const outer of [{ api_app_id: "A2" }, { team_id: "T2" }, { event_id: "" }, { is_ext_shared_channel: true }]) await invite({}, outer);
  for (const inner of [{ inviter: undefined }, { inviter: "U3" }, { team: "T2" }, { user: "U3" }, { event_ts: "1000000000.000000" }]) await invite(inner);
  native.user.is_bot = true;
  await invite();
  native.user.is_bot = false;
  native.user.team_id = "T2";
  await invite();
  native.user.team_id = "T1";
  for (const flag of ["is_member", "is_private", "is_shared", "is_archived"] as const) {
    native.channel[flag] = !native.channel[flag];
    await invite();
    native.channel[flag] = !native.channel[flag];
  }
  assert.deepEqual(snapshot().configuration, before);
});

test("transient invitation checks withhold ACK without disconnecting; invalid and durable outcomes ACK", async t => {
  const { b, invite, native, snapshot } = await fixture(t, true);
  const before = snapshot().configuration;
  let acknowledgments = 0;
  const ack = async () => { acknowledgments++; };
  native.beforeInfo = async () => { throw new SlackError(false, "ratelimited", 429); };
  await invite({}, {}, ack);
  assert.equal(acknowledgments, 0);
  assert.deepEqual(snapshot().configuration, before);
  assert.ok(b.slack?.live());
  await invite({ inviter: "U3" }, {}, ack);
  await invite({ event_ts: "1000000000.000000" }, {}, ack);
  native.beforeInfo = async () => { throw new SlackError(false, "channel_not_found"); };
  await invite({}, {}, ack);
  assert.equal(acknowledgments, 3);
  native.beforeInfo = async () => {};
  await invite({}, {}, async () => {
    assert.notEqual(snapshot().configuration.revision, before.revision);
    assert.equal((await b.inbox.peekState())?.slack?.config.policyRevision, snapshot().configuration.revision);
    await ack();
  });
  assert.equal(acknowledgments, 4);
});

test("invitation does not discard staged work or change an existing all-messages grant", async t => {
  const { b, accounts, controls, invite, snapshot } = await fixture(t, true);
  const before = snapshot();
  await stage(b);
  await invite({}, {}, async () => assert.fail("pending stages prevent enrollment and ACK"));
  assert.deepEqual(snapshot().configuration, before.configuration);
  assert.deepEqual((await b.inbox.peekState())?.slackStages, b.state?.slackStages);
  const policy = before.configuration.policy!;
  const revised = await accounts.savePolicy(before, { ...policy, channels: [...policy.channels, { channelId: "C1", mode: "all" }] });
  await controls.apply(revised, true);
  await b.slackOpening;
  await invite();
  assert.deepEqual(snapshot().configuration, revised.configuration);
});

test("interrupted invitation commit leaves mismatched session fenced until explicit resume", async t => {
  const { b, snapshot, invite } = await fixture(t, true);
  const before = snapshot().configuration;
  t.mock.method(b.inbox, "saveState", async () => { throw new Error("storage unavailable"); });
  await assert.rejects(async () => invite());
  assert.notEqual(snapshot().configuration.revision, before.revision);
  assert.equal((await b.inbox.peekState())?.slack?.config.policyRevision, before.revision);
  assert.ok(b.blocked);
  assert.ok(!b.slack?.live());
});

test("invitation cannot overwrite policy revised during native checks", async t => {
  const { b, accounts, invite, snapshot, native } = await fixture(t, true);
  const before = snapshot();
  native.beforeInfo = async () => {
    await accounts.savePolicy(before, { ...before.configuration.policy!, writesEnabled: false });
  };
  await assert.rejects(async () => invite());
  assert.equal(snapshot().configuration.policy!.writesEnabled, false);
  assert.deepEqual(snapshot().configuration.policy!.channels, before.configuration.policy!.channels);
  assert.equal((await b.inbox.peekState())?.slack?.config.policyRevision, before.configuration.revision);
});

async function stage(b: SessionRuntime, eventId = "Ev1") {
  assert.ok(hasSlack(b.state));
  const { teamId, appId, assignmentId, policyRevision, credentialGeneration } = b.state.slack.config;
  const event = { target: { teamId, appId, channelId: "D1", ts: "1700000000.000001" }, kind: "message" as const, eventId };
  const item = { ...event, assignmentId, policyRevision, credentialGeneration, id: slackEventId(event),
    actor: { user: "U2" }, body: "note", addressed: true };
  assert.equal(await b.inbox.stageSlack(b.state, item, () => true), "staged");
  return { [item.id]: item };
}

test("Slack retains staged work across pause and recovery, not revised policy, credentials or disconnect", async t => {
  const { b, ctx, coordinator, accounts, controls, snapshot } = await fixture(t);
  const stages = await stage(b);
  await coordinator.pauseBinding(b, undefined, "slack");
  await coordinator.start(ctx);
  const restored = coordinator.current!;
  assert.equal(restored.state?.slack?.active, false);
  assert.equal(restored.slack, undefined);
  await assert.rejects(controls.resume());
  const current = coordinator.slackControls(restored, restored.life.signal);
  await current.resume();
  await restored.slackOpening;
  assert.deepEqual((await restored.inbox.peekState())?.slackStages, stages);
  const old = snapshot();
  const revised = await accounts.savePolicy(old, { ...old.configuration.policy!, writesEnabled: false });
  await assert.rejects(current.apply(old, true));
  assert.deepEqual(restored.state?.slackStages, stages);
  await current.apply(revised, true);
  assert.equal(restored.state?.slackStages, undefined);
  await stage(restored);
  await accounts.importTokens("xoxb-new", "xapp-new", { replace: revised });
  await current.resume();
  assert.equal(restored.state?.slackStages, undefined);
  await stage(restored);
  await current.disconnect(snapshot());
  const saved = await restored.inbox.peekState();
  assert.equal(saved?.slack, undefined);
  assert.equal(saved?.slackStages, undefined);
  assert.equal(snapshot().reservation, undefined);
});

test("Slack attaches the first transcript and drains before restarting a revised binding", async t => {
  const { b, starts, file, controls, accounts, snapshot, delayStop } = await fixture(t);
  const revised = await accounts.savePolicy(snapshot(), { ...snapshot().configuration.policy!, writesEnabled: false });
  const release = delayStop();
  const receiver = b.slack!;
  b.slackExecution = new Set(["old"]);
  const applied = controls.apply(revised, true);
  assert.equal(b.slack, receiver);
  assert.equal(receiver.live(), false);
  assert.deepEqual(starts, [file]);
  release();
  await applied;
  await b.slackOpening;
  assert.notEqual(b.slack, receiver);
  assert.deepEqual(starts, [file, file]);
  assert.equal(b.slackExecution.size, 0);
});

test("Slack shutdown preserves the writer for final receipts until the retiring operation settles", async t => {
  const { b, ctx, coordinator, delayStop } = await fixture(t);
  const release = delayStop();
  const receiver = b.slack!;
  const stopped = coordinator.shutdown(ctx);
  assert.equal(receiver.live(), false);
  assert.equal(b.slack, receiver);
  assert.equal(coordinator.bound(b), true);
  release();
  await stopped;
  assert.equal(b.slack, undefined);
  assert.equal(coordinator.bound(b), false);
});

test("Slack does not revive stages across reassignment or release a displaced bot", async t => {
  const { b, file, accounts, controls, snapshot } = await fixture(t);
  await stage(b);
  const policy = snapshot().configuration.policy!;
  const moved = await accounts.claimBinding(snapshot(), { sessionId: "two" }, policy);
  await assert.rejects(controls.resume(), /moved/);
  const reclaimed = await accounts.claimBinding(moved, { sessionId: "one", sessionFile: file }, policy);
  await controls.apply(reclaimed, true);
  await b.slackOpening;
  assert.equal(b.state?.slackStages, undefined);
  await stage(b);
  const displaced = await accounts.claimBinding(snapshot(), { sessionId: "two" }, policy);
  await controls.disconnect(displaced);
  assert.equal(b.state?.slackStages, undefined);
  assert.deepEqual(snapshot().reservation, displaced.reservation);
});

test("Slack forgets a removed registration only after rechecking absence, preserving admitted history", async t => {
  const { b, accounts, controls, snapshot, delayStop } = await fixture(t);
  assert.ok(hasSlack(b.state));
  const [item] = Object.values(await stage(b));
  const { id, kind, eventId, assignmentId, policyRevision, target, addressed } = item;
  assert.equal(await b.inbox.acceptSlack(b.state, { provider: "slack", id, kind, eventId, assignmentId, policyRevision,
    target, addressed, senderId: "U2", senderBot: false }, item.body, undefined, () => true), "accepted");
  const staged = await stage(b, "Ev2");
  await assert.rejects(controls.disconnect(undefined), /assignment exists/);
  await accounts.release(snapshot());
  await assert.rejects(controls.disconnect(undefined), /registration/);
  await accounts.remove(snapshot());
  const release = delayStop();
  const pending = controls.disconnect(undefined);
  await accounts.importTokens("xoxb-returned", "xapp-returned", {});
  release();
  await assert.rejects(pending, /registration/);
  assert.deepEqual(b.state.slackStages, staged);
  await accounts.remove(snapshot());
  await controls.disconnect(undefined);
  const saved = await b.inbox.peekState();
  assert.equal(saved?.slack, undefined);
  assert.equal(saved?.slackStages, undefined);
  assert.ok(saved?.messages[id]);
});

test("A stale Slack session writer cannot release the assignment", async t => {
  const { b, coordinator, controls, snapshot } = await fixture(t);
  await coordinator.pauseBinding(b, undefined, "slack");
  await b.writer!.close();
  await assert.rejects(controls.disconnect(snapshot()));
  assert.equal(snapshot().reservation?.sessionId, "one");
});
