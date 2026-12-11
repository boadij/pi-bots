import assert from "node:assert/strict";
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { containsHandle, digest, envelope, SessionWriterBusy, hasGitHub, hasTelegram, isGitHubRecord, matches, matchesTelegramDelivery, observeTelegram, pruneTelegramMetadata, resolveTelegramReplyTarget, sameReplyRequest, telegramEventId, telegramReference, matchesDelivery as currentDelivery, matchesReception as currentReception, matchingOwnedReply as currentOwnedReply, readGlobalSettings, receiptLabelName, receptionCutoff, receptionWindow as currentWindow, saveGlobalSettings } from "../extensions/inbox.ts";
import { FixtureInbox as Inbox, githubFixture } from "./github-fixture.ts";
import type { BotState, BoundTelegramState, GitHubReply, IncomingMessage, ReplyIntent, TelegramIncoming, TelegramReply, ProviderState, GitHubBinding } from "../extensions/inbox.ts";

// Historical fixtures still exercise the legacy persistence entry points.
// Policy checks use the provider-tagged reply representation directly.
function policy<T extends BotState>(state: T) {
  return { ...state, replies: Object.fromEntries(Object.entries(state.replies).map(([id, reply]): [string, GitHubReply] =>
    [id, { ...reply, provider: "github" }])) };
}

function matchesDelivery(record: Parameters<typeof currentDelivery>[0], body: string, state: GitHubBinding & Pick<ProviderState, "replies">) {
  return currentDelivery(record, body, state.config, state.replies);
}
function matchesReception(message: IncomingMessage, state: GitHubBinding & Pick<ProviderState, "replies">) {
  return currentReception(message, state, state.replies);
}
function matchingOwnedReply(snapshot: Parameters<typeof currentOwnedReply>[0], state: GitHubBinding & Pick<ProviderState, "replies">) {
  return currentOwnedReply(snapshot, state.config, state.replies);
}
function receptionWindow(previous: BotState | undefined, config: GitHubBinding["config"], now?: Date) {
  return currentWindow(previous, previous?.reactionTargets ?? {}, config, now);
}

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
    version: 4, sessionId, sessionFile, account: message.sender, active: true,
    config: {
      handle: "@bot", sources: [message.source], repositories: [message.repository],
      authors: [message.sender], pollIntervalSeconds: 30, writesEnabled: true,
    },
    activatedAt: cutoff, addressingSince: cutoff, reactionSince: cutoff, reactionTargets: {}, replies: {}, checkpoints: {}, messages: {},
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

test("qualified handles do not address their prefixes or suffixes", () => {
  for (const [body, handle, expected] of [
    ["@bot:manager", "@bot", false],
    ["@bot:manager", "@bot:manager", true],
    ["@bot:reviewer", "@bot:manager", false],
    ["@bot:Manager", "@bot:manager", false],
    ["@bot:unknown", "@bot", false],
    ["@bot:manager-backup", "@bot:manager", false],
    ["@bot:manager:backup", "@bot:manager", false],
    ["@bot:manager:backup", "@bot:manager:backup", true],
    ["@bot:manager.", "@bot:manager", true],
    ["@bot: Hello", "@bot", true],
    ["@bot:manager: Hello", "@bot:manager", true],
    ["@bot:", "@bot", true],
    ["@bot:manager", "manager", false],
    ["@bot:manager", "bot:manager", false],
    ["Note: manager", "manager", true],
    ["Note:@bot", "@bot", true],
    ["@bot:manager @bot", "@bot", true],
    ["@bot:manager @bot:reviewer", "@bot:reviewer", true],
    ["@bot:雪", "@bot", false],
    ["@bot:雪", "@bot:雪", true],
    ["@bot:２", "@bot", false],
    ["!review:urgent", "!review", false],
    ["!review: urgent", "!review", true],
  ] as const) assert.equal(containsHandle(body, handle), expected, body + " / " + handle);
});

