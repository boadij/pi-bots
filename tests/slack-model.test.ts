import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { digest, fileArtifact } from "../extensions/core/model.ts";
import {
  authorizedSlackIntent, classifySlackSender, isSlackAccount, isSlackAccountKey, isSlackConfig, matchesSlackDelivery,
  parseSlackReference, resolveSlackDestination, slackAccountKey, slackButtonId, slackEnvelope, slackEventId, slackFiles,
  slackPublication, slackReference, slackReplyTarget, validateSlackBinding, validateSlackRecord, validSlackReply, validSlackSource,
  type SlackConfig, type SlackRecord, type SlackReply, type SlackSource,
} from "../extensions/slack/model.ts";

const identity = { teamId: "T1", appId: "A1", userId: "U1", botId: "B1" };
const config: SlackConfig = { ...identity, operatorId: "U2", senderIds: ["W3"], channels: [
  { channelId: "D1", mode: "addressed" }, { channelId: "C1", mode: "addressed" }, { channelId: "G1", mode: "all" }],
  writesEnabled: true, uploadsEnabled: false, activityEnabled: false,
  assignmentId: randomUUID(), credentialGeneration: randomUUID(), policyRevision: randomUUID() };
const target = { teamId: "T1", appId: "A1", channelId: "C1", ts: "1780000000.000002", threadTs: "1780000000.000001" };
const origin = { provider: "slack", assignmentId: config.assignmentId, policyRevision: config.policyRevision,
  target, senderId: "U2", senderBot: false } as const;
const message: SlackSource = { ...origin, kind: "message", addressed: true, eventId: "Ev01", id: "slack:T1-A1:Ev01" };
const now = new Date().toISOString();
const reply: SlackReply = { provider: "slack", id: "call/1", target: slackReplyTarget(target), assignmentId: config.assignmentId,
  status: "published", result: target, bodyDigest: digest("Choose"), bodyStored: true, buttons: [["Yes", "No"]],
  startedAt: now, publishedAt: now };

test("Slack account paths and durable bindings use qualified native IDs and no credentials", () => {
  assert.equal(slackAccountKey(identity), "T1-A1");
  assert.ok(isSlackAccountKey("T1-A1"));
  for (const key of ["T1-A1/..", "T1-A1-", "T1-a1", "T1:A1", "T1-B1", "T1-A1\0"]) assert.ok(!isSlackAccountKey(key));
  assert.throws(() => slackAccountKey({ ...identity, appId: "A1/.." }));
  assert.ok(isSlackAccount({ ...identity, name: "Bot" }));
  assert.ok(!isSlackAccount({ ...identity, name: "Bot", appToken: "unexpected" }));
  validateSlackBinding({ active: true, config });
  for (const invalid of [{ credentialGeneration: "" }, { assignmentId: 1 }, { policyRevision: "bad" }, { botToken: "unexpected" },
    { operatorId: "U1" }, { senderIds: ["U1"] }, { channels: [...config.channels, config.channels[0]] },
    { channels: [{ channelId: "D1", mode: "all" }] }]) assert.ok(!isSlackConfig({ ...config, ...invalid }));
  assert.throws(() => validateSlackBinding({ active: true, config, token: "unexpected" }));
});

test("Slack actor classification needs affirmative human evidence and rejects self, ambiguous and service actors", () => {
  const user = { id: "U2", team_id: "T1", is_bot: false, is_app_user: false, deleted: false };
  const event = { user: "U2" };
  assert.deepEqual(classifySlackSender(event, identity, user), { senderId: "U2", senderBot: false });
  for (const invalid of [undefined, {}, { is_bot: true }, { is_app_user: true }, { deleted: true }, { id: "U3" }, { team_id: "T2" }]) {
    assert.equal(classifySlackSender(event, identity, invalid && Object.keys(invalid).length ? { ...user, ...invalid } : invalid), undefined);
  }
  for (const extra of [{ user: "U1" }, { bot_id: "B1" }, { app_id: "A1" }, { subtype: "bot_message" },
    { subtype: "message_changed" }, { bot_profile: {} }, { bot_id: "B2", bot_profile: { id: "B1" } }]) {
    assert.equal(classifySlackSender({ ...event, ...extra }, identity, user), undefined);
  }
  for (const extra of [{ bot_id: "B2" }, { bot_profile: { id: "B2", app_id: "A2" } }]) {
    assert.deepEqual(classifySlackSender({ ...event, ...extra }, identity, user), { senderId: "B2", senderBot: true });
  }
});

