import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { containsHandle, digest, envelope, Inbox, matches, matchesReception, receptionCutoff, receptionWindow } from "../extensions/inbox.ts";
import type { BotState, IncomingMessage } from "../extensions/inbox.ts";

const cutoff = "2026-11-30T12:00:01.000Z";
const message: IncomingMessage = {
  id: "../../untrusted-id", contentId: "../../untrusted-id",
  repository: { id: "R", nameWithOwner: "owner/repo" },
  source: "issue_comment",
  thread: { repositoryId: "R", kind: "issue", number: 123 },
  sender: { id: "A", login: "sender" },
  url: "https://github.com/owner/repo/issues/123#issuecomment-456",
  triggeredAt: cutoff, trigger: { kind: "published" },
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
    version: 2, sessionId, sessionFile, account: message.sender, active: true,
    config: {
      handle: "@bot", sources: [message.source], repositories: [message.repository],
      authors: [message.sender], pollIntervalSeconds: 30,
    },
    activatedAt: cutoff, addressingSince: cutoff, checkpoints: {}, messages: {},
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
  assert.equal(matches({ ...message, sender: { ...message.sender, login: "renamed" } }, config), true);
  for (const candidate of [
    { ...message, sender: { ...message.sender, id: "other" } },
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

test("cutoff excludes activation-second history and malformed actions are not persisted", async (t) => {
  assert.equal(receptionCutoff(new Date("2026-11-30T12:00:00.000Z")), cutoff);
  assert.equal(receptionCutoff(new Date("2026-11-30T12:00:00.999Z")), cutoff);
  const { dir, inbox, state } = await fixture(t);
  for (const rejected of [
    { ...message, triggeredAt: "2026-11-30T12:00:00Z" },
    { ...message, trigger: { kind: "edited", editId: "E" } } as const,
    { ...message, id: "edit:E", trigger: { kind: "edited" } } as unknown as IncomingMessage,
    { ...message, triggeredAt: "now" },
    { ...message, sender: { id: "", login: "sender" } },
    { ...message, thread: { ...message.thread, kind: "pull_request" } } as const,
    { ...message, title: "@bot parent title" },
    { ...message, id: "label:E", trigger: { kind: "labeled", eventId: "E", label: "@bot" } } as const,
    { ...message, id: "rename:E", trigger: { kind: "renamed", eventId: "E" } } as const,
    { ...message, body: undefined } as unknown as IncomingMessage,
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

const issue: IncomingMessage = { ...message, id: "I", contentId: "I", source: "issue", title: "Ask @bot", body: "" };
const edit = (editId: string): IncomingMessage => ({ ...issue, id: "edit:" + editId, trigger: { kind: "edited", editId } });
const label = (eventId: string, name = "@bot"): IncomingMessage => ({
  ...issue, id: "label:" + eventId, title: "No mention", trigger: { kind: "labeled", eventId, label: name },
});

test("title and label address empty artifacts; same bytes do not merge distinct actions", async t => {
  const { inbox, state } = await fixture(t);
  state.config.sources = ["issue", "discussion"];
  assert.equal(await inbox.accept(state, { ...issue, source: "discussion", thread: { ...issue.thread, kind: "discussion" } }), false);
  assert.equal(await inbox.accept(state, { ...label("E", "@Bot"), title: issue.title, body: "@bot" }), false);
  assert.equal(await inbox.accept(state, { ...label("E"), sender: { ...issue.sender, id: "different" } }), false);
  const rename: IncomingMessage = { ...issue, id: "rename:E", trigger: { kind: "renamed", eventId: "E" } };
  const actions = [issue, edit("E"), edit("F"), rename, label("E"), label("F")];
  for (const action of actions) assert.equal(await inbox.accept(state, action), true);
  const loaded = (await inbox.load())!;
  assert.equal(Object.keys(loaded.messages).length, actions.length);
  assert.equal(new Set(Object.values(loaded.messages).map(record => record.artifactPath)).size, actions.length);
  for (const action of actions) {
    const record = loaded.messages[action.id];
    const body = await inbox.readArtifact(record);
    assert.equal(body, "");
    assert.equal(record.contentDigest, digest(""));
    assert.equal(matches({ ...record.source, body }, { ...loaded.config, handle: "@replacement" }), false);
    assert.equal(await inbox.accept(loaded, action), false);
  }
});

test("feature cutoff combines with continuous historical scopes without clipping old body publications", async t => {
  const { state } = await fixture(t);
  state.config.sources = ["issue"];
  const since = "2026-11-30T12:00:03.000Z";
  const sender = { id: "B", login: "new" };
  state.addressingSince = since;
  const config = { ...state.config, authors: [...state.config.authors, sender] };
  const next = { ...state, config, ...receptionWindow(state, config, new Date(since)) };
  assert.equal(next.addressingSince, since);
  assert.equal(matchesReception({ ...issue, body: "@bot" }, next), true);
  for (const action of [issue, edit("E"), label("E")]) {
    assert.equal(matchesReception(action, next), false);
    assert.equal(matchesReception({ ...action, triggeredAt: since }, next), true);
    assert.equal(matchesReception({ ...action, triggeredAt: since, sender }, next), false);
    assert.equal(matchesReception({ ...action, triggeredAt: next.activatedAt, sender }, next), true);
  }
  assert.equal(receptionWindow(next, { ...next.config, handle: "@replacement" }).addressingSince, since);
  assert.equal(receptionWindow(next, next.config).activatedAt, next.activatedAt);
  assert.equal(receptionWindow(undefined, state.config, new Date("2026-11-30T12:00:00Z")).addressingSince, cutoff);
});

async function legacyFixture(t: TestContext) {
  const f = await fixture(t);
  const originals = [message, { ...message, id: "N2", contentId: "N2" }, { ...message, id: "N3", contentId: "N3" }];
  for (const original of originals) assert.equal(await f.inbox.accept(f.state, original), true);
  const { addressingSince: _, ...common } = f.state;
  const { pollIntervalSeconds: __, ...scope } = f.state.config;
  const legacy = {
    ...common, version: 1, priorScopes: [{ scope, cutoff }],
    checkpoints: { previous: cutoff, future: "2099-01-01T00:00:00Z" },
    messages: Object.fromEntries(originals.map(({ body, id, contentId: _, sender, trigger: __, triggeredAt, ...metadata }, i) => {
      const record = f.state.messages[id];
      return [id, {
        ...record, status: ["pending", "delivered", "dispatching"][i],
        ...(i ? { dispatchedAt: cutoff, envelopeDigest: digest("historical envelope " + i) } : {}),
        ...(i === 1 ? { deliveredAt: cutoff } : {}),
        source: { ...metadata, id, author: sender, publishedAt: triggeredAt, lastEditedAt: null, editorId: null },
      }];
    })),
  };
  await writeFile(f.statePath, JSON.stringify(legacy));
  return { ...f, legacy, originals };
}

test("v1 upgrades atomically on load, retaining actions, artifacts, scope and receipt identity", async t => {
  const { inbox, legacy, originals, state, statePath } = await legacyFixture(t);
  const stats = await Promise.all(Object.values(legacy.messages).map(record => stat(record.artifactPath)));
  await assert.rejects(inbox.save(state), /Reload inbox/);
  await assert.rejects(inbox.accept(state, { ...message, id: "N4", contentId: "N4" }), /Reload inbox/);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), legacy);
  const start = Date.now();
  const loaded = (await inbox.load())!;
  assert.equal(loaded.version, 2);
  assert.ok(Date.parse(loaded.addressingSince) >= Date.parse(receptionCutoff(new Date(start))));
  assert.ok(Date.parse(loaded.addressingSince) <= Date.parse(receptionCutoff()));
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), loaded);
  assert.deepEqual(loaded.config, legacy.config);
  assert.deepEqual(loaded.priorScopes, legacy.priorScopes);
  assert.equal(loaded.sessionFile, legacy.sessionFile);
  assert.deepEqual(loaded.checkpoints, { previous: cutoff, future: loaded.addressingSince });
  for (const [i, { body, ...source }] of originals.entries()) {
    const { source: oldSource, ...oldRecord } = legacy.messages[source.id];
    const record = loaded.messages[source.id];
    assert.deepEqual(record, { ...oldRecord, source });
    assert.equal(await inbox.readArtifact(record), body);
    const after = await stat(record.artifactPath);
    assert.deepEqual([after.ino, after.mtimeMs], [stats[i].ino, stats[i].mtimeMs]);
    assert.equal(await inbox.accept(loaded, { ...source, body }), false);
  }
  assert.deepEqual(await inbox.load(), loaded);
  await assert.rejects(inbox.save({ ...loaded, addressingSince: cutoff }), /Reload inbox/);
});

test("legacy validation and v2 source validation fail closed without rewriting state", async t => {
  const { inbox, statePath, dir, sessionId, legacy, state } = await legacyFixture(t);
  await assert.rejects(new Inbox(dir, sessionId, join(dir, "wrong.jsonl")).load(), /different Pi session/);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), legacy);
  for (const corrupt of [
    { ...legacy, messages: { ...legacy.messages, N2: { ...legacy.messages.N2, artifactPath: statePath } } },
    { ...legacy, messages: { ...legacy.messages, N2: { ...legacy.messages.N2, source: { ...legacy.messages.N2.source, editorId: undefined } } } },
    { ...state, messages: { ...state.messages, N2: { ...state.messages.N2, source: { ...state.messages.N2.source, trigger: { kind: "published", eventId: "E" } } } } },
    { ...state, addressingSince: undefined },
  ]) {
    const raw = JSON.stringify(corrupt);
    await writeFile(statePath, raw);
    await assert.rejects(inbox.load(), /Invalid inbox (state|record)/);
    assert.equal(await readFile(statePath, "utf8"), raw);
  }
});

test("v1 source/thread mismatch blocks migration without changing state or artifact", async t => {
  const { inbox, statePath, legacy } = await legacyFixture(t);
  const record = legacy.messages.N2;
  assert.equal(record.source.source, "issue_comment");
  const raw = JSON.stringify({
    ...legacy,
    messages: { ...legacy.messages, N2: {
      ...record, source: { ...record.source, thread: { ...record.source.thread, kind: "pull_request" } },
    } },
  });
  await writeFile(statePath, raw);
  const artifact = await readFile(record.artifactPath);
  await assert.rejects(inbox.load(), /Invalid inbox record/);
  assert.equal(await readFile(statePath, "utf8"), raw);
  assert.deepEqual(await readFile(record.artifactPath), artifact);
});

test("v1 migration leaves first transcript binding to save", async t => {
  const { inbox, statePath, sessionFile, legacy } = await legacyFixture(t);
  const transcript = '{"type":"session"}\n';
  await writeFile(sessionFile, transcript);
  await writeFile(statePath, JSON.stringify({ ...legacy, sessionFile: undefined }));
  const upgraded = (await inbox.load())!;
  assert.equal(upgraded.sessionFile, undefined);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(statePath, "utf8")), "sessionFile"), false);
  await inbox.save(upgraded);
  const bound = (await inbox.load())!;
  assert.equal(bound.sessionFile, sessionFile);
  assert.equal(bound.addressingSince, upgraded.addressingSince);
  assert.equal(await readFile(sessionFile, "utf8"), transcript);
});