test("qualified pending requests remain subject to the current address", async (t) => {
  const { inbox, state } = await fixture(t);
  state.config.handle = "@bot:manager";
  const request = { ...message, body: "@bot:manager Review this." };
  assert.equal(await inbox.accept(state, request), true);
  const loaded = (await inbox.load())!;
  const record = loaded.messages[request.id];
  assert.equal(matchesDelivery(record, request.body, policy(loaded)), true);
  assert.equal(matchesDelivery(record, request.body, policy({ ...loaded, config: { ...loaded.config, handle: "@bot" } })), false);
  assert.equal(await inbox.readArtifact(record), request.body);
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
  const { dir, state, inbox, artifactPath } = await fixture(t);
  await mkdir(dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, "conflict");
  await assert.rejects(inbox.accept(state, message), /artifact conflict/);
  assert.equal(await readFile(artifactPath, "utf8"), "conflict");
  assert.equal(await inbox.load(), undefined);
  assert.deepEqual(state.messages, {});
  await writeFile(artifactPath, message.body);
  const files = join(dir, "pi-bots", "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  const occupied = join(files, "request.md");
  const alias = join(files, "request-2.md");
  await writeFile(occupied, message.body); // Identical bytes but a different inode.
  await link(artifactPath, alias); // Publication interrupted before state save.
  const previous = await stat(artifactPath);
  assert.equal(await inbox.accept(state, message), true);
  assert.equal((await stat(artifactPath)).ino, previous.ino);
  assert.equal(inbox.exposedPath(state.messages[message.id]), alias);
  assert.equal((await stat(alias)).ino, previous.ino);
  assert.notEqual((await stat(occupied)).ino, previous.ino);
  assert.deepEqual((await readdir(files)).sort(), ["request-2.md", "request.md"]);
});

test("dispatch identity survives a handle change and artifact corruption", async (t) => {
  const { inbox, state, artifactPath } = await fixture(t);
  await inbox.accept(state, message);
  const record = state.messages[message.id];
  const exposed = inbox.exposedPath(record);
  const original = envelope(record, state.config.handle, await inbox.readArtifact(record), exposed);
  assert.ok(original.endsWith("\n\n" + message.body));
  assert.ok(original.includes("Delivery ID: " + record.deliveryId));
  assert.ok(original.includes("Artifact: " + exposed));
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
  assert.notEqual(attempt.envelopeDigest, digest(envelope(attempt, resumed.config.handle, message.body, inbox.exposedPath(attempt))));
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
  assert.equal(matchesReception({ ...issue, body: "@bot" }, policy(next)), true);
  for (const action of [issue, edit("E"), label("E")]) {
    assert.equal(matchesReception(action, policy(next)), false);
    assert.equal(matchesReception({ ...action, triggeredAt: since }, policy(next)), true);
    assert.equal(matchesReception({ ...action, triggeredAt: since, sender }, policy(next)), false);
    assert.equal(matchesReception({ ...action, triggeredAt: next.activatedAt, sender }, policy(next)), true);
  }
  assert.equal(receptionWindow(next, { ...next.config, handle: "@replacement" }).addressingSince, since);
  assert.equal(receptionWindow(next, next.config).activatedAt, next.activatedAt);
  assert.equal(receptionWindow(undefined, state.config, new Date("2026-11-30T12:00:00Z")).addressingSince, cutoff);
});

async function legacyFixture(t: TestContext) {
  const f = await fixture(t);
  const originals = [message, { ...message, id: "N2", contentId: "N2" }, { ...message, id: "N3", contentId: "N3" }];
  for (const original of originals) assert.equal(await f.inbox.accept(f.state, original), true);
  await rm(join(f.dir, "pi-bots", "files"), { recursive: true });
  const { addressingSince: _, reactionSince: _reactionSince, reactionTargets: _targets, replies: _replies, config: _config, ...common } = f.state;
  const { writesEnabled: _writes, pollIntervalSeconds, ...scope } = f.state.config;
  const legacy = {
    ...common, version: 1, config: { ...scope, pollIntervalSeconds }, priorScopes: [{ scope, cutoff }],
    checkpoints: { previous: cutoff, future: "2099-01-01T00:00:00Z" },
    messages: Object.fromEntries(originals.map((original, i) => {
      const { body: _body, id, contentId: _contentId, sender, trigger: _trigger, triggeredAt, ...metadata } = original;
      const { fileName: ___, ...record } = f.state.messages[id];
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
  assert.equal(loaded.version, 4);
  assert.ok(Date.parse(loaded.addressingSince) >= Date.parse(receptionCutoff(new Date(start))));
  assert.ok(Date.parse(loaded.addressingSince) <= Date.parse(receptionCutoff()));
  const persisted = await inbox.loadState();
  assert.ok(hasGitHub(persisted));
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), persisted);
  assert.deepEqual(githubFixture(persisted), loaded);
  assert.deepEqual(loaded.config, { ...legacy.config, writesEnabled: true });
  assert.equal(loaded.reactionSince, loaded.addressingSince);
  assert.deepEqual(loaded.replies, {});
  assert.deepEqual(Object.keys(loaded.reactionTargets), originals.map(original => original.contentId));
  assert.deepEqual(loaded.priorScopes, legacy.priorScopes);
  assert.equal(loaded.sessionFile, legacy.sessionFile);
  assert.deepEqual(loaded.checkpoints, { previous: cutoff, future: loaded.addressingSince });
  for (const [i, { body, ...source }] of originals.entries()) {
    const oldRecord = legacy.messages[source.id];
    const record = loaded.messages[source.id];
    assert.deepEqual(record, { ...oldRecord, source });
    assert.equal(inbox.exposedPath(record), record.artifactPath);
    assert.equal(await inbox.readArtifact(record), body);
    const after = await stat(record.artifactPath);
    assert.deepEqual([after.ino, after.mtimeMs], [stats[i].ino, stats[i].mtimeMs]);
    assert.equal(await inbox.accept(loaded, { ...source, body }), false);
  }
  assert.deepEqual(await inbox.load(), loaded);
  await assert.rejects(inbox.accept({ ...loaded, addressingSince: cutoff }, { ...message, id: "stale", contentId: "stale", triggeredAt: new Date().toISOString() }), /Reload inbox/);
});

test("legacy validation and current source validation fail closed without rewriting state", async t => {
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

test("semantic naming selects safe stems without changing Markdown bytes", async t => {
  const { inbox, state } = await fixture(t);
  state.config.sources = ["issue_comment", "issue"];
  const cases: [IncomingMessage, string][] = [
    [{ ...message, body: "\ufeff@bot\r\nIntro\r\n~~~md\r\n# Hidden\r\n~~~\r\n  ## @bot Café Déjà ###\r\n" }, "cafe-deja"],
    [{ ...message, body: "# @bot\r# 実験\r# CON\r# ../escape\r# Usable" }, "usable"],
    [{ ...issue, body: "@bot Body line", title: "@bot Own Title" }, "own-title"],
    [{ ...message, body: "@bot\n\u0000" }, "issue-comment-123"],
    [{ ...message, body: "@bot\n~~~\nHidden fallback\n~~~\n@bot Meaningful line for @bot-next" }, "meaningful-line-for-bot-next"],
    [{ ...label("blank"), body: "", title: "雪" }, "issue-123"],
    [{ ...message, body: "@bot\n# " + "a".repeat(60) }, "a".repeat(48)],
    [{ ...message, body: "@bot\n# " + "a".repeat(40) + " lengthyword" }, "a".repeat(40)],
    [{ ...message, body: "@bot\n# A " + "a".repeat(60) }, "a-" + "a".repeat(46)],
  ];
  for (const [i, [candidate, stem]] of cases.entries()) {
    const id = candidate.trigger.kind === "labeled" ? candidate.id : "naming-" + i;
    assert.equal(await inbox.accept(state, { ...candidate, id, contentId: candidate.trigger.kind === "published" ? id : candidate.contentId }), true);
    const record = state.messages[id];
    assert.equal(basename(inbox.exposedPath(record)), stem + ".md");
    assert.deepEqual(await readFile(inbox.exposedPath(record)), Buffer.from(candidate.body));
  }
});

test("independent sessions allocate distinct public hard links for identical bytes", async t => {
  const { dir, inbox, state } = await fixture(t);
  const otherState = { ...structuredClone(state), sessionId: "session-2", sessionFile: join(dir, "other.jsonl") };
  const other = new Inbox(dir, otherState.sessionId, otherState.sessionFile);
  const files = join(dir, "pi-bots", "files");
  assert.deepEqual(await Promise.all([inbox.accept(state, message), other.accept(otherState, message)]), [true, true]);
  const inodes = [];
  for (const session of [inbox, other]) {
    const loaded = (await session.load())!;
    const record = loaded.messages[message.id];
    const path = session.exposedPath(record);
    assert.equal(dirname(path), files);
    const { dev, ino } = await stat(path, { bigint: true });
    const canonical = await stat(record.artifactPath, { bigint: true });
    assert.deepEqual([dev, ino], [canonical.dev, canonical.ino]);
    inodes.push(ino);
    assert.deepEqual(await readFile(path), Buffer.from(message.body));
    assert.equal(await session.accept(loaded, message), false);
  }
  assert.notEqual(inodes[0], inodes[1]);
  const revision: IncomingMessage = { ...message, id: "edit:R", trigger: { kind: "edited", editId: "R" } };
  assert.equal(await inbox.accept(state, revision), true);
  assert.equal(inbox.exposedPath(state.messages[revision.id]), join(files, "request-3.md"));
  assert.deepEqual((await readdir(files)).sort(), ["request-2.md", "request-3.md", "request.md"]);
  if (process.platform !== "win32") assert.equal((await stat(files)).mode & 0o777, 0o700);
});

test("a missing committed alias stays reserved across independent sessions", async t => {
  const { dir, inbox, state } = await fixture(t);
  const otherState = { ...structuredClone(state), sessionId: "session-2", sessionFile: join(dir, "other.jsonl") };
  const other = new Inbox(dir, otherState.sessionId, otherState.sessionFile);
  const files = join(dir, "pi-bots", "files");
  assert.equal(await inbox.accept(state, message), true);
  const record = state.messages[message.id];
  const path = inbox.exposedPath(record);
  assert.equal(path, join(files, "request.md"));
  await rm(path);

  const second = { ...message, id: "second", contentId: "second", body: "# Request\n\n@bot another request\n" };
  assert.equal(await other.accept(otherState, second), true);
  const otherPath = other.exposedPath(otherState.messages[second.id]);
  assert.equal(otherPath, join(files, "request-2.md"));

  assert.equal(await inbox.readArtifact(record), message.body);
  assert.deepEqual(await readFile(path), Buffer.from(message.body));
  assert.deepEqual(await readFile(otherPath), Buffer.from(second.body));
});

test("committed aliases repair missing links but reject substitutions and unsafe basenames", async t => {
  const { inbox, state, statePath } = await fixture(t);
  assert.equal(await inbox.accept(state, message), true);
  const record = (await inbox.load())!.messages[message.id];
  const path = inbox.exposedPath(record);
  await rm(path);
  assert.equal(await inbox.readArtifact(record), message.body);
  assert.equal((await stat(path)).ino, (await stat(record.artifactPath)).ino);
  await rm(path);
  await writeFile(path, message.body);
  const separate = await stat(path);
  await assert.rejects(inbox.readArtifact(record));
  assert.equal((await stat(path)).ino, separate.ino);
  if (process.platform !== "win32") {
    await rm(path);
    await symlink(record.artifactPath, path);
    await assert.rejects(inbox.readArtifact(record));
  }
  const second = { ...message, id: "second", contentId: "second" };
  assert.equal(await inbox.accept(state, second), true);
  await writeFile(statePath, JSON.stringify({ ...state, messages: {
    ...state.messages, [second.id]: { ...state.messages[second.id], fileName: record.fileName },
  } }));
  await assert.rejects(inbox.load());
  for (const fileName of ["../request.md", "/request.md", "a\\request.md", "con.md", "request.md.md", "", 42, null]) {
    await writeFile(statePath, JSON.stringify({ ...state, messages: { [message.id]: { ...record, fileName } } }));
    await assert.rejects(inbox.load(), /Invalid inbox record/);
  }
});

test("unsafe shared files directory prevents acceptance without persisting a record", async t => {
  const { dir, inbox, state } = await fixture(t);
  const root = join(dir, "pi-bots");
  await mkdir(root);
  await writeFile(join(root, "files"), "not a directory");
  await assert.rejects(inbox.accept(state, message));
  assert.deepEqual(state.messages, {});
  assert.equal(await inbox.load(), undefined);
  assert.equal(await readFile(join(root, "files"), "utf8"), "not a directory");
});

const reacted = (reactionId: string, target: IncomingMessage = message): IncomingMessage => ({
  ...target, id: "reaction:" + reactionId, sender: message.sender,
  trigger: { kind: "reacted", reactionId, reaction: "HEART" },
});

test("reactions authorize their own actor and own target addressing; deduplicate only action IDs", async t => {
  const { inbox, state } = await fixture(t);
  state.config.sources = ["issue_comment", "issue"];
  const target = { ...message, sender: { id: "stranger", login: "unlisted" } };
  assert.equal(await inbox.accept(state, target), false);
  assert.equal(await inbox.accept(state, reacted("R1", { ...target, title: "Parent @bot", body: "unaddressed" })), false);
  const action = reacted("R1", target);
  assert.equal(await inbox.accept(state, { ...action, id: "R1" }), false);
  assert.equal(await inbox.accept(state, { ...action, trigger: { kind: "reacted", reactionId: "label:E", reaction: "HEART" } }), false);
  assert.equal(await inbox.accept(state, { ...action, trigger: { kind: "reacted", reactionId: "R1", reaction: "EYES" } } as unknown as IncomingMessage), false);
  assert.equal(await inbox.accept(state, { ...action, sender: target.sender }), false);
  assert.equal(await inbox.accept(state, action), true);
  assert.equal(await inbox.accept(state, action), false);
  assert.equal(await inbox.accept(state, reacted("R2", target)), true);
  assert.equal(await inbox.accept(state, reacted("R3", issue)), true);
  const record = (await inbox.load())!.messages[action.id];
  const body = await inbox.readArtifact(record);
  assert.equal(body, target.body);
  assert.match(envelope(record, state.config.handle, body), /Sender: sender \(authorized sender\)\nTrigger: reaction ❤️ \(HEART\)/);
  assert.ok(envelope(record, state.config.handle, body).includes("Target URL: " + target.url));
  assert.ok(envelope(record, state.config.handle, body).endsWith(body));
});

test("reaction window uses the reaction floor and continuously eligible identity scopes", async t => {
  const { state } = await fixture(t);
  const at = "2026-11-30T12:00:02.000Z";
  const action = reacted("R");
  state.reactionSince = at;
  state.addressingSince = "2026-11-30T12:00:20.000Z";
  state.reactionTargets[action.contentId] = { contentId: action.contentId, repository: action.repository,
    source: action.source, thread: action.thread, checkpointAt: state.addressingSince };
  assert.equal(matchesReception(action, policy(state)), false);
  assert.equal(matchesReception({ ...action, triggeredAt: at }, policy(state)), true);
  const window = (previous: BotState, config: BotState["config"], now = at) =>
    ({ ...previous, config, ...receptionWindow(previous, config, new Date(now)) });
  assert.deepEqual(window(state, { ...state.config, writesEnabled: false, receiptLabelSuffix: "seen" }).reactionTargets, state.reactionTargets);
  assert.equal(window({ ...state, active: false }, state.config).activatedAt, state.activatedAt);
  for (const config of [
    { ...state.config, authors: [] }, { ...state.config, sources: [] },
    { ...state.config, repositories: [] }, { ...state.config, threads: [] },
  ]) {
    const restricted = window(state, config);
    const restored = window(restricted, state.config, "2026-11-30T12:00:05.000Z");
    assert.equal(matchesReception({ ...action, triggeredAt: at }, policy(restored)), false);
    assert.equal(matchesReception({ ...action, triggeredAt: restored.activatedAt }, policy(restored)), true);
    assert.equal(restricted.reactionTargets[action.contentId].checkpointAt, restricted.activatedAt);
  }
  const replaced = window(state, { ...state.config, handle: "#next" });
  assert.equal(replaced.priorScopes, undefined);
  assert.equal(replaced.reactionTargets[action.contentId].checkpointAt, undefined);
  assert.equal(matchesReception({ ...action, body: "#next", triggeredAt: replaced.activatedAt }, policy(replaced)), true);
});

test("v2 upgrade retains reserved-label deliveries without allowing new reserved-label actions", async t => {
  const { inbox, state, statePath } = await fixture(t);
  state.config.sources = ["issue"];
  const historical = label("old");
  assert.equal(await inbox.accept(state, historical), true);
  const record = state.messages[historical.id];
  const reserved = "Pi-Bots:Received:seen";
  assert.equal(receiptLabelName("seen"), "pi-bots:received:seen");
  assert.equal(receiptLabelName(""), undefined);
  assert.throws(() => receiptLabelName("x".repeat(51)), /Invalid/);
  const { writesEnabled: _writes, ...config } = state.config;
  const { reactionSince: _reactionSince, reactionTargets: _targets, replies: _replies, ...oldState } = state;
  const source = { ...record.source, trigger: { kind: "labeled", eventId: "old", label: reserved } };
  const oldRecord = { ...record, source, status: "dispatching", dispatchedAt: cutoff, envelopeDigest: digest("historical") };
  await writeFile(statePath, JSON.stringify({ ...oldState, version: 2, config: { ...config, handle: reserved }, messages: { [record.messageId]: oldRecord } }));
  await assert.rejects(inbox.save(state), /Reload inbox/);
  const loaded = (await inbox.load())!;
  const migrated = loaded.messages[record.messageId];
  assert.deepEqual(migrated, { ...oldRecord, historicalReceiptLabel: true });
  assert.equal(loaded.addressingSince, cutoff);
  assert.ok(Date.parse(loaded.reactionSince) > Date.parse(cutoff));
  assert.deepEqual(loaded.reactionTargets, {});
  assert.equal(loaded.config.writesEnabled, true);
  assert.equal(matchesDelivery(migrated, await inbox.readArtifact(migrated), policy(loaded)), true);
  assert.equal(matchesDelivery(migrated, "", policy({ ...loaded, config: { ...loaded.config, handle: "@other" } })), false);
  assert.equal(await inbox.accept(loaded, { ...label("new", reserved), triggeredAt: loaded.reactionSince }), false);
  await inbox.save(loaded);
});

function publishedReply(): Extract<ReplyIntent, { status: "published" }> {
  return {
    id: "tool-1", accountId: "A", handle: "@bot", repository: message.repository, thread: message.thread,
    destinationId: "issue-root", bodyDigest: digest("Exact reply café\r\n"), startedAt: cutoff,
    status: "published", contentId: "reply-content", url: message.url, publishedAt: cutoff,
  };
}

test("owned reply routing requires a durable, unchanged, session-owned original and historical author proof", async t => {
  const { inbox, state, dir, sessionFile } = await fixture(t);
  const reply = publishedReply();
  const target = { ...message, contentId: reply.contentId, body: "Exact reply café\r\n" };
  const snapshot = { ...target, publishedAt: reply.publishedAt };
  const action: IncomingMessage = { ...reacted("R", target), trigger: {
    kind: "reacted", reactionId: "R", reaction: "HEART", reply: { id: reply.id, handle: reply.handle },
  } };
  assert.equal(await inbox.accept(state, action), false);
  state.replies[reply.id] = reply;
  state.reactionTargets[reply.contentId] = { repository: target.repository, thread: target.thread,
    contentId: reply.contentId, source: target.source };
  assert.equal(await inbox.accept(state, action), false);
  await inbox.save(state);
  assert.deepEqual(matchingOwnedReply(snapshot, policy(state)), { ...reply, provider: "github" });
  const unrelated: TelegramReply = { provider: "telegram", id: reply.id, target: { botId: "710", chatId: "42", messageId: 7 },
    status: "publishing", bodyDigest: reply.bodyDigest, startedAt: reply.startedAt };
  const mixed = { ...policy(state), replies: { unrelated, [reply.id]: { ...reply, provider: "github" as const } } };
  assert.deepEqual(matchingOwnedReply(snapshot, mixed), { ...reply, provider: "github" });
  const foreign = { ...mixed, replies: { [reply.id]: unrelated } };
  assert.equal(matchingOwnedReply(snapshot, foreign), undefined);
  assert.equal(matchesReception(action, foreign), false);
  assert.equal(matchingOwnedReply({ ...snapshot, revisionAt: cutoff }, policy(state)), undefined);
  assert.equal(matchingOwnedReply({ ...snapshot, body: target.body.trim() }, policy(state)), undefined);
  assert.equal(matchingOwnedReply({ ...snapshot, sender: { id: "different", login: "sender" } }, policy(state)), undefined);
  assert.equal(await inbox.accept(state, { ...action, thread: { ...target.thread, number: 125 } }), false);
  assert.equal(await inbox.accept(state, { ...action, body: "Different" }), false);
  await assert.rejects(new Inbox(dir, "other-session", sessionFile).accept(state, action), /different Pi session/);
  const pendingAction = { ...action, id: "reaction:Pending", trigger: { ...action.trigger, reactionId: "Pending" } };
  assert.equal(await inbox.accept(state, pendingAction), true);
  const switched = { ...state, accountLogin: "new-bot", account: { login: "new-bot", id: "new" } };
  assert.deepEqual(matchingOwnedReply(snapshot, policy(switched)), { ...reply, provider: "github" });
  assert.equal(matchingOwnedReply({ ...snapshot, sender: switched.account }, policy(switched)), undefined);
  assert.equal(matchingOwnedReply({ ...snapshot, publishedAt: "2026-11-30T12:00:00Z" }, policy(switched)), undefined);
  assert.equal(await inbox.accept(switched, action), false); // Current authority has not been persisted yet.
  await inbox.save(switched);
  assert.equal(await inbox.accept(state, action), false);
  assert.equal(await inbox.accept({ ...switched, replies: { [reply.id]: { ...reply, accountId: "forged" } } }, action), false);
  assert.equal(await inbox.accept(switched, action), true);
  const loaded = (await inbox.load())!;
  assert.equal(matchesDelivery(loaded.messages[pendingAction.id], target.body, policy(loaded)), true);
  const record = loaded.messages[action.id];
  assert.equal(await inbox.readArtifact(record), target.body);
  assert.equal(matchesDelivery(record, target.body, policy(loaded)), true);
  assert.equal(loaded.accountLogin, "new-bot");
  assert.deepEqual(loaded.config.authors, state.config.authors);
  assert.equal(matchesDelivery(record, target.body, policy({ ...loaded, config: { ...loaded.config, authors: [] } })), false);
  const other = { ...loaded, config: { ...loaded.config, handle: "@other" } };
  assert.equal(matchesDelivery(record, target.body, policy(other)), false);
  assert.equal(matchesReception(reacted("R2", { ...target, body: "@other" }), policy(other)), true);
});

test("v3 migration preserves original feedback owners and recovers interrupted publications", async t => {
  const { inbox, state, statePath } = await fixture(t);
  assert.equal(await inbox.accept(state, message), true);
  const record = state.messages[message.id];
  Object.assign(record, { status: "delivered", deliveredAt: cutoff, dispatchedAt: cutoff, envelopeDigest: digest("confirmed") });
  const legacyFeedback = { accountId: "historical", handle: state.config.handle, eyes: "pending",
    label: { name: receiptLabelName("seen")!, status: "applied" } };
  const reply = publishedReply();
  const { contentId, url: _url, publishedAt: _published, ...intent } = reply;
  state.replies[reply.id] = { ...intent, status: "publishing" };
  const legacy = { ...state, version: 3, messages: { [message.id]: { ...record, feedback: legacyFeedback } } };
  await writeFile(statePath, JSON.stringify(legacy));
  await assert.rejects(inbox.save(state), /Reload inbox/);
  const recovered = (await inbox.load())!;
  const expected: BotState = { ...state, replies: { [reply.id]: { ...intent, status: "uncertain" } },
    messages: { [message.id]: { ...record, feedback: {
      handle: state.config.handle, eyes: { status: "attempted", accountId: "historical" },
      label: { name: legacyFeedback.label.name, status: "applied", accountId: "historical" },
    } } },
  };
  assert.deepEqual(recovered, expected);
  assert.equal(await inbox.readArtifact(recovered.messages[message.id]), message.body);
  const persisted = await inbox.loadState();
  assert.ok(hasGitHub(persisted));
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), persisted);
  assert.deepEqual(githubFixture(persisted), recovered);
  await assert.rejects(inbox.save({ ...recovered, reactionTargets: { [contentId]: { contentId, repository: reply.repository,
    thread: reply.thread, source: message.source } }, replies: { [reply.id]: reply } }), /Cannot replace reply intent/);
  reply.id = "separate-publication";
  const target = { contentId, repository: reply.repository, thread: reply.thread, source: message.source };
  const registered = { ...recovered, reactionTargets: { [contentId]: target }, replies: { ...recovered.replies, [reply.id]: reply } };
  const currentRecord = registered.messages[message.id];
  currentRecord.feedback = { handle: state.config.handle, eyes: { status: "queued" },
    label: { name: legacyFeedback.label.name, status: "applied", accountId: "historical" } };
  await inbox.save(registered);
  assert.deepEqual(await inbox.load(), registered);
  for (const bad of [
    { ...registered, reactionSince: "never" },
    { ...registered, accountLogin: "--user" },
    { ...registered, replies: { different: reply } },
    { ...registered, replies: { [reply.id]: reply, other: { ...reply, id: "other" } } },
    { ...registered, replies: { [reply.id]: { ...reply, status: "uncertain" } } },
    { ...registered, replies: { [reply.id]: { ...reply, body: "forbidden" } } },
    ...[reply.url.replace("github.com", "elsewhere.invalid"), reply.url.replace("owner/repo", "owner/other"),
      reply.url.replace("/123", "/124"), reply.url.replace("#issuecomment-456", "#pullrequestreview-456")].map(url =>
      ({ ...registered, replies: { [reply.id]: { ...reply, url } } })),
    { ...registered, reactionTargets: { [contentId]: { ...target, source: "pull_request_comment" } } },
    { ...registered, messages: { [message.id]: { ...currentRecord, dispatchedAt: undefined } } },
    { ...registered, messages: { [message.id]: { ...currentRecord, status: "pending" } } },
    { ...registered, messages: { [message.id]: { ...currentRecord, feedback: { ...currentRecord.feedback, label: { name: "wrong", status: "queued" } } } } },
    ...[{ status: "attempted" }, { status: "applied", accountId: "reaction:fake" }, { status: "queued", accountId: "A" }].map(eyes =>
      ({ ...registered, messages: { [message.id]: { ...currentRecord, feedback: { ...currentRecord.feedback, eyes } } } })),
  ]) {
    const raw = JSON.stringify(bad);
    await writeFile(statePath, raw);
    await assert.rejects(inbox.load(), /Invalid inbox/);
    assert.equal(await readFile(statePath, "utf8"), raw);
  }
});

test("global settings are profile-local and reject unsafe or unreadable preferences without replacing them", async t => {
  const { dir } = await fixture(t);
  const directory = join(dir, "pi-bots");
  const path = join(directory, "settings.json");
  const settings = { defaultAccount: "My-Bot1" };
  assert.deepEqual(await readGlobalSettings(dir), {});
  await assert.rejects(saveGlobalSettings(dir, { defaultAccount: "--user" }), /Invalid Pi Bots global settings/);
  assert.deepEqual(await readdir(dir), []);
  await saveGlobalSettings(dir, settings);
  assert.deepEqual(await readGlobalSettings(dir), settings);
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  await saveGlobalSettings(dir, {});
  assert.deepEqual(await readGlobalSettings(dir), {});
  for (const raw of ["{", "[]", '{"defaultAccount":null}', '{"defaultAccount":""}', '{"defaultAccount":"a b"}', '{"extra":true}']) {
    await writeFile(path, raw);
    await assert.rejects(readGlobalSettings(dir), /Pi Bots global settings/);
    await assert.rejects(saveGlobalSettings(dir, settings), /Pi Bots global settings/);
    assert.equal(await readFile(path, "utf8"), raw);
  }
  await rm(path);
  if (process.platform !== "win32") {
    const target = join(dir, "target.json");
    await symlink(target, path); // Even a dangling link is not "absent".
    await assert.rejects(readGlobalSettings(dir), { code: "ELOOP" });
    await assert.rejects(saveGlobalSettings(dir, settings), { code: "ELOOP" });
    await assert.rejects(stat(target), { code: "ENOENT" });
    await rm(path);
  }
  // Directory junctions on Windows require no symbolic-link privilege.
  const target = join(dir, "target-directory");
  await rm(directory, { recursive: true });
  await mkdir(target);
  await symlink(target, directory, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(readGlobalSettings(dir), /Invalid inbox directory/);
  await assert.rejects(saveGlobalSettings(dir, settings), /Invalid inbox directory/);
  assert.deepEqual(await readdir(target), []);
});

test("global settings reject existing file links instead of following or overwriting them", async t => {
  const { dir } = await fixture(t);
  const target = join(dir, "external.json");
  const path = join(dir, "pi-bots", "settings.json");
  await writeFile(target, "{}");
  await saveGlobalSettings(dir, {});
  await rm(path);
  try { await symlink(target, path, "file"); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      t.skip("Windows runner lacks file symbolic-link privilege");
      return;
    }
    throw error;
  }
  await assert.rejects(readGlobalSettings(dir));
  await assert.rejects(saveGlobalSettings(dir, { defaultAccount: "bot" }));
  assert.equal(await readFile(target, "utf8"), "{}");
});

test("aborting a global save after staging preserves settings and removes the temp file", async t => {
  const { dir } = await fixture(t);
  const settings = { defaultAccount: "old-bot" };
  await saveGlobalSettings(dir, settings);
  const controller = new AbortController();
  const stage = fs.writeFile;
  const write = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof stage>) => {
    await stage(...args);
    controller.abort();
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(saveGlobalSettings(dir, { defaultAccount: "new-bot" }, controller.signal), { name: "AbortError" });
    assert.equal(write.mock.callCount(), 1);
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readGlobalSettings(dir), settings);
  assert.deepEqual(await readdir(join(dir, "pi-bots")), ["settings.json"]);
});

test("atomic settings replacement retries only transient Windows sharing failures", async t => {
  const { dir } = await fixture(t);
  const oldSettings = { defaultAccount: "old-bot" };
  const newSettings = { defaultAccount: "new-bot" };
  await saveGlobalSettings(dir, oldSettings);
  const realRename = fs.rename;
  let attempts = 0;
  const rename = t.mock.method(fs, "rename", async (...args: Parameters<typeof realRename>) => {
    if (++attempts === 1) throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    await realRename(...args);
  });
  syncBuiltinESMExports();
  try {
    if (process.platform === "win32") {
      await saveGlobalSettings(dir, newSettings);
      assert.equal(attempts, 2);
      assert.deepEqual(await readGlobalSettings(dir), newSettings);
    } else {
      await assert.rejects(saveGlobalSettings(dir, newSettings), { code: "EPERM" });
      assert.equal(attempts, 1);
      assert.deepEqual(await readGlobalSettings(dir), oldSettings);
    }
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readdir(join(dir, "pi-bots")), ["settings.json"]);
});

function telegramBinding(state: BotState): BoundTelegramState {
  const { sessionId, sessionFile, activatedAt } = state;
  return { version: 6, sessionId, sessionFile, reactionTargets: {}, messages: {}, replies: {},
    telegram: { activatedAt, active: true, config: { botId: "10", chats: { "-10022": cutoff }, senders: { "22": cutoff }, writesEnabled: true } } };
}

const telegramTarget = { botId: "10", chatId: "-10022", topicId: 7, messageId: 42 };
const telegramMessage: TelegramIncoming = {
  provider: "telegram", id: telegramEventId(telegramTarget), target: telegramTarget, senderId: "22", triggeredAt: cutoff,
  addressing: { kind: "username", username: "Review_bot" }, format: "text", body: "@Review_bot café 🚀\r\n ",
};

test("explicit v4 migration preserves delivery evidence and GitHub intent attribution", async t => {
  const { inbox, state, statePath } = await fixture(t);
  await inbox.accept(state, message);
  const record = state.messages[message.id];
  const original = envelope(record, state.config.handle, message.body, inbox.exposedPath(record));
  Object.assign(record, { status: "dispatching", dispatchedAt: cutoff, envelopeDigest: digest(original) });
  const { contentId: _content, publishedAt: _published, url: _url, ...reply } = publishedReply();
  state.replies[reply.id] = { ...reply, status: "publishing" };
  const legacy = JSON.stringify(state, null, 2);
  await writeFile(statePath, legacy);
  const before = await stat(statePath);
  const peeked = await inbox.peekState();
  assert.ok(hasGitHub(peeked));
  assert.equal(peeked.version, 6);
  assert.equal(peeked.replies[reply.id].status, "publishing");
  assert.equal(await readFile(statePath, "utf8"), legacy);
  assert.equal((await stat(statePath)).ino, before.ino);
  const migrated = await inbox.loadState();
  assert.ok(hasGitHub(migrated));
  assert.equal(migrated.version, 6);
  assert.equal(migrated.github.config.handle, state.config.handle);
  assert.deepEqual(migrated.messages[message.id], { ...record, source: { ...record.source, provider: "github" } });
  assert.deepEqual(migrated.replies[reply.id], { ...reply, provider: "github", status: "uncertain" });
  assert.equal(envelope(migrated.messages[message.id], state.config.handle, message.body, inbox.exposedPath(record)), original);
  assert.equal(await inbox.readArtifact(migrated.messages[message.id]), message.body);
  const bad = { ...migrated, messages: { [message.id]: record } }; // Missing v5 discriminator.
  await writeFile(statePath, JSON.stringify(bad));
  await assert.rejects(inbox.peekState(), /Invalid inbox record/);
  await assert.rejects(inbox.loadState(), /Invalid inbox record/);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), bad);
});

