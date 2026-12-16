import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { digest, fileArtifact } from "../extensions/core/model.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { SessionRuntime } from "../extensions/core/session.ts";
import { SlackAccounts } from "../extensions/slack/accounts.ts";
import type { SlackConfig, SlackSource } from "../extensions/slack/model.ts";
import { configurationNotice, operationalStatus, renderSlackMessage, renderStatus, slackReplyDestination, statusDetails } from "../extensions/presentation.ts";

const identity = { teamId: "T1", appId: "A1", userId: "U1", botId: "B1" };
const config: SlackConfig = { ...identity, operatorId: "U2", senderIds: ["W3"], channels: [
  { channelId: "D1", mode: "addressed" }, { channelId: "C1", mode: "addressed" }, { channelId: "G1", mode: "all" }],
  writesEnabled: true, uploadsEnabled: false, activityEnabled: false,
  assignmentId: randomUUID(), credentialGeneration: randomUUID(), policyRevision: randomUUID() };
const target = { teamId: "T1", appId: "A1", channelId: "C1", ts: "1780000000.000002", threadTs: "1780000000.000001" };
const origin = { provider: "slack", assignmentId: config.assignmentId, policyRevision: config.policyRevision,
  target, senderId: "B2", senderBot: true } as const;
const message: SlackSource = { ...origin, kind: "message", addressed: false, eventId: "Ev01", id: "slack:T1-A1:Ev01" };
const now = new Date().toISOString();

test("Slack readiness, qualified identity, independent recovery counts and credential-free configuration", t => {
  let ready = false;
  const b = { github: {}, telegram: {}, holds: new Map(), coordinator: { bound: () => true, agentDir: () => "/unused" },
    ctx: { ui: { setStatus() {} }, sessionManager: { buildSessionProjection: () => ({ messages: [] }) } },
    slack: { live: () => true, status: () => ({ ready, coverage: "Missed requests possible" }) },
    state: { slack: { active: true, config }, messages: { m: { source: message, status: "uncertain" } },
      replies: { r: { provider: "slack", status: "uncertain" } } } } as unknown as SessionRuntime;
  t.mock.method(SlackAccounts.prototype, "list", () => [{ ...identity, teamId: "T2", name: "Other" }, { ...identity, name: "Atlas" }]);
  assert.equal(operationalStatus(b).slack.readiness, "connecting…");
  ready = true;
  renderStatus(b);
  assert.match(b.lastStatus!, /Slack · 1 delivery, 1 send to review Atlas/);
  assert.match(statusDetails(b), /Slack: listening · Atlas.*Missed requests possible.*Slack 1; 1 to review/s);
  const content = configurationNotice(b, b.ctx)!.message.content;
  assert.match(content, /"platform":"Slack".*slack:T1:A1:C1/);
  assert.ok(!content.includes(config.credentialGeneration));
  delete b.state!.slack;
  assert.equal(operationalStatus(b).sharedHistory, "1 delivery, 1 send to review");
});

test("Slack file confirmations and unconfirmed allocations never invent a message timestamp", () => {
  const route = { teamId: "T1", appId: "A1", channelId: "C1", threadTs: target.threadTs };
  const base = { provider: "slack", assignmentId: config.assignmentId, id: "call/1", target: route, bodyStored: true,
    bodyDigest: digest("body"), startedAt: now } as const;
  const file = { ...base, fileId: "F1", attachment: { artifact: fileArtifact(Buffer.from("hi"), "file.txt") } };
  const ref = "slack:T1:A1:C1:1780000000.000001";
  assert.equal(slackReplyDestination({ ...file, status: "uncertain" }), ref + " · file F1");
  assert.equal(slackReplyDestination({ ...file, status: "published", publishedAt: now, result: { ...route, fileId: "F1" } }), ref + " · file F1");
  assert.equal(slackReplyDestination({ ...base, status: "published", publishedAt: now, result: target }), ref + " · message " + target.ts);
});

test("Slack cards retain peer context and exact reply thread across narrow resize", () => {
  const theme = { fg: (_: string, value: string) => value, bg: (_: string, value: string) => value, bold: (value: string) => value } as Theme;
  const card = renderSlackMessage({ role: "custom", customType: "pi-bots-slack", display: true, timestamp: 0,
    content: "header\nbody", details: { source: message, bodyStart: 7 } },
  { expanded: false, outputPad: 1, keyText: () => "", keyHint: () => "" }, theme)!;
  for (const width of [80, 26, 48]) {
    const lines = card.render(width);
    assert.ok(lines.length <= 9 && lines.every(line => visibleWidth(line) <= width));
    assert.match(lines.join("").replace(/\s/g, ""), /passivecontextbyB2·slack:T1:A1:C1:1780000000\.000001body/);
  }
});
