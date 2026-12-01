import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { containsHandle, digest, envelope, Inbox, matches, receptionCutoff } from "../extensions/inbox.ts";
import type { BotState, IncomingMessage } from "../extensions/inbox.ts";

const cutoff = "2026-11-30T12:00:01.000Z";
const message: IncomingMessage = {
  id: "../../untrusted-id",
  repository: { id: "R", nameWithOwner: "owner/repo" },
  source: "issue_comment",
  thread: { repositoryId: "R", kind: "issue", number: 123 },
  author: { id: "A", login: "sender" },
  url: "https://github.com/owner/repo/issues/123#issuecomment-456",
  publishedAt: cutoff, lastEditedAt: null, editorId: null,
  body: "\ufeff# Request\r\n\r\n@bot café 雪  \r\n\n",
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-inbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionId = "session-1";
  const sessionDir = join(dir, "pi-bots", "sessions", sessionId);
  const statePath = join(sessionDir, "state.json");
  const artifactPath = join(sessionDir, "artifacts", digest(message.id) + ".md");
  const sessionFile = join(dir, "session.jsonl");
  const state: BotState = {
    version: 1, sessionId, sessionFile, account: message.author, active: true,
    config: {
      handle: "@bot", sources: [message.source], repositories: [message.repository],
      authors: [message.author], pollIntervalSeconds: 30,
    },
    activatedAt: cutoff, checkpoints: {}, messages: {},
  };
  return { dir, sessionId, sessionDir, statePath, artifactPath, sessionFile, state, inbox: new Inbox(dir, sessionId, sessionFile) };
}

test("handle matching is literal, case-sensitive, and Unicode token bounded", () => {
  for (const body of ["@bot hi", "Ask @bot.", "\u0060@bot\u0060"]) assert.equal(containsHandle(body, "@bot"), true);
  for (const body of ["@Bot", "@bot-next", "@@bot", "é@bot", "@bot２", "@bot_", "@other"]) {
    assert.equal(containsHandle(body, "@bot"), false, body);
  }
  assert.equal(containsHandle("(!review[.]+) now", "!review[.]+"), true);
  assert.equal(containsHandle("anything", ""), false);
});

test("matching requires every category and uses immutable identities", async (t) => {
  const { state: { config } } = await fixture(t);
  assert.equal(matches({ ...message, author: { ...message.author, login: "renamed" } }, config), true);
  for (const candidate of [
    { ...message, author: { ...message.author, id: "other" } },
    { ...message, repository: { ...message.repository, id: "other" } },
    { ...message, source: "review" } as const,
    { ...message, body: "@other" },
  ]) assert.equal(matches(candidate, config), false);
  assert.equal(matches(message, { ...config, threads: [message.thread] }), true);
  for (const other of [
    { ...message.thread, repositoryId: "other" },
    { ...message.thread, kind: "discussion" } as const,
    { ...message.thread, number: 124 },
  ]) assert.equal(matches(message, { ...config, threads: [other] }), false);
});

test("cutoff excludes activation-second history and unsafe edits are not persisted", async (t) => {
  assert.equal(receptionCutoff(new Date("2026-11-30T12:00:00.000Z")), cutoff);
  assert.equal(receptionCutoff(new Date("2026-11-30T12:00:00.999Z")), cutoff);
  const { dir, inbox, state } = await fixture(t);
  for (const rejected of [
    { ...message, publishedAt: "2026-11-30T12:00:00Z" },
    { ...message, lastEditedAt: cutoff },
    { ...message, editorId: message.author.id },
    { ...message, editorId: undefined } as unknown as IncomingMessage,
  ]) assert.equal(await inbox.accept(state, rejected), false);
  assert.deepEqual(await readdir(dir), []);
  assert.equal(await inbox.accept(state, message), true);
});

test("artifacts are exact, privately stored, and deduplicated after reload", async (t) => {
  const { inbox, state, artifactPath, statePath, sessionDir } = await fixture(t);
  assert.equal(await inbox.accept(state, message), true);
  const loaded = await inbox.load();
  assert.ok(loaded);
  const record = loaded.messages[message.id];
  assert.equal(record.status, "pending");
  assert.equal(record.artifactPath, artifactPath);
  assert.equal(record.contentDigest, digest(message.body));
  assert.equal(Object.hasOwn(record.source, "body"), false);
  assert.deepEqual(await readFile(record.artifactPath), Buffer.from(message.body));
  assert.equal(await inbox.readArtifact(record), message.body);
  if (process.platform !== "win32") {
    for (const path of [artifactPath, statePath, sessionDir]) assert.equal((await stat(path)).mode & 0o077, 0);
  }
  record.status = "discarded";
  await inbox.save(loaded);
  assert.equal(await inbox.accept(loaded, { ...message, body: "@bot changed" }), false);
  assert.equal(await inbox.readArtifact(record), message.body);
  assert.equal((await inbox.load())?.messages[message.id].deliveryId, record.deliveryId);
});

test("orphaned artifacts are reused only when bytes match", async (t) => {
  const { state, inbox, artifactPath } = await fixture(t);
  await mkdir(dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, "conflict");
  await assert.rejects(inbox.accept(state, message), /artifact conflict/);
  assert.equal(await readFile(artifactPath, "utf8"), "conflict");
  assert.equal(await inbox.load(), undefined);
  assert.deepEqual(state.messages, {});
  await writeFile(artifactPath, message.body);
  const previous = await stat(artifactPath);
  assert.equal(await inbox.accept(state, message), true);
  assert.equal((await stat(artifactPath)).ino, previous.ino);
});