test("Telegram admission acknowledges only eligible or verified duplicate events", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["Other_bot"]), "irrelevant");
  await assert.rejects(inbox.acceptTelegram(binding, { ...telegramMessage, entities: [
    { type: "mention", offset: 0, length: telegramMessage.body.length + 1 },
  ] }, ["review_bot"]), /Invalid Telegram inbox entities/);
  assert.equal(await inbox.acceptTelegram(binding, { ...telegramMessage, triggeredAt: "2026-11-30T12:00:00.000Z" }, ["Review_bot"]), "irrelevant");
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["review_bot"]), "accepted");
  const record = binding.messages[telegramMessage.id];
  assert.ok(!isGitHubRecord(record));
  assert.equal(await inbox.readArtifact(record), telegramMessage.body);
  assert.ok(envelope(record, "", telegramMessage.body).endsWith(telegramMessage.body));
  assert.equal(matchesTelegramDelivery(record, binding.telegram, ["review_bot"]), true);
  assert.equal(matchesTelegramDelivery(record, { ...binding.telegram, config: { ...binding.telegram.config, senders: {} } }, ["review_bot"]), false);
  assert.equal(matchesTelegramDelivery(record, binding.telegram, ["renamed_bot"]), false);
  const legacyEnvelope = envelope(record, "", telegramMessage.body);
  const context = { botUsername: "Review_bot", sender: { name: "Jeffrey" }, chat: { type: "supergroup" as const, name: "Pi Bots", isForum: true } };
  assert.equal(await inbox.acceptTelegram(binding, { ...telegramMessage, context }, []), "duplicate");
  assert.equal(envelope(binding.messages[telegramMessage.id], "", telegramMessage.body), legacyEnvelope);
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, []), "duplicate");
  const target = { ...telegramTarget, messageId: 43 };
  const rich: TelegramIncoming = { ...telegramMessage, id: telegramEventId(target), target, context, format: "rich", body: '{"text":"🌲"}' };
  assert.equal(await inbox.acceptTelegram(binding, rich, ["review_bot"], { id: 7, name: "Development", messageId: 7 }), "accepted");
  const richRecord = binding.messages[rich.id];
  assert.equal(await inbox.readArtifact(richRecord), rich.body);
  const richEnvelope = envelope(richRecord, "", rich.body);
  assert.match(richEnvelope, /Received rich message JSON/);
  assert.match(richEnvelope, /Pi Bots/);
  assert.match(richEnvelope, /Development/);
  assert.equal(binding.telegram.config.metadata?.chats["-10022"].topics?.["7"].name, "Development");
  assert.equal(await inbox.acceptTelegram(binding, { ...rich, context: { ...context, chat: { ...context.chat, name: "Renamed" } } }, []), "duplicate");
  assert.equal(envelope(binding.messages[rich.id], "", rich.body), richEnvelope);
  const rename = { chatId: target.chatId, triggeredAt: cutoff, context, topic: { id: 7, name: "Review", messageId: 44 } };
  const renamed = observeTelegram(binding.telegram.config, rename);
  const replayed = observeTelegram(renamed, { ...rename, topic: { id: 7, name: "Old", messageId: 7 } });
  assert.equal(replayed.metadata?.chats[target.chatId].topics?.["7"].name, "Review");
  assert.equal(binding.telegram.config.metadata?.chats[target.chatId].topics?.["7"].name, "Development");
  const outside = observeTelegram(replayed, { ...rename, chatId: "-999" });
  assert.equal(outside.metadata?.chats["-999"], undefined);
  assert.deepEqual(pruneTelegramMetadata({ ...outside, chats: {} })?.chats, {});
  const updated = { ...binding, telegram: { ...binding.telegram, config: replayed } };
  await inbox.saveState(updated);
  Object.assign(binding, updated);
  const laterTarget = { ...target, messageId: 45 };
  const later = { ...rich, target: laterTarget, id: telegramEventId(laterTarget) };
  assert.equal(await inbox.acceptTelegram(binding, later, ["review_bot"]), "accepted");
  assert.match(envelope(binding.messages[later.id], "", later.body), /"Review"/);
  assert.equal(envelope(binding.messages[rich.id], "", rich.body), richEnvelope);
  await assert.rejects(inbox.acceptTelegram(binding, { ...telegramMessage, target: { ...telegramTarget, topicId: 8 } }, []), /duplicate conflict/);
  await assert.rejects(inbox.acceptTelegram(binding, { ...telegramMessage, body: "changed" }, []), /duplicate conflict/);
  await writeFile(record.artifactPath, "damaged");
  await assert.rejects(inbox.acceptTelegram(binding, telegramMessage, []), /digest mismatch/);
});