test("operator IM, addressed humans and passive peers have distinct exact grants", () => {
  const dm = { ...message, target: { ...target, channelId: "D1" }, addressed: false };
  assert.ok(matchesSlackDelivery(dm, config));
  assert.ok(!matchesSlackDelivery({ ...dm, senderId: "W3" }, config));
  assert.ok(!matchesSlackDelivery({ ...dm, senderId: "B2", senderBot: true }, config));
  assert.ok(matchesSlackDelivery({ ...message, senderId: "W3" }, config));
  for (const change of [{ addressed: false }, { senderId: "U9" }, { assignmentId: randomUUID() },
    { target: { ...target, appId: "A2" } }, { target: { ...target, teamId: "T2" } }, { target: { ...target, channelId: "D2" } }]) {
    assert.ok(!matchesSlackDelivery({ ...message, ...change }, config));
  }
  const peer = { ...message, senderId: "B2", senderBot: true };
  assert.ok(!matchesSlackDelivery(peer, config));
  const passive = { ...peer, target: { ...target, channelId: "G1" } };
  assert.ok(matchesSlackDelivery(passive, config));
  assert.ok(!matchesSlackDelivery({ ...passive, senderId: "B1" }, config));
  assert.match(slackEnvelope(passive, "1", "hi", "body"), /passive peer context/);
});

test("exact Slack destinations preserve thread roots, not child timestamps or prior assignments", () => {
  const ref = "slack:T1:A1:C1:1780000000.000001";
  assert.equal(slackReference(slackReplyTarget(target)), ref);
  assert.equal(slackReference(slackReplyTarget({ ...target, threadTs: undefined })), "slack:T1:A1:C1:" + target.ts);
  for (const invalid of [ref + ":", ref + "0", ref.slice(0, -1), "slack:T1:A1:C1:", "slack:T1:A1:C1:1e9"]) {
    assert.equal(parseSlackReference(invalid), undefined);
  }
  const state = { slack: { config, active: true }, messages: {}, replies: { [reply.id]: reply } };
  assert.ok(authorizedSlackIntent(state, reply));
  assert.ok(!authorizedSlackIntent(state, { ...reply, fileId: "F1" }));
  assert.deepEqual(resolveSlackDestination(state, ref), reply.target);
  assert.equal(resolveSlackDestination(state, "slack:T1:A1:C1:" + target.ts), undefined);
  assert.equal(resolveSlackDestination({ ...state, replies: {} }, ref), undefined);
  assert.equal(resolveSlackDestination({ ...state, slack: { active: true, config: { ...config, assignmentId: randomUUID() } } }, ref), undefined);
  assert.ok(validSlackReply(reply, reply.id));
  for (const result of [{ ...target, ts: Number(target.ts) }, { ...target, ts: target.threadTs }, { ...target, threadTs: undefined },
    { ...target, appId: "A2" }]) assert.ok(!validSlackReply({ ...reply, result }, reply.id));
});

