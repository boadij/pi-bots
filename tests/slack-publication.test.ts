import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Inbox } from "../extensions/core/inbox.ts";
import { digest, fileArtifact } from "../extensions/core/model.ts";
import { destinationProvider, replyTransaction } from "../extensions/core/publication.ts";
import { SessionCoordinator, type SessionRuntime } from "../extensions/core/session.ts";
import type { SlackConfig, SlackReply } from "../extensions/slack/model.ts";

const target = { teamId: "T1", appId: "A1", channelId: "C1" };
const message = { ...target, ts: "1780000000.000002" };
const fileResult = { ...target, fileId: "F1" };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "slack-publication-"));
  const file = join(dir, "session.jsonl"), id = "session";
  const inbox = new Inbox(dir, id, file);
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => id, getSessionFile: () => file } } as ExtensionContext;
  const coordinator = new SessionCoordinator({} as never, () => dir, () => { throw new Error(); });
  t.mock.method(coordinator, "status", () => {});
  const b: SessionRuntime = { id, file, ctx, inbox, coordinator, life: new AbortController(), holds: new Map(),
    blocked: false, telegram: {}, working: false, github: {} as never };
  t.after(async () => { await b.writer?.close(); await rm(dir, { recursive: true, force: true }); });
  coordinator.current = b;
  const config: SlackConfig = { teamId: "T1", appId: "A1", userId: "U1", botId: "B1", operatorId: "U2", senderIds: [],
    channels: [{ channelId: "C1", mode: "addressed" }], writesEnabled: true, uploadsEnabled: true, activityEnabled: false,
    assignmentId: randomUUID(), credentialGeneration: randomUUID(), policyRevision: randomUUID() };
  assert.ok(await coordinator.commit(b, { ...coordinator.sessionHistory(b), slack: { active: true, config } }));
  const provider = destinationProvider("slack:T1:A1:C1");
  assert.equal(provider, "slack");
  type Send = Parameters<ReturnType<typeof replyTransaction>["submitSlack"]>[4];
  const publish = async (call: string, upload: boolean, send: Send) => {
    const bytes = upload ? Buffer.from("file") : undefined;
    const intent: SlackReply = { provider, id: call, assignmentId: config.assignmentId, target, bodyStored: true,
      bodyDigest: digest("body"), startedAt: new Date().toISOString(), status: "publishing",
      ...(bytes && { attachment: { artifact: fileArtifact(bytes, "file.txt") } }) };
    const tx = replyTransaction(coordinator, ctx, call, provider);
    const prior = await tx.reserve(b, intent, () => {}, () => "verification_failed", "body", bytes);
    return (prior ?? await tx.submitSlack(b, intent, () => coordinator.bound(b), () => {}, send, () => undefined)).structuredContent;
  };
  return { publish, inbox };
}

test("Slack file allocation is durable before sharing and repeated calls return the original native receipt", async t => {
  const { publish, inbox } = await fixture(t);
  const result = await publish("upload", true, async allocated => {
    await allocated("F1");
    const pending = (await inbox.peekState())?.replies.upload;
    assert.ok(pending?.provider === "slack" && pending.status === "publishing" && pending.fileId === "F1");
    return fileResult;
  });
  assert.deepEqual(result, { status: "published", registered: true, reference: "slack:T1:A1:C1:F1" });
  assert.deepEqual(await publish("upload", true, async () => assert.fail()), result);
  const sent = await publish("message", false, async () => message);
  assert.deepEqual(sent, { status: "published", registered: true, reference: "slack:T1:A1:C1:1780000000.000002" });
  assert.deepEqual(await publish("message", false, async () => assert.fail()), sent);
});

test("Slack mismatched receipts and loss of confirmation stay uncertain without replay", async t => {
  const { publish, inbox } = await fixture(t);
  assert.equal((await publish("wrong", false, async () => ({ ...message, channelId: "C2" }))).status, "uncertain");
  assert.equal((await publish("missing", true, async () => fileResult)).status, "uncertain");
  assert.equal((await publish("kind", true, async allocated => { await allocated("F2"); return message; })).status, "uncertain");
  let calls = 0;
  const send = () => publish("lost", true, async allocated => {
    calls++;
    await allocated("F3");
    throw new Error("lost receipt");
  });
  assert.equal((await send()).status, "uncertain");
  assert.equal((await send()).status, "uncertain");
  assert.equal(calls, 1);
  const lost = (await inbox.peekState())?.replies.lost;
  assert.ok(lost?.provider === "slack" && lost.status === "uncertain" && lost.fileId === "F3");
});