test("independent provider bindings preserve mixed history and session-global intent ownership", async t => {
  const { inbox, state, statePath } = await fixture(t);
  assert.equal(await inbox.peekState(), undefined);
  await inbox.accept(state, message);
  const github = await inbox.loadState();
  assert.ok(hasGitHub(github));
  const telegram = { ...github, telegram: telegramBinding(state).telegram };
  await inbox.saveState(telegram);
  assert.equal(await inbox.acceptTelegram(telegram, telegramMessage, ["review_bot"]), "accepted");
  const reference = telegramReference(telegramTarget);
  assert.deepEqual(resolveTelegramReplyTarget(telegram, reference), telegramTarget);
  assert.equal(resolveTelegramReplyTarget(telegram, reference.replace(":7:", ":8:")), undefined);
  const intent: TelegramReply = { provider: "telegram", status: "publishing", id: "call/1", target: telegramTarget, startedAt: cutoff, bodyDigest: digest("reply") };
  await inbox.saveState({ ...telegram, replies: { [intent.id]: intent } });
  const raw = await readFile(statePath, "utf8");
  assert.equal((await inbox.peekState())?.replies[intent.id].status, "publishing");
  assert.equal(await readFile(statePath, "utf8"), raw);
  const current = await inbox.loadState();
  assert.ok(hasTelegram(current) && hasGitHub(current));
  assert.equal(current.replies[intent.id].status, "uncertain");
  const { telegram: _detached, ...back } = current;
  await inbox.saveState(back);
  await assert.rejects(inbox.saveState(github), /accepted inbox history/);
  const { contentId: _content, publishedAt: _published, url: _url, ...request } = publishedReply();
  const githubReply = { ...request, id: intent.id, bodyDigest: intent.bodyDigest, provider: "github" as const, status: "publishing" as const };
  assert.equal(sameReplyRequest(intent, githubReply), false);
  await assert.rejects(inbox.saveState({ ...back, replies: { [intent.id]: githubReply } }), /replace reply intent/);
  assert.deepEqual(await inbox.loadState(), back);
  const nextIntent = { ...intent, id: "call/2" };
  const publishing = { ...current, replies: { ...current.replies, [nextIntent.id]: nextIntent } };
  await assert.rejects(inbox.saveState(publishing), /Invalid new Telegram reply intent/); // Telegram was detached.
  await inbox.saveState(current);
  await inbox.saveState(publishing);
  const result = { ...telegramTarget, messageId: 90 };
  const outcome: TelegramReply = { ...nextIntent, status: "published", result, publishedAt: cutoff };
  await assert.rejects(inbox.saveState({ ...publishing, replies: { ...publishing.replies,
    [outcome.id]: { ...outcome, result: { ...result, topicId: 8 } } } }), /Invalid inbox reply/);
  const published = { ...publishing, replies: { ...publishing.replies, [outcome.id]: outcome } };
  await inbox.saveState(published);
  assert.deepEqual(resolveTelegramReplyTarget(published, telegramReference(result)), result);

  const { telegram: _removed, ...neutral } = published;
  await inbox.saveState(neutral);
  assert.deepEqual(await inbox.peekState(), neutral);
  assert.deepEqual(await inbox.loadState(), neutral);
  assert.equal(resolveTelegramReplyTarget(neutral, reference), undefined);
  await assert.rejects(inbox.acceptTelegram(published, telegramMessage, ["review_bot"]), /Reload inbox/);
});