test("Slack file confirmations match allocation and destination without creating message or thread evidence", () => {
  const result = { ...reply.target, fileId: "F1" };
  const attachment = { artifact: fileArtifact(Buffer.from("hi"), "file.txt") };
  const file: SlackReply = { ...reply, buttons: undefined, attachment, fileId: "F1", result };
  assert.ok(validSlackReply(file, file.id));
  const { result: _result, publishedAt: _publishedAt, ...intent } = file;
  for (const status of ["publishing", "failed", "uncertain"]) {
    assert.ok(validSlackReply({ ...intent, status, fileId: undefined }, file.id));
    assert.ok(validSlackReply({ ...intent, status }, file.id));
    assert.ok(!validSlackReply({ ...intent, status, attachment: undefined }, file.id));
    assert.ok(!validSlackReply({ ...intent, status, fileId: undefined, buttons: [["Yes"]] }, file.id));
  }
  for (const change of [{ attachment: undefined }, { fileId: undefined, result: target }, { fileId: undefined, result: reply.target },
    { fileId: undefined }, { fileId: "F2" }, { buttons: [["Yes"]] }, { result: target },
    { result: { ...result, ts: target.ts } }, { result: { ...result, threadTs: undefined } }, { result: { ...result, channelId: "G1" } }]) {
    assert.ok(!validSlackReply({ ...file, ...change }, file.id));
  }
  const state = { slack: { config, active: true }, messages: {}, replies: { [file.id]: file } };
  assert.equal(slackPublication(state, target, file.assignmentId), undefined);
  assert.equal(resolveSlackDestination(state, slackReference(file.target)), undefined);
});

test("Slack inbox records retain only validated native event and attachment evidence", () => {
  const artifact = fileArtifact(Buffer.from("hi"), "file.txt");
  const attachment = { id: "F1", name: "file.txt", size: 2, status: "available" as const, artifact };
  assert.equal(slackEventId({ kind: "message", target, eventId: "Ev01" }), message.id);
  const source = { ...message, attachments: [attachment] };
  assert.ok(validSlackSource(source, source.id));
  assert.deepEqual(slackFiles(source), [artifact]);
  for (const invalid of [{ eventId: "Ev02" }, { senderBot: true }, { token: "unexpected" }, { attachments: [attachment, attachment] },
    { attachments: [{ ...attachment, size: 3 }] }, { attachments: [{ ...attachment, url: "unexpected" }] }]) {
    assert.ok(!validSlackSource({ ...source, ...invalid }, source.id));
  }
  const record: SlackRecord = { messageId: source.id, deliveryId: "delivery", artifactPath: "body", fileName: "body",
    source, contentDigest: digest("hello"), status: "pending", receivedAt: now };
  const state = { slack: { active: true, config }, messages: { [source.id]: record }, replies: {} };
  assert.deepEqual(resolveSlackDestination(state, slackReference(target)), reply.target);
  assert.throws(() => validateSlackRecord({ ...record, feedback: { status: "pending" } }, source, state));
  const reaction: SlackSource = { ...origin, kind: "reaction", eventId: "Ev02", id: "slack:T1-A1:Ev02", emoji: "wave",
    transition: "add", reference: { digest: record.contentDigest } };
  assert.ok(validSlackSource(reaction, reaction.id));
  validateSlackRecord({ ...record, source: reaction }, reaction, state);
  assert.throws(() => validateSlackRecord({ ...record, source: reaction }, reaction, { ...state, messages: {} }));
});

test("button selections bind the human, exact publication, action and original label", () => {
  const source: SlackSource = { ...origin, id: "", kind: "interaction", actionTs: "1780000001.000010",
    actionId: slackButtonId(reply, 0, 1), reference: { digest: reply.bodyDigest } };
  source.id = slackEventId({ kind: "interaction", target, actionId: source.actionId, actionTs: source.actionTs, senderId: source.senderId });
  assert.equal(source.id, slackEventId(source));
  assert.ok(validSlackSource(source, source.id));
  assert.ok(!validSlackSource({ ...source, senderBot: true, senderId: "B2" }, source.id));
  assert.ok(!validSlackSource({ ...source, actionTs: "1780000001.000011" }, source.id));
  const state = { messages: {}, replies: { [reply.id]: reply } };
  const record = { source, contentDigest: digest("No") };
  validateSlackRecord(record, source, state);
  assert.throws(() => validateSlackRecord({ ...record, contentDigest: digest("Yes") }, source, state));
  assert.throws(() => validateSlackRecord(record, source, { ...state, replies: {} }));
  assert.throws(() => slackEnvelope(source, "1", "No", "body", "changed"));
});
