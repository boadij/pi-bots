import assert from "node:assert/strict";
import test from "node:test";
import type { SessionRuntime } from "../extensions/core/session.ts";
import type { TelegramState } from "../extensions/core/model.ts";
import type { TelegramRecord } from "../extensions/telegram/model.ts";
import { replyTransaction } from "../extensions/core/publication.ts";
import { publishTelegram, queueTelegramFeedback, telegramWrite } from "../extensions/telegram/runtime.ts";

const since = "2026-01-01T00:00:00.000Z";
const assignmentId = "e502baf1-46cf-463e-a988-66b954807692";

function fixture(mode: "shared" | "converted" | "legacy") {
  const config = { botId: "123", assignmentId, writesEnabled: true, chats: { "42": since }, senders: { "42": since },
    ...(mode === "shared" ? { privateTopicId: 101, operatorId: "42" } : mode === "converted" ? { assignmentFenced: true as const } : {}) };
  const state: TelegramState = { version: 6, sessionId: "session", messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: true, activatedAt: since, config, policyRevision: "original" } };
  const ctx = { sessionManager: { getSessionId: () => "session", getSessionFile: () => "file" } };
  const b = { id: "session", file: "file", state, ctx, coordinator: { bound: () => true },
    telegram: { run: { controller: new AbortController(), ready: true, writes: new Map(),
      operation: { fence: () => true, identity: { hasTopicsEnabled: mode === "shared" } },
      topic: mode === "shared" ? { output: { fence: () => true } } : undefined } } } as unknown as SessionRuntime;
  b.coordinator.current = b;
  return { b, state };
}

void test("plain Telegram publications pin shared and converted assignments before reservation", async () => {
  for (const mode of ["shared", "converted", "legacy"] as const) {
    const { b } = fixture(mode);
    const tx = replyTransaction(b.coordinator, b.ctx, "send", "telegram");
    const destination = "telegram:123:42:" + (mode === "shared" ? "101" : "0");
    await assert.rejects(publishTelegram(telegramWrite(b.coordinator, b.ctx)!, "send", { destination, body: "hello" }, {
      ...tx, async reserve(_, intent, check) {
        check();
        assert.equal(intent.provider, "telegram");
        assert.equal(intent.assignmentId, mode === "legacy" ? undefined : assignmentId);
        assert.equal("assignmentId" in intent, mode !== "legacy");
        throw new Error("reservation observed");
      },
    }), /reservation observed/);
  }
});

void test("converted feedback checks assignment before reusing delivery artifacts", async () => {
  const { b, state } = fixture("converted");
  let reads = 0;
  b.inbox = { readArtifact() { reads++; throw new Error("missing artifact"); } } as unknown as SessionRuntime["inbox"];
  const record = { dispatchedAt: since, source: { provider: "telegram", target: { botId: "123", chatId: "42", messageId: 7 },
    senderId: "42", triggeredAt: since, addressing: { kind: "private" } } } as TelegramRecord;
  await queueTelegramFeedback(b, state, record);
  record.source.dedicatedAssignmentId = "d1aa94b6-b243-483d-85d5-f3659cdb8d3c";
  await queueTelegramFeedback(b, state, record);
  assert.equal(reads, 0);
  record.source.dedicatedAssignmentId = assignmentId;
  await queueTelegramFeedback(b, state, record);
  assert.equal(reads, 1);
});