test("bound Telegram preserves preactivation scopes but requires activation for reception and delivery", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  const preactivation: BoundTelegramState = { ...binding, telegram: { config: binding.telegram.config, active: false } };
  await inbox.saveState(preactivation);
  assert.deepEqual(await inbox.peekState(), preactivation);
  assert.deepEqual(await inbox.loadState(), preactivation);
  await assert.rejects(inbox.acceptTelegram(preactivation, telegramMessage, ["review_bot"]), /binding is not active/);
  assert.deepEqual((await inbox.peekState())?.messages, {});

  const activatedAt = "2026-11-30T12:00:02.000Z";
  const active: BoundTelegramState = { ...binding, telegram: { ...binding.telegram, active: true, activatedAt } };
  await inbox.saveState(active);
  assert.equal(await inbox.acceptTelegram(active, telegramMessage, ["review_bot"]), "irrelevant");
  assert.equal(await inbox.acceptTelegram(active, { ...telegramMessage, triggeredAt: activatedAt }, ["review_bot"]), "accepted");
  const record = active.messages[telegramMessage.id];
  assert.ok(!isGitHubRecord(record));
  assert.equal(matchesTelegramDelivery(record, preactivation.telegram, ["review_bot"]), false);
  assert.equal(matchesTelegramDelivery(record, active.telegram, ["review_bot"]), true);

  const paused = { ...active, telegram: { ...active.telegram, active: false } } as const;
  await inbox.saveState(paused);
  assert.deepEqual(await inbox.loadState(), paused);
  assert.equal(matchesTelegramDelivery(record, paused.telegram, ["review_bot"]), false);
  for (const invalid of [{ ...preactivation, telegram: { ...preactivation.telegram, active: true } }, { ...paused, telegram: { ...paused.telegram, activatedAt: "invalid" } }]) {
    await writeFile(statePath, JSON.stringify(invalid));
    await assert.rejects(inbox.peekState(), /Invalid Telegram inbox state/);
  }
});