test("dispatch identity survives a handle change and artifact corruption", async (t) => {
  const { inbox, state, artifactPath } = await fixture(t);
  await inbox.accept(state, message);
  const record = state.messages[message.id];
  const original = envelope(record, state.config.handle, await inbox.readArtifact(record));
  assert.ok(original.endsWith("\n\n" + message.body));
  assert.ok(original.includes("Delivery ID: " + record.deliveryId));
  assert.ok(original.includes("Artifact: " + artifactPath));
  record.status = "dispatching";
  record.dispatchedAt = cutoff;
  record.envelopeDigest = digest(original);
  await inbox.save(state);
  state.config.handle = "@replacement";
  await inbox.save(state);
  await writeFile(artifactPath, "tampered");
  const resumed = (await inbox.load())!;
  const attempt = resumed.messages[message.id];
  assert.equal(attempt.status, "dispatching");
  assert.equal(attempt.envelopeDigest, digest(original));
  assert.notEqual(attempt.envelopeDigest, digest(envelope(attempt, resumed.config.handle, message.body)));
  await assert.rejects(inbox.readArtifact(attempt), /digest mismatch/);
  attempt.status = "uncertain";
  await inbox.save(resumed);
  assert.equal((await inbox.load())?.messages[message.id].status, "uncertain");
});

test("a fresh session can bind once to its exact transcript", async (t) => {
  const { inbox, dir, sessionId, state } = await fixture(t);
  const fresh = new Inbox(dir, sessionId, undefined);
  delete state.sessionFile;
  assert.equal(await fresh.load(), undefined);
  await fresh.save(state);
  const unbound = await inbox.load();
  assert.ok(unbound);
  assert.equal(unbound.sessionFile, undefined);
  await inbox.save(unbound);
  assert.equal((await inbox.load())?.sessionFile, join(dir, "session.jsonl"));
  await assert.rejects(fresh.load(), /different Pi session/);
  const other = new Inbox(dir, sessionId, join(dir, "different.jsonl"));
  await assert.rejects(other.load(), /different Pi session/);
  await assert.rejects(other.save(state), /different Pi session/);
  assert.equal(await new Inbox(dir, "fork-id", join(dir, "fork.jsonl")).load(), undefined);
  assert.throws(() => new Inbox(dir, "../escape", undefined), /Invalid Pi session ID/);
});

test("corrupt state and substituted artifact paths fail closed", async (t) => {
  const { dir, inbox, state, statePath, artifactPath } = await fixture(t);
  await inbox.accept(state, message);
  const record = state.messages[message.id];
  await assert.rejects(inbox.readArtifact({ ...record, artifactPath: statePath }), /Invalid inbox artifact path/);
  if (process.platform !== "win32") {
    const substitute = join(dir, "substitute.md");
    await writeFile(substitute, message.body);
    await rm(artifactPath);
    await symlink(substitute, artifactPath);
    await assert.rejects(inbox.readArtifact(record));
  }
  const invalid = structuredClone(state);
  invalid.messages[message.id].artifactPath = statePath;
  await writeFile(statePath, JSON.stringify(invalid));
  await assert.rejects(inbox.load(), /Invalid inbox record/);
  await writeFile(statePath, "{invalid");
  await assert.rejects(inbox.load(), /Malformed inbox state/);
  await assert.rejects(inbox.save(state), /Malformed inbox state/);
  assert.equal(await readFile(statePath, "utf8"), "{invalid");
});

test("persisted dispatching requires both a valid timestamp and envelope digest", async t => {
  const { inbox, state, statePath } = await fixture(t);
  await inbox.accept(state, message);
  const record = state.messages[message.id];
  const valid = { ...record, status: "dispatching" as const, dispatchedAt: cutoff, envelopeDigest: digest("envelope") };
  for (const invalid of [{ dispatchedAt: undefined }, { dispatchedAt: "yesterday" }, { envelopeDigest: undefined }, { envelopeDigest: "bad" }]) {
    state.messages[message.id] = { ...valid, ...invalid };
    await assert.rejects(inbox.save(state), /Invalid inbox record/);
    await writeFile(statePath, JSON.stringify(state));
    await assert.rejects(inbox.load(), /Invalid inbox record/);
    await rm(statePath);
  }
  state.messages[message.id] = valid;
  await inbox.save(state);
  assert.equal((await inbox.load())?.messages[message.id].status, "dispatching");
});

test("reception history rejects malformed, mismatched and out-of-order snapshots", async t => {
  const { inbox, state, statePath } = await fixture(t);
  await inbox.save(state);
  const { pollIntervalSeconds: _, ...scope } = state.config;
  const snapshot = { cutoff, scope };
  for (const priorScopes of [
    [null], [{ ...snapshot, cutoff: "yesterday" }], [{ ...snapshot, cutoff: "2027-01-01T00:00:00Z" }],
    [{ ...snapshot, scope: { ...scope, handle: "different" } }], [{ ...snapshot, scope: { ...scope, authors: [null] } }],
    [snapshot, { ...snapshot, cutoff: "2026-01-01T00:00:00Z" }],
  ]) {
    await writeFile(statePath, JSON.stringify({ ...state, priorScopes }));
    await assert.rejects(inbox.load(), /Invalid inbox state/);
  }
});