test("unbound Telegram state rejects active bindings, retained authorization, and reception progress", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const { telegram: _telegram, ...history } = telegramBinding(state);
  const config = { provider: "telegram", writesEnabled: true, senders: {}, chats: {} } as const;
  const unbound = { ...history, version: 5, provider: "telegram", active: false, config } as const;
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(unbound));
  assert.deepEqual(await inbox.loadState(), history);
  for (const invalid of [
    { ...unbound, active: true },
    { ...unbound, activatedAt: cutoff },
    { ...unbound, config: { ...config, senders: { "22": cutoff } } },
    { ...unbound, config: { ...config, chats: { "-10022": cutoff } } },
    { ...unbound, config: { ...config, botId: "not-an-id" } },
    { ...unbound, config: { ...config, botId: null } },
    { ...unbound, config: { ...config, assignmentId: "e67ebca0-ab3e-4d7b-b88e-223323b78f41" } },
    { ...unbound, checkpoints: {} },
  ]) {
    const raw = JSON.stringify(invalid);
    await writeFile(statePath, raw);
    await assert.rejects(inbox.peekState(), /Invalid Telegram inbox state/);
    assert.equal(await readFile(statePath, "utf8"), raw);
  }
});

test("provider-neutral unbound state rejects configuration and active authority", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const unbound = { version: 5, provider: null, active: false, sessionId: state.sessionId, sessionFile: state.sessionFile,
    messages: {}, replies: {}, reactionTargets: {} } as const;
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(unbound));
  const { provider: _provider, active: _active, ...history } = unbound;
  assert.deepEqual(await inbox.loadState(), { ...history, version: 6 });
  for (const invalid of [{ ...unbound, active: true }, { ...unbound, config: {} }, { ...unbound, activatedAt: cutoff }]) {
    await writeFile(statePath, JSON.stringify(invalid));
    await assert.rejects(inbox.peekState(), /Invalid unbound inbox state/);
  }
});

test("session writer claims are exclusive, exact-marker recovery fences the old owner", async t => {
  const { inbox, dir, sessionId, sessionFile } = await fixture(t);
  const other = new Inbox(dir, sessionId, sessionFile);
  const first = await inbox.claimWriter();
  try {
    let observed: import("../extensions/inbox.ts").SessionWriterInfo | undefined;
    await assert.rejects(other.claimWriter(), error => {
      if (!(error instanceof SessionWriterBusy)) return false;
      observed = error.observed;
      return true;
    });
    assert.ok(observed);
    assert.equal(first.fence(), true);
    await other.recoverWriter(observed);
    assert.equal(first.fence(), false);
    const second = await other.claimWriter();
    try {
      await first.close();
      assert.equal(second.fence(), true);
      await assert.rejects(inbox.recoverWriter(observed), /Session writer changed/);
      assert.equal(second.fence(), true);
    } finally { await second.close(); }
    const third = await inbox.claimWriter();
    await third.close();
  } finally { await first.close(); }
});

test("v5 migration preserves the saved provider's authority without creating another binding", async t => {
  const { inbox, state, statePath } = await fixture(t);
  await inbox.accept(state, message);
  const github = await inbox.peekState();
  assert.ok(hasGitHub(github));
  const { github: binding, ...shared } = github;
  const oldGitHub = { ...shared, ...binding, version: 5, provider: "github",
    config: { ...binding.config, provider: "github" } };
  await writeFile(statePath, JSON.stringify(oldGitHub));
  assert.deepEqual(JSON.parse(JSON.stringify(await inbox.peekState())), github);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).version, 5);
  assert.deepEqual(JSON.parse(JSON.stringify(await inbox.loadState())), github);
  assert.equal(await inbox.readArtifact(github.messages[message.id]), message.body);
  const telegram = telegramBinding(state).telegram;
  assert.ok(telegram.activatedAt);
  const oldTelegram = { ...shared, version: 5, provider: "telegram", ...telegram,
    config: { ...telegram.config, provider: "telegram", assignmentId: "e67ebca0-ab3e-4d7b-b88e-223323b78f41" } };
  await writeFile(statePath, JSON.stringify(oldTelegram));
  const migrated = await inbox.loadState();
  assert.ok(hasTelegram(migrated));
  assert.equal(migrated.github, undefined);
  assert.deepEqual(migrated.telegram, { ...telegram, config: { ...telegram.config, assignmentId: oldTelegram.config.assignmentId } });
  assert.deepEqual(migrated.messages, github.messages);
  assert.deepEqual(migrated.reactionTargets, github.reactionTargets);
});
