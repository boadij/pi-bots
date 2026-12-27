import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { hasSlack, isSlackRecord, type SlackStage, type SlackState } from "../extensions/core/model.ts";
import { slackButtonId, slackEventId, type SlackReply, type SlackSource } from "../extensions/slack/model.ts";
import { isDiscordRecord, hasDiscord, type DiscordState } from "../extensions/core/model.ts";
import { discordEventId, discordButtonId, discordFiles, resolveDiscordDestination, type DiscordSource, type DiscordReply } from "../extensions/discord/model.ts";
import { isPassiveDelivery, matchesStartup } from "../extensions/core/delivery.ts";
import { destinationProvider } from "../extensions/core/publication.ts";
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  containsHandle, isGitHubContext, matches, matchesDelivery as currentDelivery, matchesReception as currentReception,
  matchingOwnedReply as currentOwnedReply, receiptLabelName, receptionCutoff, receptionWindow as currentWindow,
} from "../extensions/github/model.ts";
import { semanticStem, publishImmutable, readRegular, readLocalUpload, resolveUploadPath } from "../extensions/core/artifacts.ts";
import { fileArtifact, validFileArtifact, safeFileName, digest, hasGitHub, hasTelegram, isTelegramRecord, isGitHubRecord } from "../extensions/core/model.ts";
import { envelope, Inbox, SessionWriterBusy, sameReplyRequest, readGlobalSettings, saveGlobalSettings } from "../extensions/core/inbox.ts";
import {
  matchesTelegramDelivery, matchesTelegramReception, migrateTelegramChat, updateConversationReception,
  updateConversationSenders, observeTelegram, pruneTelegramMetadata, parseTelegramDestination, telegramGeneral, knownTelegramMessage, resolveTelegramDestination, telegramEventId,
  telegramCallbackEventId, telegramKeyboardMarkup, telegramReactionEventId, telegramReference,
} from "../extensions/telegram/model.ts";
import type { GitHubState, BoundTelegramState } from "../extensions/core/model.ts";
import { GitHubContextIndex } from "../extensions/github/context.ts";
import type { GitHubRecord, GitHubReply, IncomingMessage, GitHubBinding } from "../extensions/github/model.ts";
import type { TelegramIncoming, TelegramReactionInput, TelegramReply } from "../extensions/telegram/model.ts";
import { normalizeTelegramMessage } from "../extensions/telegram/telegram.ts";
import {
  telegramFeedbackRetryAt, telegramFeedbackRecords, applyTelegramMembership, disconnectTelegramChat, telegramPeerSince, telegramConversationSnapshot,
} from "../extensions/telegram/model.ts";

type GitHubTestState = GitHubState & { messages: Record<string, GitHubRecord>; replies: Record<string, GitHubReply> };

async function readGitHub(inbox: Inbox): Promise<GitHubTestState> {
  const state = await inbox.loadState();
  assert.ok(hasGitHub(state));
  return state as GitHubTestState;
}

function matchesDelivery(record: GitHubRecord, body: string, state: GitHubState) {
  return currentDelivery(record, body, state.github.config, state.replies);
}
function matchesReception(message: IncomingMessage, state: GitHubState) {
  return currentReception(message, state.github, state.replies);
}
function matchingOwnedReply(snapshot: Parameters<typeof currentOwnedReply>[0], state: GitHubState) {
  return currentOwnedReply(snapshot, state.github.config, state.replies);
}
function receptionWindow(previous: GitHubState | undefined, config: GitHubBinding["config"], now?: Date) {
  return currentWindow(previous?.github, previous?.reactionTargets ?? {}, config, now);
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
  const state: GitHubTestState = {
    version: 6, sessionId, sessionFile, reactionTargets: {}, replies: {}, messages: {},
    github: {
      account: message.sender, active: true, activatedAt: cutoff, checkpoints: {},
      config: {
        handle: "@bot", sources: [message.source], repositories: [message.repository],
        authors: [message.sender], pollIntervalSeconds: 30, writesEnabled: true,
      },
    },
  };
  return { dir, sessionId, sessionDir, statePath, artifactPath, sessionFile, state, inbox: new Inbox(dir, sessionId, sessionFile) };
}

test("artifact names use safe bounded stems and binary references validate metadata", () => {
  assert.equal(semanticStem("\ufeff@bot\r\n~~~md\r\n# Hidden\r\n~~~\r\n## @bot Review\r\n", "fallback", "@bot"), "review");
  assert.equal(semanticStem("@bot Body", "fallback", "@bot", "@bot Title"), "title");
  assert.equal(semanticStem("@bot\n# CON\n# ../escape\nUsable", "fallback", "@bot"), "usable");
  assert.equal(semanticStem("@bot\n\u0000", "issue-123", "@bot", "雪"), "issue-123");
  assert.match(semanticStem("# " + "a".repeat(60), "fallback"), /^a{1,48}$/);

  const bytes = Buffer.from([255, 0, 254]);
  const ref = fileArtifact(bytes, safeFileName("../foo\\my report.pdf"));
  assert.equal(ref.fileName, "my_report.pdf");
  assert.ok(validFileArtifact(ref));
  assert.equal(safeFileName("a".repeat(120) + ".png"), "a".repeat(92) + ".png");
  for (const fileName of ["", ".", "..", "NUL.log", "Com1.txt.zip", "LPT9", "bad\nname", "../a", "x\\y", ".hidden", "end.", "x".repeat(97)]) {
    assert.ok(!validFileArtifact({ ...ref, fileName }));
    assert.throws(() => fileArtifact(bytes, fileName));
  }
  assert.equal(safeFileName("CON.pdf", "document.bin"), "document.bin");
  for (const change of [{ size: -1 }, { size: 0.1 }, { size: 50_000_001 }, { path: "unexpected" }, { digest: ref.digest.toUpperCase() }]) {
    assert.ok(!validFileArtifact({ ...ref, ...change }));
  }
});

test("bounded reads detect growth after fstat", async t => {
  const { dir } = await fixture(t);
  const path = join(dir, "growing");
  await writeFile(path, "a");
  const original = fs.open;
  const mock = t.mock.method(fs, "open", async (...args: Parameters<typeof original>) => {
    const handle = await original(...args);
    const read = handle.read.bind(handle);
    t.mock.method(handle, "read", async (...params: Parameters<typeof read>) => {
      await fs.appendFile(path, "b");
      return read(...params);
    }, { times: 1 });
    return handle;
  });
  syncBuiltinESMExports();
  try { await assert.rejects(readRegular(path, undefined, 1), /changed/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("local uploads follow ordinary aliases but exclude protected identities and unsafe files", async t => {
  const { dir } = await fixture(t);
  const profile = join(dir, "profile");
  const transcript = join(dir, "session.jsonl");
  const source = join(dir, "source");
  await mkdir(profile);
  for (const file of [source, transcript, join(profile, "credentials")]) await writeFile(file, "abc");
  const read = (path: string) => readLocalUpload(path, [profile, transcript], 3);
  assert.deepEqual(await read(source), Buffer.from("abc"));
  assert.deepEqual(await read(resolveUploadPath("../source", profile)), Buffer.from("abc"));
  assert.equal(resolveUploadPath("~/report", dir), join(homedir(), "report"));
  const type = process.platform === "win32" ? "junction" : "dir";
  const alias = join((await fixture(t)).dir, "alias");
  await symlink(dir, alias, type);
  await symlink(profile, join(dir, "private"), type);
  assert.deepEqual(await read(join(alias, "source")), Buffer.from("abc"));
  await assert.rejects(readLocalUpload(source, [], 2));
  await assert.rejects(readLocalUpload(source, [join(alias, "source")], 3));
  for (const path of [dir, transcript, join(profile, "credentials"), join(dir, "private", "credentials"), "source", source + "\0", source + "\ud800"]) {
    await assert.rejects(read(path));
  }
  if (process.platform === "win32") {
    for (const path of ["\\\\?\\C:\\source", "\\\\server\\share", "C:source", "NUL/../source", "source:stream", "source."]) {
      assert.throws(() => resolveUploadPath(path, dir));
      await assert.rejects(read(path));
    }
  }
  await link(source, join(dir, "copy"));
  await assert.rejects(read(source));
});

test("literal handles respect case, Unicode boundaries and qualified segments", () => {
  for (const body of ["`@bot`", "@bot: Hello", "Note:@bot", "@bot:manager @bot"]) {
    assert.ok(containsHandle(body, "@bot"), body);
  }
  for (const body of ["@Bot", "é@bot", "@@bot", "@bot２", "@bot_", "@bot-next", "@bot:雪", "@bot:２", "@bot:manager"]) {
    assert.ok(!containsHandle(body, "@bot"), body);
  }
  assert.ok(containsHandle("(!review[.]+) now", "!review[.]+"));
  assert.ok(!containsHandle("anything", ""));
  assert.ok(containsHandle("@bot:雪: Hello", "@bot:雪"));
  assert.ok(containsHandle("@bot:manager:backup.", "@bot:manager:backup"));
  assert.ok(!containsHandle("@bot:manager:backup", "@bot:manager"));
  assert.ok(!containsHandle("@bot:manager", "manager"));
  assert.ok(containsHandle("Note: manager", "manager"));
});

test("matching requires every category and uses immutable identities", async (t) => {
  const { state: { github: { config } } } = await fixture(t);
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
  ]) assert.equal(await inbox.acceptGitHub(state, rejected), false);
  assert.deepEqual(await readdir(dir), []);
  assert.equal(await inbox.acceptGitHub(state, message), true);
});

test("GitHub attachments bind exact outcomes to unchanged Markdown and verify snapshots on reuse", async t => {
  const { state, inbox, dir } = await fixture(t);
  const urls = [1, 2, 3, 4, 5].map(id => "https://github.com/user-attachments/files/" + id + "/report.pdf");
  const request = { ...message, body: message.body + urls.join("\r\n") };
  const bytes = Buffer.from([255, 0, 254]);
  const artifact = fileArtifact(bytes, "report.pdf");
  const file = { url: urls[0], status: "available", bytes, fileName: artifact.fileName } as const;
  const failures = urls.slice(1, 4).map(url => ({ url, status: "unavailable", reason: "limit" } as const));
  const items = [file, ...failures];
  const acquire = (results = items, omitted = 1, fence?: () => void) => inbox.acceptGitHubBatch(state, [request], [], fence,
    new Map([[request.id, { items: results, omitted }]]));
  assert.ok(inbox.canAcceptGitHub(state, request));
  await assert.rejects(acquire([...items].reverse()), /references mismatch/);
  await assert.rejects(acquire(items, 0), /references mismatch/);
  const oversized = [file, { url: urls[1], status: file.status, artifact: { ...artifact, size: 20_000_000 } }, ...failures.slice(1)];
  await assert.rejects(inbox.acceptGitHubBatch(state, [request], [], undefined,
    new Map([[request.id, { items: oversized, omitted: 1 }]])), /Invalid GitHub attachments/);
  await assert.rejects(acquire(items, 1, () => { throw new Error("fenced"); }), /fenced/);
  assert.deepEqual(await readdir(dir), []);
  assert.deepEqual(await acquire(), [request]);
  const loaded = await readGitHub(inbox);
  const record = loaded.messages[request.id];
  assert.ok(!isGitHubContext(record));
  const saved = [{ url: file.url, status: file.status, artifact }, ...failures];
  assert.deepEqual(record.source.attachments, { accountId: state.github.account.id, items: saved, omitted: 1 });
  assert.equal(await inbox.readArtifact(record), request.body);
  const path = inbox.exposedFilePath(artifact);
  assert.deepEqual(await readFile(path), bytes);
  const text = envelope(record, "@bot", request.body, undefined, undefined, ref => inbox.exposedFilePath(ref));
  assert.ok(text.includes(JSON.stringify(path)) && text.includes(artifact.digest) && text.endsWith(request.body));
  assert.match(text, /"reason":"limit"/);
  assert.match(text, /Additional attachments omitted: 1/);
  assert.equal(inbox.canAcceptGitHub(loaded, request), false);
  await writeFile(path, Buffer.from([1, 2, 3]));
  const next = { ...request, id: "second", contentId: "second" };
  await assert.rejects(inbox.acceptGitHubBatch(loaded, [next], [], undefined,
    new Map([[next.id, { items: saved, omitted: 1 }]])), /File artifact mismatch/);
  assert.equal((await readGitHub(inbox)).messages[next.id], undefined);
});

test("orphaned artifacts are reused only when bytes match", async (t) => {
  const { dir, state, inbox, artifactPath } = await fixture(t);
  await mkdir(dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, "conflict");
  await assert.rejects(inbox.acceptGitHub(state, message), /artifact conflict/);
  assert.equal(await readFile(artifactPath, "utf8"), "conflict");
  assert.equal(await inbox.loadState(), undefined);
  assert.deepEqual(state.messages, {});
  await writeFile(artifactPath, message.body);
  const files = join(dir, "pi-bots", "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  const occupied = join(files, "request.md");
  const alias = join(files, "request-2.md");
  await writeFile(occupied, message.body); // Identical bytes but a different inode.
  await link(artifactPath, alias); // Publication interrupted before state save.
  const previous = await stat(artifactPath);
  assert.equal(await inbox.acceptGitHub(state, message), true);
  assert.equal((await stat(artifactPath)).ino, previous.ino);
  assert.equal(inbox.exposedPath(state.messages[message.id]), alias);
  assert.equal((await stat(alias)).ino, previous.ino);
  assert.notEqual((await stat(occupied)).ino, previous.ino);
  assert.deepEqual((await readdir(files)).sort(), ["request-2.md", "request.md"]);
});

test("qualified requests use the current address but dispatch preserves exact receipt identity", async t => {
  const { inbox, state, artifactPath, statePath } = await fixture(t);
  state.github.config.handle = "@bot:manager";
  const request = { ...message, body: "@bot:manager Review this." };
  assert.equal(await inbox.acceptGitHub(state, request), true);
  const pending = await readGitHub(inbox);
  const record = pending.messages[request.id];
  assert.ok(matchesDelivery(record, request.body, pending));
  assert.ok(!matchesDelivery(record, request.body, { ...pending, github: { ...pending.github, config: { ...pending.github.config, handle: "@bot" } } }));
  const exposed = inbox.exposedPath(record);
  const original = envelope(record, pending.github.config.handle, await inbox.readArtifact(record), exposed);
  assert.ok(original.endsWith("\n\n" + request.body));
  assert.ok(original.includes("Delivery ID: " + record.deliveryId));
  assert.ok(original.includes("Artifact: " + exposed));
  record.status = "dispatching";
  record.dispatchedAt = cutoff;
  record.envelopeDigest = digest(original);
  await inbox.saveState(pending);
  pending.github.config.handle = "@bot";
  await inbox.saveState(pending);
  await writeFile(artifactPath, "tampered");
  const resumed = (await readGitHub(inbox));
  const attempt = resumed.messages[request.id];
  assert.equal(attempt.status, "dispatching");
  assert.equal(attempt.envelopeDigest, digest(original));
  assert.notEqual(attempt.envelopeDigest, digest(envelope(attempt, resumed.github.config.handle, request.body, inbox.exposedPath(attempt))));
  await assert.rejects(inbox.readArtifact(attempt), /digest mismatch/);
  attempt.status = "uncertain";
  await inbox.saveState(resumed);
  assert.equal((await inbox.loadState())?.messages[request.id].status, "uncertain");

  for (const invalid of [{ dispatchedAt: undefined }, { dispatchedAt: "yesterday" }, { envelopeDigest: undefined }, { envelopeDigest: "bad" }]) {
    pending.messages[request.id] = { ...record, status: "dispatching", ...invalid };
    await assert.rejects(inbox.saveState(pending), /Invalid inbox record/);
    await writeFile(statePath, JSON.stringify(pending));
    await assert.rejects(inbox.loadState(), /Invalid inbox record/);
    await rm(statePath);
  }
});

test("a fresh session can bind once to its exact transcript", async (t) => {
  const { inbox, dir, sessionId, state } = await fixture(t);
  const fresh = new Inbox(dir, sessionId, undefined);
  delete state.sessionFile;
  assert.equal(await fresh.loadState(), undefined);
  await fresh.saveState(state);
  const unbound = await inbox.loadState();
  assert.ok(unbound);
  assert.equal(unbound.sessionFile, undefined);
  await inbox.saveState(unbound);
  assert.equal((await inbox.loadState())?.sessionFile, join(dir, "session.jsonl"));
  await assert.rejects(fresh.loadState(), /different Pi session/);
  const other = new Inbox(dir, sessionId, join(dir, "different.jsonl"));
  await assert.rejects(other.loadState(), /different Pi session/);
  await assert.rejects(other.saveState(state), /different Pi session/);
  assert.equal(await new Inbox(dir, "fork-id", join(dir, "fork.jsonl")).loadState(), undefined);
  assert.throws(() => new Inbox(dir, "../escape", undefined), /Invalid Pi session ID/);
});

test("corrupt state and substituted artifact paths fail closed", async (t) => {
  const { dir, inbox, state, statePath, artifactPath } = await fixture(t);
  await inbox.acceptGitHub(state, message);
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
  await assert.rejects(inbox.loadState(), /Invalid inbox record/);
  await writeFile(statePath, "{invalid");
  await assert.rejects(inbox.loadState(), /Malformed inbox state/);
  await assert.rejects(inbox.saveState(state), /Malformed inbox state/);
  assert.equal(await readFile(statePath, "utf8"), "{invalid");
});

test("reception history rejects malformed, mismatched and out-of-order snapshots", async t => {
  const { inbox, state, statePath } = await fixture(t);
  await inbox.saveState(state);
  const { pollIntervalSeconds: _, ...scope } = state.github.config;
  const snapshot = { cutoff, scope };
  for (const priorScopes of [
    [null], [{ ...snapshot, cutoff: "yesterday" }], [{ ...snapshot, cutoff: "2027-01-01T00:00:00Z" }],
    [{ ...snapshot, scope: { ...scope, handle: "different" } }], [{ ...snapshot, scope: { ...scope, authors: [null] } }],
    [snapshot, { ...snapshot, cutoff: "2026-01-01T00:00:00Z" }],
  ]) {
    await writeFile(statePath, JSON.stringify({ ...state, github: { ...state.github, priorScopes } }));
    await assert.rejects(inbox.loadState(), /Invalid GitHub inbox binding/);
  }
});

const issue: IncomingMessage = { ...message, id: "I", contentId: "I", source: "issue", title: "Ask @bot", body: "" };
const edit = (editId: string): IncomingMessage => ({ ...issue, id: "edit:" + editId, trigger: { kind: "edited", editId } });
const label = (eventId: string, name = "@bot"): IncomingMessage => ({
  ...issue, id: "label:" + eventId, title: "No mention", trigger: { kind: "labeled", eventId, label: name },
});

test("title and label address empty artifacts; same bytes do not merge distinct actions", async t => {
  const { inbox, state } = await fixture(t);
  state.github.config.sources = ["issue", "discussion"];
  assert.equal(await inbox.acceptGitHub(state, { ...issue, source: "discussion", thread: { ...issue.thread, kind: "discussion" } }), false);
  assert.equal(await inbox.acceptGitHub(state, { ...label("E", "@Bot"), title: issue.title, body: "@bot" }), false);
  assert.equal(await inbox.acceptGitHub(state, { ...label("E"), sender: { ...issue.sender, id: "different" } }), false);
  const rename: IncomingMessage = { ...issue, id: "rename:E", trigger: { kind: "renamed", eventId: "E" } };
  const actions = [issue, edit("E"), edit("F"), rename, label("E"), label("F")];
  assert.deepEqual(await inbox.acceptGitHubBatch(state, actions), actions);
  const loaded = (await readGitHub(inbox));
  assert.equal(Object.keys(loaded.messages).length, actions.length);
  assert.equal(new Set(Object.values(loaded.messages).map(record => record.artifactPath)).size, actions.length);
  for (const action of actions) {
    const record = loaded.messages[action.id];
    const body = await inbox.readArtifact(record);
    assert.equal(body, "");
    assert.equal(record.contentDigest, digest(""));
    assert.ok(isGitHubRecord(record) && !isGitHubContext(record));
    assert.equal(matches({ ...record.source, body }, { ...loaded.github.config, handle: "@replacement" }), false);
  }
  assert.deepEqual(await inbox.acceptGitHubBatch(loaded, actions), []);
});

test("all actions use the same continuously authorized scope cutoff", async t => {
  const { state } = await fixture(t);
  state.github.config.sources = ["issue"];
  const sender = { id: "B", login: "new" };
  const config = { ...state.github.config, authors: [...state.github.config.authors, sender] };
  const { reactionTargets, ...window } = receptionWindow(state, config, new Date("2026-11-30T12:00:03.000Z"));
  const next = { ...state, reactionTargets, github: { ...state.github, config, ...window } };
  for (const action of [issue, edit("E"), label("E")]) {
    assert.equal(matchesReception(action, next), true);
    assert.equal(matchesReception({ ...action, sender }, next), false);
    assert.equal(matchesReception({ ...action, triggeredAt: next.github.activatedAt, sender }, next), true);
  }
  assert.equal(receptionWindow(next, next.github.config).activatedAt, next.github.activatedAt);
  assert.equal(receptionWindow(undefined, state.github.config, new Date("2026-11-30T12:00:00Z")).activatedAt, cutoff);
});

test("independent sessions store exact private artifacts and allocate distinct public hard links", async t => {
  const { dir, inbox, state, artifactPath, statePath, sessionDir } = await fixture(t);
  const otherState = { ...structuredClone(state), sessionId: "session-2", sessionFile: join(dir, "other.jsonl") };
  const other = new Inbox(dir, otherState.sessionId, otherState.sessionFile);
  const files = join(dir, "pi-bots", "files");
  assert.deepEqual(await Promise.all([inbox.acceptGitHub(state, message), other.acceptGitHub(otherState, message)]), [true, true]);
  const inodes = [];
  const loaded = await readGitHub(inbox);
  for (const [session, saved] of [[inbox, loaded], [other, await readGitHub(other)]] as const) {
    const record = saved.messages[message.id];
    const path = session.exposedPath(record);
    assert.equal(dirname(path), files);
    const { dev, ino } = await stat(path, { bigint: true });
    const canonical = await stat(record.artifactPath, { bigint: true });
    assert.deepEqual([dev, ino], [canonical.dev, canonical.ino]);
    inodes.push(ino);
    assert.deepEqual(await readFile(path), Buffer.from(message.body));
    assert.equal(await session.acceptGitHub(saved, message), false);
  }
  assert.notEqual(inodes[0], inodes[1]);
  const record = loaded.messages[message.id];
  assert.equal(record.status, "pending");
  assert.equal(record.artifactPath, artifactPath);
  assert.equal(record.contentDigest, digest(message.body));
  assert.equal(Object.hasOwn(record.source, "body"), false);
  assert.equal(await inbox.readArtifact(record), message.body);
  if (process.platform !== "win32") {
    for (const path of [artifactPath, statePath, sessionDir]) assert.equal((await stat(path)).mode & 0o077, 0);
    assert.equal((await stat(files)).mode & 0o777, 0o700);
  }
  const revision: IncomingMessage = { ...message, id: "edit:R", trigger: { kind: "edited", editId: "R" } };
  assert.equal(await inbox.acceptGitHub(loaded, revision), true);
  assert.equal(inbox.exposedPath(loaded.messages[revision.id]), join(files, "request-3.md"));
  assert.deepEqual((await readdir(files)).sort(), ["request-2.md", "request-3.md", "request.md"]);
  record.status = "discarded";
  await inbox.saveState(loaded);
  assert.equal(await inbox.acceptGitHub(loaded, { ...message, body: "@bot changed" }), false);
  assert.equal(await inbox.readArtifact(record), message.body);
  assert.equal((await inbox.loadState())?.messages[message.id].deliveryId, record.deliveryId);
});

test("a missing committed alias stays reserved across independent sessions", async t => {
  const { dir, inbox, state } = await fixture(t);
  const otherState = { ...structuredClone(state), sessionId: "session-2", sessionFile: join(dir, "other.jsonl") };
  const other = new Inbox(dir, otherState.sessionId, otherState.sessionFile);
  const files = join(dir, "pi-bots", "files");
  assert.equal(await inbox.acceptGitHub(state, message), true);
  const record = state.messages[message.id];
  const path = inbox.exposedPath(record);
  assert.equal(path, join(files, "request.md"));
  await rm(path);

  const second = { ...message, id: "second", contentId: "second", body: "# Request\n\n@bot another request\n" };
  assert.equal(await other.acceptGitHub(otherState, second), true);
  const otherPath = other.exposedPath(otherState.messages[second.id]);
  assert.equal(otherPath, join(files, "request-2.md"));

  assert.equal(await inbox.readArtifact(record), message.body);
  assert.deepEqual(await readFile(path), Buffer.from(message.body));
  assert.deepEqual(await readFile(otherPath), Buffer.from(second.body));
  assert.equal((await stat(path)).ino, (await stat(record.artifactPath)).ino);
});

test("committed aliases reject substitutions and unsafe basenames", async t => {
  const { inbox, state, statePath } = await fixture(t);
  assert.equal(await inbox.acceptGitHub(state, message), true);
  const record = (await readGitHub(inbox)).messages[message.id];
  const path = inbox.exposedPath(record);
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
  assert.equal(await inbox.acceptGitHub(state, second), true);
  await writeFile(statePath, JSON.stringify({ ...state, messages: {
    ...state.messages, [second.id]: { ...state.messages[second.id], fileName: record.fileName },
  } }));
  await assert.rejects(inbox.loadState());
  for (const fileName of ["../request.md", "/request.md", "a\\request.md", "con.md", "request.md.md", "", 42, null]) {
    await writeFile(statePath, JSON.stringify({ ...state, messages: { [message.id]: { ...record, fileName } } }));
    await assert.rejects(inbox.loadState(), /Invalid inbox record/);
  }
});

test("unsafe shared files directory prevents acceptance without persisting a record", async t => {
  const { dir, inbox, state } = await fixture(t);
  const root = join(dir, "pi-bots");
  await mkdir(root);
  await writeFile(join(root, "files"), "not a directory");
  await assert.rejects(inbox.acceptGitHub(state, message));
  assert.deepEqual(state.messages, {});
  assert.equal(await inbox.loadState(), undefined);
  assert.equal(await readFile(join(root, "files"), "utf8"), "not a directory");
});

const reacted = (reactionId: string, target: IncomingMessage = message): IncomingMessage => ({
  ...target, id: "reaction:" + reactionId, sender: message.sender,
  trigger: { kind: "reacted", reactionId, reaction: "HEART" },
});

test("reactions authorize their own actor and own target addressing; deduplicate only action IDs", async t => {
  const { inbox, state } = await fixture(t);
  state.github.config.sources = ["issue_comment", "issue"];
  const target = { ...message, sender: { id: "stranger", login: "unlisted" } };
  assert.equal(await inbox.acceptGitHub(state, target), false);
  assert.equal(await inbox.acceptGitHub(state, reacted("R1", { ...target, title: "Parent @bot", body: "unaddressed" })), false);
  const action = reacted("R1", target);
  assert.equal(await inbox.acceptGitHub(state, { ...action, id: "R1" }), false);
  assert.equal(await inbox.acceptGitHub(state, { ...action, trigger: { kind: "reacted", reactionId: "label:E", reaction: "HEART" } }), false);
  assert.equal(await inbox.acceptGitHub(state, { ...action, trigger: { kind: "reacted", reactionId: "R1", reaction: "EYES" } } as unknown as IncomingMessage), false);
  assert.equal(await inbox.acceptGitHub(state, { ...action, sender: target.sender }), false);
  assert.equal(await inbox.acceptGitHub(state, action), true);
  assert.equal(await inbox.acceptGitHub(state, action), false);
  assert.equal(await inbox.acceptGitHub(state, reacted("R2", target)), true);
  assert.equal(await inbox.acceptGitHub(state, reacted("R3", issue)), true);
  const record = (await readGitHub(inbox)).messages[action.id];
  const body = await inbox.readArtifact(record);
  assert.equal(body, target.body);
  assert.match(envelope(record, state.github.config.handle, body), /Sender: sender \(authorized sender\)\nTrigger: reaction ❤️ \(HEART\)/);
  assert.ok(envelope(record, state.github.config.handle, body).includes("Target URL: " + target.url));
  assert.ok(envelope(record, state.github.config.handle, body).endsWith(body));
});

test("reaction window follows continuously eligible identity scopes", async t => {
  const { state } = await fixture(t);
  const at = "2026-11-30T12:00:02.000Z";
  const action = reacted("R");
  state.github.activatedAt = at;
  state.reactionTargets[action.contentId] = { contentId: action.contentId, repository: action.repository,
    source: action.source, thread: action.thread, checkpointAt: "2026-11-30T12:00:20.000Z" };
  assert.equal(matchesReception(action, state), false);
  assert.equal(matchesReception({ ...action, triggeredAt: at }, state), true);
  const window = (previous: GitHubTestState, config: GitHubBinding["config"], now = at) => {
    const { reactionTargets, ...next } = receptionWindow(previous, config, new Date(now));
    return { ...previous, reactionTargets, github: { ...previous.github, config, ...next } };
  };
  assert.deepEqual(window(state, { ...state.github.config, writesEnabled: false, receiptLabelSuffix: "seen" }).reactionTargets, state.reactionTargets);
  assert.equal(window({ ...state, github: { ...state.github, active: false } }, state.github.config).github.activatedAt, state.github.activatedAt);
  for (const config of [
    { ...state.github.config, authors: [] }, { ...state.github.config, sources: [] },
    { ...state.github.config, repositories: [] }, { ...state.github.config, threads: [] },
  ]) {
    const restricted = window(state, config);
    const restored = window(restricted, state.github.config, "2026-11-30T12:00:05.000Z");
    assert.equal(matchesReception({ ...action, triggeredAt: at }, restored), false);
    assert.equal(matchesReception({ ...action, triggeredAt: restored.github.activatedAt }, restored), true);
    assert.equal(restricted.reactionTargets[action.contentId].checkpointAt, restricted.github.activatedAt);
  }
  const replaced = window(state, { ...state.github.config, handle: "#next" });
  assert.equal(replaced.github.priorScopes, undefined);
  assert.equal(replaced.reactionTargets[action.contentId].checkpointAt, undefined);
  assert.equal(matchesReception({ ...action, body: "#next", triggeredAt: replaced.github.activatedAt }, replaced), true);
});

const contextSince = "2020-01-01T00:00:00.000Z";
const coverage = { contextSince, accountId: "A", rootId: "root", commentsThrough: cutoff, status: "bounded" as const };
function request(id: string) {
  return { ...message, id, contentId: id, snapshot: { publishedAt: cutoff, rootId: "root", author: { ...message.sender, kind: "user" as const } } };
}
function contribution(id: string, body = "Earlier") {
  const { repository, source, thread, url, snapshot } = request(id);
  return { contentId: id, repository, source, thread, url, body,
    snapshot: { ...snapshot, author: { id: "other", kind: "bot" as const, login: "peer" } } };
}

test("GitHub context commits with the first eligible action, validates its immutable chain, and fences grants", async t => {
  const { inbox, state } = await fixture(t);
  state.github.config.contextSince = contextSince;
  await inbox.saveState(state);
  const a = contribution("a");
  const batch = [request("b"), request("c")];
  const groups = [{ coverage, candidates: [a, a, contribution("same-text"), ...batch] }];
  await assert.rejects(inbox.acceptGitHubBatch(state, batch, groups, () => { throw new Error("fenced"); }), /fenced/);
  assert.deepEqual(state.messages, {});
  assert.deepEqual((await readGitHub(inbox)).messages, {});
  assert.deepEqual(await inbox.acceptGitHubBatch(state, batch, groups), batch);
  assert.equal(Object.keys(state.messages).length, 4);
  const contexts = Object.values(state.messages).filter(isGitHubRecord).filter(isGitHubContext);
  assert.equal(contexts.length, 2);
  for (const record of contexts) {
    assert.equal(record.source.requestId, "b");
    assert.equal(await inbox.readArtifact(record), a.body);
  }
  const index = new GitHubContextIndex(state);
  assert.equal(index.commentsThrough("root"), cutoff);
  assert.equal(index.classify(a), "known");
  assert.equal(index.classify({ ...a, body: "conflicting" }), "partial");
  const [first] = contexts;
  for (const change of [{ contentDigest: digest("forged") }, { feedback: {} },
    { source: { ...first.source, requestId: "c" } }, { source: { ...first.source, accountId: "other" } }]) {
    const messages = { ...state.messages, [first.messageId]: { ...first, ...change } };
    await assert.rejects(inbox.saveState({ ...state, messages } as GitHubState), /Invalid/);
  }
  for (const status of ["discarded", "dispatching", "uncertain"] as const) {
    const messages = { ...state.messages, [first.messageId]: { ...first, status } };
    assert.equal(new GitHubContextIndex({ ...state, messages }).classify(a), "partial");
  }
  const loaded = await readGitHub(inbox);
  await inbox.acceptGitHubBatch(loaded, [request("d")], groups);
  assert.equal(Object.keys(loaded.messages).length, 5);
  loaded.github.config.contextSince = "2021-01-01T00:00:00.000Z";
  await inbox.saveState(loaded);
  assert.equal(new GitHubContextIndex(loaded).commentsThrough("root"), undefined);
  await inbox.acceptGitHubBatch(loaded, [request("e")], [{ coverage, candidates: [contribution("stale")] }]);
  assert.equal(Object.keys(loaded.messages).length, 6);
  assert.ok(!("contextCoverage" in loaded.messages.e.source));
});

test("verified edits, observed title reversions and ownership use snapshot identity, not action or text identity", async t => {
  const { inbox, state } = await fixture(t);
  state.github.config.contextSince = contextSince;
  state.github.config.sources.push("issue");
  const reply = { ...publishedReply(), handle: "@previous" };
  state.replies[reply.id] = reply;
  const own = { ...request(reply.contentId), body: "Exact reply café\r\n" };
  const index = new GitHubContextIndex(state);
  assert.equal(index.classify(own), "known");
  assert.equal(index.classify({ ...own, contentId: "unregistered" }), "new");
  assert.equal(index.classify({ ...own, snapshot: { ...own.snapshot, edit: { id: "edit", editor: message.sender, at: cutoff } } }), "new");
  delete state.replies[reply.id];
  await inbox.acceptGitHub(state, message);
  assert.equal(new GitHubContextIndex(state).classify(request(message.contentId)), "known");
  for (const [i, title] of ["A", "B", "A"].entries()) {
    const root = { ...contribution("root"), source: "issue" as const, title };
    const edit = { id: String(i), editor: message.sender, at: new Date(Date.parse(cutoff) + i * 1000).toISOString() };
    const comment = contribution("old", title);
    const candidates = [root, { ...comment, snapshot: { ...comment.snapshot, edit } }];
    await inbox.acceptGitHubBatch(state, [request("req" + i)], [{ coverage, candidates }]);
    assert.equal(new GitHubContextIndex(state).knownRoot("root")?.title, title);
  }
  assert.equal(Object.keys((await readGitHub(inbox)).messages).length, 10);
});

test("enabling context does not replay a delivered review comment when relationship and diff evidence becomes available", async t => {
  const { inbox, state } = await fixture(t);
  state.github.config.sources = ["review_comment"];
  const inline = (id: string) => ({ ...request(id), source: "review_comment" as const,
    thread: { ...message.thread, kind: "pull_request" as const }, url: "https://github.com/owner/repo/pull/123#discussion_r456" });
  const original = inline("original");
  assert.ok(await inbox.acceptGitHub(state, original));
  const record = state.messages.original;
  Object.assign(record, { status: "delivered", deliveredAt: cutoff, dispatchedAt: cutoff,
    envelopeDigest: digest(envelope(record, "@bot", original.body, inbox.exposedPath(record))) });
  state.github.config.contextSince = contextSince;
  await inbox.saveState(state);
  const enriched = { ...original, snapshot: { ...original.snapshot, parentId: "parent", reviewId: "review", path: "a.ts", diffHunk: "A" } };
  const followUp = async (id: string, diffHunk: string, count: number) => {
    const loaded = await readGitHub(inbox);
    const action = inline(id);
    const candidate = { ...enriched, snapshot: { ...enriched.snapshot, diffHunk } };
    assert.deepEqual(await inbox.acceptGitHubBatch(loaded, [action], [{ coverage, candidates: [candidate] }]), [action]);
    const passive = Object.values(loaded.messages).filter(isGitHubRecord).filter(isGitHubContext);
    assert.equal(passive.length, count);
    return loaded;
  };
  const loaded = await followUp("first", "A", 0);
  const index = new GitHubContextIndex(loaded);
  assert.equal(index.classify(enriched), "known");
  const edit = { id: "native-edit", editor: message.sender, at: cutoff };
  assert.equal(index.classify({ ...enriched, snapshot: { ...enriched.snapshot, edit } }), "new");
  // An independent action can retain richer evidence, followed by another without the optional fields.
  assert.ok(await inbox.acceptGitHub(loaded, reacted("rich", enriched)));
  assert.ok(await inbox.acceptGitHub(loaded, reacted("sparse", original)));
  await followUp("unchanged", "A", 0);
  await followUp("changed", "B", 1);
  await followUp("same", "B", 1);
  await followUp("reverted", "A", 2);
});

test("GitHub context caps rendered UTF-8 bytes, raw bytes and count without advancing incomplete coverage", async t => {
  for (const body of ["small", "雪".repeat(9000)]) {
    const { inbox, state } = await fixture(t);
    state.github.config.contextSince = contextSince;
    const candidates = Array.from({ length: 17 }, (_, i) => contribution("candidate" + i, body));
    const wrong = contribution("outside");
    wrong.snapshot.rootId = "other";
    await inbox.acceptGitHubBatch(state, [request("action")], [{ coverage,
      candidates: [wrong, contribution("oversize", "x".repeat(128 * 1024 + 1)), ...candidates] }]);
    const contexts = Object.values(state.messages).filter(isGitHubRecord).filter(isGitHubContext);
    assert.equal(contexts.length, body === "small" ? 16 : 7);
    let rendered = 0;
    for (const record of contexts) {
      assert.equal(await inbox.readArtifact(record), body);
      rendered += Buffer.byteLength(envelope(record, "", body, inbox.exposedPath(record)));
    }
    assert.ok(rendered <= 64 * 1024);
    t.diagnostic(contexts.length + " passive envelopes: " + rendered + " UTF-8 bytes");
    const { source } = state.messages.action;
    assert.ok("contextCoverage" in source && source.contextCoverage?.status === "partial" && !source.contextCoverage.commentsThrough);
  }
});

function publishedReply(): Extract<GitHubReply, { status: "published" }> {
  return {
    provider: "github", id: "tool-1", accountId: "A", handle: "@bot", repository: message.repository, thread: message.thread,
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
  assert.equal(await inbox.acceptGitHub(state, action), false);
  state.replies[reply.id] = reply;
  state.reactionTargets[reply.contentId] = { repository: target.repository, thread: target.thread,
    contentId: reply.contentId, source: target.source };
  assert.equal(await inbox.acceptGitHub(state, action), false);
  await inbox.saveState(state);
  assert.deepEqual(matchingOwnedReply(snapshot, state), { ...reply, provider: "github" });
  const unrelated: TelegramReply = { provider: "telegram", id: reply.id, target: { botId: "710", chatId: "42", messageId: 7 },
    status: "publishing", bodyDigest: reply.bodyDigest, startedAt: reply.startedAt };
  const mixed = { ...state, replies: { unrelated, [reply.id]: { ...reply, provider: "github" as const } } };
  assert.deepEqual(matchingOwnedReply(snapshot, mixed), { ...reply, provider: "github" });
  const foreign = { ...mixed, replies: { [reply.id]: unrelated } };
  assert.equal(matchingOwnedReply(snapshot, foreign), undefined);
  assert.equal(matchesReception(action, foreign), false);
  assert.equal(matchingOwnedReply({ ...snapshot, revisionAt: cutoff }, state), undefined);
  assert.equal(matchingOwnedReply({ ...snapshot, body: target.body.trim() }, state), undefined);
  assert.equal(matchingOwnedReply({ ...snapshot, sender: { id: "different", login: "sender" } }, state), undefined);
  assert.equal(await inbox.acceptGitHub(state, { ...action, thread: { ...target.thread, number: 125 } }), false);
  assert.equal(await inbox.acceptGitHub(state, { ...action, body: "Different" }), false);
  await assert.rejects(new Inbox(dir, "other-session", sessionFile).acceptGitHub(state, action), /different Pi session/);
  const pendingAction = { ...action, id: "reaction:Pending", trigger: { ...action.trigger, reactionId: "Pending" } };
  assert.equal(await inbox.acceptGitHub(state, pendingAction), true);
  const switched = { ...state, github: { ...state.github, accountLogin: "new-bot", account: { login: "new-bot", id: "new" } } };
  assert.deepEqual(matchingOwnedReply(snapshot, switched), { ...reply, provider: "github" });
  assert.equal(matchingOwnedReply({ ...snapshot, sender: switched.github.account }, switched), undefined);
  assert.equal(matchingOwnedReply({ ...snapshot, publishedAt: "2026-11-30T12:00:00Z" }, switched), undefined);
  assert.equal(await inbox.acceptGitHub(switched, action), false); // Current authority has not been persisted yet.
  await inbox.saveState(switched);
  assert.equal(await inbox.acceptGitHub(state, action), false);
  assert.equal(await inbox.acceptGitHub({ ...switched, replies: { [reply.id]: { ...reply, accountId: "forged" } } }, action), false);
  assert.equal(await inbox.acceptGitHub(switched, action), true);
  const loaded = (await readGitHub(inbox));
  assert.equal(matchesDelivery(loaded.messages[pendingAction.id], target.body, loaded), true);
  const record = loaded.messages[action.id];
  assert.equal(await inbox.readArtifact(record), target.body);
  assert.equal(matchesDelivery(record, target.body, loaded), true);
  assert.equal(loaded.github.accountLogin, "new-bot");
  assert.deepEqual(loaded.github.config.authors, state.github.config.authors);
  assert.equal(matchesDelivery(record, target.body, { ...loaded, github: { ...loaded.github, config: { ...loaded.github.config, authors: [] } } }), false);
  const other = { ...loaded, github: { ...loaded.github, config: { ...loaded.github.config, handle: "@other" } } };
  assert.equal(matchesDelivery(record, target.body, other), false);
  assert.equal(matchesReception(reacted("R2", { ...target, body: "@other" }), other), true);
});

test("current feedback ownership and interrupted publication recovery remain durable", async t => {
  const { inbox, state, statePath } = await fixture(t);
  assert.equal(await inbox.acceptGitHub(state, message), true);
  const record = state.messages[message.id];
  Object.assign(record, { status: "delivered", deliveredAt: cutoff, dispatchedAt: cutoff, envelopeDigest: digest("confirmed") });
  const labelName = receiptLabelName("seen")!;
  record.feedback = { handle: state.github.config.handle, eyes: { status: "attempted", accountId: "historical" },
    label: { name: labelName, status: "applied", accountId: "historical" } };
  const reply = publishedReply();
  const { contentId, url: _url, publishedAt: _published, ...intent } = reply;
  state.replies[reply.id] = { ...intent, status: "publishing" };
  const reviewed = { ...intent, status: "uncertain" as const, reviewedAt: cutoff };
  const review = { ...state, replies: { [reply.id]: reviewed } };
  await assert.rejects(inbox.saveState(review), /reviewed reply intent/);
  await inbox.saveState(state);
  await assert.rejects(inbox.saveState(review), /replace reply intent/);
  const recovered = await readGitHub(inbox);
  assert.deepEqual(recovered, { ...state, replies: { [reply.id]: { ...intent, status: "uncertain" } } });
  assert.equal(await inbox.readArtifact(recovered.messages[message.id]), message.body);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), recovered);
  await assert.rejects(inbox.saveState({ ...recovered, reactionTargets: { [contentId]: { contentId, repository: reply.repository,
    thread: reply.thread, source: message.source } }, replies: { [reply.id]: reply } }), /Cannot replace reply intent/);
  await inbox.saveState(review);
  assert.deepEqual(await readGitHub(inbox), review);
  await assert.rejects(inbox.saveState(recovered), /replace reply intent/);
  await assert.rejects(inbox.saveState({ ...state, replies: { [reply.id]: { ...reviewed, reviewedAt: "2031-02-01T00:00:00.000Z" } } }), /replace reply intent/);
  recovered.replies[reply.id] = reviewed;
  reply.id = "separate-publication";
  const target = { contentId, repository: reply.repository, thread: reply.thread, source: message.source };
  const registered = { ...recovered, reactionTargets: { [contentId]: target }, replies: { ...recovered.replies, [reply.id]: reply } };
  const currentRecord = registered.messages[message.id];
  currentRecord.feedback = { handle: state.github.config.handle, eyes: { status: "queued" },
    label: { name: labelName, status: "applied", accountId: "historical" } };
  await inbox.saveState(registered);
  assert.deepEqual(await inbox.loadState(), registered);
  const budget = { attempts: 1, firstAttemptAt: cutoff, retryAt: cutoff };
  const withEyes = (eyes: unknown) =>
    ({ ...registered, messages: { [message.id]: { ...currentRecord, feedback: { ...currentRecord.feedback, eyes } } } });
  const valid = withEyes({ status: "queued", recovery: budget });
  await writeFile(statePath, JSON.stringify(valid));
  assert.deepEqual(await inbox.loadState(), valid);
  for (const bad of [
    withEyes({ status: "applied", accountId: "historical", recovery: budget }),
    ...[null, {}, { ...budget, attempts: 0 }, { ...budget, attempts: 4 }, { ...budget, attempts: 1.1 },
      { ...budget, firstAttemptAt: cutoff.replace(".000Z", "Z") }, { ...budget, retryAt: "2000-01-01T00:00:00.000Z" },
      { ...budget, stop: "exhausted" }, { ...budget, error: "private details" },
      { attempts: 1, firstAttemptAt: cutoff, stop: "403" }, { attempts: 1, firstAttemptAt: cutoff },
    ].map(recovery => withEyes({ status: "queued", recovery })),
    { ...registered, github: { ...registered.github, activatedAt: "never" } },
    { ...registered, github: { ...registered.github, accountLogin: "--user" } },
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
    await assert.rejects(inbox.loadState(), /Invalid (?:GitHub )?inbox/);
    assert.equal(await readFile(statePath, "utf8"), raw);
  }
});

test("global settings are profile-local and reject unsafe or unreadable preferences without replacing them", async t => {
  const { dir } = await fixture(t);
  const directory = join(dir, "pi-bots");
  const path = join(directory, "settings.json");
  const settings = { defaultAccount: "My-Bot1", defaultHandle: "@My-Bot1:manager" };
  assert.deepEqual(await readGlobalSettings(dir), {});
  await assert.rejects(saveGlobalSettings(dir, { defaultAccount: "--user" }), /Invalid Pi Bots global settings/);
  for (const defaultHandle of ["", " ", "bad\nhandle", "Pi-Bots:Received:seen"]) {
    await assert.rejects(saveGlobalSettings(dir, { defaultHandle }), /Invalid Pi Bots global settings/);
  }
  assert.deepEqual(await readdir(dir), []);
  await saveGlobalSettings(dir, settings);
  assert.deepEqual(await readGlobalSettings(dir), settings);
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  await saveGlobalSettings(dir, {});
  assert.deepEqual(await readGlobalSettings(dir), {});
  for (const raw of ["{", "[]", '{"defaultAccount":null}', '{"defaultAccount":""}', '{"defaultAccount":"a b"}', '{"defaultHandle":null}', '{"defaultHandle":42}', '{"extra":true}']) {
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

function telegramBinding(state: GitHubTestState): BoundTelegramState {
  const { sessionId, sessionFile, github: { activatedAt } } = state;
  return { version: 6, sessionId, sessionFile, reactionTargets: {}, messages: {}, replies: {},
    telegram: { activatedAt, active: true, config: { botId: "10", assignmentId: "e67ebca0-ab3e-4d7b-b88e-223323b78f41", chats: { "-10022": cutoff }, senders: { "22": cutoff }, writesEnabled: true } } };
}
async function savedTelegram(t: TestContext) {
  const { inbox, state, sessionDir, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  await inbox.saveState(binding);
  return { inbox, binding, sessionDir, statePath };
}


const telegramTarget = { botId: "10", chatId: "-10022", topicId: 7, messageId: 42 };
const telegramMessage: TelegramIncoming = {
  provider: "telegram", id: telegramEventId(telegramTarget), target: telegramTarget, senderId: "22", triggeredAt: cutoff,
  addressing: { kind: "username", username: "Review_bot" }, format: "text", body: "@Review_bot café 🚀\r\n ",
};

test("binary snapshots are session-local, bounded and immutable across reuse", async t => {
  const { dir, inbox, sessionDir } = await fixture(t);
  const bytes = Buffer.from([255, 0, 254]);
  const ref = await inbox.storeFile(bytes, "data.bin");
  const path = inbox.exposedFilePath(ref);
  assert.equal(path, join(sessionDir, "attachments", ref.digest, ref.fileName));
  await publishImmutable(path, Buffer.from("bad"));
  assert.deepEqual(await inbox.readFileArtifact(ref, bytes.length), bytes);
  await assert.rejects(readRegular(path, undefined, 2), /size/);
  assert.deepEqual(await inbox.storeFile(bytes, ref.fileName), ref);
  assert.notEqual(inbox.exposedFilePath(await inbox.storeFile(bytes, "other.bin")), path);
  await assert.rejects(new Inbox(dir, "other", undefined).readFileArtifact(ref, 10));
  await assert.rejects(inbox.readFileArtifact(ref, 2));
  await assert.rejects(inbox.readFileArtifact({ ...ref, size: 4 }, 10));
  assert.throws(() => inbox.exposedFilePath({ ...ref, fileName: "../data.bin" }));
  await writeFile(path, "bad");
  await assert.rejects(inbox.storeFile(bytes, ref.fileName), /mismatch/);
  assert.equal(await readFile(path, "utf8"), "bad");
});

test("Telegram preflight, admission and replay preserve only authorized immutable media", async t => {
  const { inbox, binding, sessionDir, statePath } = await savedTelegram(t);
  const names = ["review_bot"];
  const file = { kind: "document" as const, fileId: "temporary-id", fileUniqueId: "unique", originalName: "../note.log", declaredSize: 2 };
  const request = { ...telegramMessage, body: "", attachment: file };
  const bytes = Buffer.from([255, 0]);
  assert.equal(await inbox.preflightTelegram(binding, request, names), "eligible");
  delete binding.telegram.config.senders["22"];
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, request, names, undefined, { bytes }), "irrelevant");
  binding.telegram.config.senders["22"] = cutoff;
  await inbox.saveState(binding);
  await assert.rejects(inbox.acceptTelegram(binding, request, names, undefined, { bytes }, () => false), /operation changed/);
  await assert.rejects(inbox.acceptTelegram(binding, { ...request, protectedContent: true }, names, undefined, { bytes }));
  assert.ok(!(await readdir(sessionDir)).includes("attachments"));
  assert.equal(await inbox.acceptTelegram(binding, request, names, undefined, { bytes }), "accepted");
  assert.ok(!(await readFile(statePath, "utf8")).includes(file.fileId));
  const record = binding.messages[request.id];
  assert.ok(isTelegramRecord(record) && record.source.attachment?.status === "available");
  const ref = record.source.attachment.artifact;
  assert.equal(ref.fileName, "note.log");
  assert.equal(await inbox.readArtifact(record), "");
  const path = inbox.exposedFilePath(ref);
  assert.ok(envelope(record, "", "", undefined, undefined, r => inbox.exposedFilePath(r)).includes(JSON.stringify(path)));
  assert.equal(await inbox.preflightTelegram(binding, { ...request, attachment: { ...file, fileId: "rotated" } }, names), "duplicate");
  await assert.rejects(inbox.preflightTelegram(binding, { ...request, attachment: { ...file, fileUniqueId: "other" } }, names), /duplicate conflict/);
  const target = { ...telegramTarget, messageId: 43 };
  const second = { ...request, target, id: telegramEventId(target) };
  assert.equal(await inbox.acceptTelegram(binding, second, names, undefined, { bytes }), "accepted");
  const next = { ...target, messageId: 44 };
  const failed = { ...request, target: next, id: telegramEventId(next) };
  assert.equal(await inbox.acceptTelegram(binding, failed, names, undefined, { reason: "transfer_failed" }), "accepted");
  assert.equal(await inbox.acceptTelegram(binding, failed, names, undefined, { bytes }), "duplicate");
  assert.match(envelope(binding.messages[failed.id], "", ""), /transfer_failed/);
  await writeFile(path, "xx");
  await assert.rejects(inbox.preflightTelegram(binding, request, names), /mismatch/);
});

test("Telegram forward replay preserves receiving identity and immutable origin", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  binding.telegram.config.chats["22"] = cutoff;
  await inbox.saveState(binding);
  const forwardedFrom = { kind: "channel" as const, date: "2020-01-01T00:00:00.000Z", chat: { id: "-20" }, messageId: 999 };
  const attachment = { kind: "photo" as const, fileId: "temporary", fileUniqueId: "unique" };
  for (const messageId of [1, 2]) {
    const target = { chatId: "22", botId: "10", messageId };
    const request = { ...telegramMessage, id: telegramEventId(target), target, forwardedFrom,
      addressing: { kind: "private" as const }, attachment, protectedContent: true as const };
    assert.equal(await inbox.acceptTelegram(binding, request, [], undefined, { reason: "protected" }), "accepted");
    assert.equal(await inbox.preflightTelegram(binding, request, []), "duplicate");
    await assert.rejects(inbox.preflightTelegram(binding, { ...request, forwardedFrom: { ...forwardedFrom, messageId: 998 } }, []), /duplicate conflict/);
    const record = (await inbox.peekState())!.messages[request.id];
    assert.ok(isTelegramRecord(record));
    assert.deepEqual(record.source.forwardedFrom, forwardedFrom);
    assert.match(envelope(record, "", request.body), /Forwarded content/);
    assert.equal(resolveTelegramDestination(binding, "telegram:10:22:0:999"), undefined);
  }
});

test("Telegram self profile is validated descriptive metadata retained across observations and pruning", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const config = binding.telegram.config;
  const self = { name: "Alice", username: "Review_bot", usernames: ["alias", "review_bot"], description: "Review changes" };
  config.metadata = { self, senders: {}, chats: {} };
  await inbox.saveState(binding);
  const observed = observeTelegram(config, { chatId: telegramTarget.chatId, senderId: "22", triggeredAt: cutoff,
    context: { sender: { name: "Human" }, chat: { type: "supergroup", name: "Discussion" } } });
  assert.deepEqual(pruneTelegramMetadata({ ...observed, chats: {}, senders: {} }), { self, chats: {}, senders: {} });
  for (const change of [{ username: "bad name" }, { usernames: ["alias"] }, { usernames: ["review_bot", "review_bot"] },
    { usernames: ["REVIEW_BOT"] }, { description: "x".repeat(513) }, { shortDescription: 42 }, { token: "forbidden" }]) {
    const invalid = { ...config, metadata: { ...config.metadata, self: { ...self, ...change } } };
    await assert.rejects(inbox.saveState({ ...binding, telegram: { ...binding.telegram, config: invalid } } as BoundTelegramState), /Invalid Telegram inbox state/);
  }
  assert.deepEqual(await inbox.peekState(), binding);
});

test("Telegram v6 private activity requires both private chat and sender authorization", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  const config = binding.telegram.config;
  const max = String(2 ** 52 - 1), overflow = String(2 ** 52);
  for (const id of ["22", max, overflow]) config.chats[id] = config.senders[id] = cutoff;
  config.chats["23"] = cutoff;
  config.senders["24"] = cutoff;
  config.activityChatId = max;
  await inbox.saveState(binding);
  assert.deepEqual(await inbox.peekState(), binding);
  assert.equal(disconnectTelegramChat(config, "-10022", cutoff).activityChatId, max);
  assert.equal(disconnectTelegramChat(config, max, cutoff).activityChatId, undefined);
  for (const activityChatId of [null, "", 22, "022", "-10022", "10", "23", "24", overflow, "9007199254740992"]) {
    await writeFile(statePath, JSON.stringify({ ...binding, telegram: { ...binding.telegram, config: { ...config, activityChatId } } }));
    await assert.rejects(inbox.peekState(), /Invalid Telegram/);
  }
});

test("legacy v6 scoped upload grants reset without changing attachment history or writing on peek", async t => {
  const { dir, inbox, state, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  await inbox.saveState(binding);
  const attachment = { kind: "photo" as const, fileId: "temporary", fileUniqueId: "unique" };
  await inbox.acceptTelegram(binding, { ...telegramMessage, attachment }, ["review_bot"], undefined, { bytes: Buffer.from("received") });
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  const config = saved.telegram.config;
  for (const grant of [{ uploadRoot: "relative" }, { uploadRoot: dir, uploadsEnabled: true }, { uploadsEnabled: false }]) {
    saved.telegram.config = { ...config, ...grant };
    await writeFile(statePath, JSON.stringify(saved));
    await assert.rejects(inbox.peekState(), /Invalid Telegram/);
  }
  saved.telegram.config = { ...config, uploadRoot: dir };
  const legacy = JSON.stringify(saved);
  await writeFile(statePath, legacy);
  const restored = await inbox.peekState();
  assert.ok(restored);
  assert.equal(await readFile(statePath, "utf8"), legacy);
  saved.telegram.config = config;
  assert.deepEqual(restored, saved);
  await inbox.saveState(restored);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), saved);
});

test("Telegram attachment context requires exact historical ownership and publishing grants", async t => {
  const { inbox, binding } = await savedTelegram(t);
  const names = ["review_bot"];
  const bytes = Buffer.from("received");
  const attachment = { kind: "photo" as const, fileId: "temporary", fileUniqueId: "unique" };
  await inbox.acceptTelegram(binding, { ...telegramMessage, attachment, addressing: { kind: "reply" },
    forwardedFrom: { kind: "hidden_user", date: cutoff, name: "Hidden" },
    reference: { origin: "telegram", messageId: 40, author: { id: "10", bot: true } } }, names, undefined, { bytes });
  const parent = binding.messages[telegramMessage.id];
  assert.ok(isTelegramRecord(parent) && parent.source.attachment);
  for (const [messageId, author] of [[43, "22"], [44, "23"]] as const) {
    const target = { ...telegramTarget, messageId };
    const id = telegramEventId(target);
    await inbox.acceptTelegram(binding, { ...telegramMessage, target, id, reference: { origin: "telegram", messageId: 42,
      author: { id: author, bot: false }, attachment: "unavailable" } }, names);
    const record = binding.messages[id];
    assert.ok(isTelegramRecord(record));
    assert.deepEqual(record.source.reference?.attachment, author === "22" ? parent.source.attachment : "unavailable");
  }
  await inbox.storeContent("");
  const intent: TelegramReply = { provider: "telegram", id: "photo", target: telegramTarget, status: "publishing",
    bodyDigest: digest(""), bodyStored: true, startedAt: cutoff,
    attachment: { presentation: "photo", artifact: await inbox.storeFile(Buffer.from("submitted"), "photo.jpg") } };
  const reserve = () => inbox.saveState({ ...binding, replies: { photo: intent } });
  await assert.rejects(reserve(), /Invalid new Telegram reply intent/);
  binding.telegram.config.uploadsEnabled = true;
  await assert.rejects(reserve(), /Invalid new Telegram reply intent/);
  await inbox.saveState(binding);
  delete binding.telegram.config.uploadsEnabled;
  await assert.rejects(reserve(), /Invalid new Telegram reply intent/);
  binding.telegram.config.uploadsEnabled = true;
  const { assignmentId } = binding.telegram.config;
  binding.telegram.config.assignmentId = "a".repeat(8) + assignmentId.slice(8);
  await assert.rejects(reserve(), /Invalid new Telegram reply intent/);
  binding.telegram.config.assignmentId = assignmentId;
  await reserve();
  binding.replies.photo = { ...intent, status: "published", result: { ...telegramTarget, messageId: 90 }, publishedAt: cutoff };
  await assert.rejects(inbox.saveState({ ...binding, replies: { photo: { ...binding.replies.photo,
    attachment: { ...intent.attachment!, presentation: "document" } } } }), /replace reply intent/);
  delete binding.telegram.config.uploadsEnabled;
  await inbox.saveState(binding);
  for (const messageId of [42, 90]) {
    const input: TelegramReactionInput = { updateId: messageId, chatId: telegramTarget.chatId, messageId,
      senderId: "22", triggeredAt: cutoff, old: [], next: [{ type: "emoji", emoji: "🦄" }],
      context: { chat: { type: "supergroup", isForum: true }, sender: { name: "Human" } } };
    assert.equal(await inbox.acceptTelegramReaction(binding, "10", input, names), "accepted");
    const reaction = binding.messages[telegramReactionEventId("10", messageId, cutoff)];
    assert.ok(isTelegramRecord(reaction));
    assert.deepEqual(reaction.source.reference?.attachment, messageId === 42 ? parent.source.attachment : intent.attachment);
    if (messageId === 90) {
      assert.equal(await inbox.readArtifact(reaction), "");
      assert.match(envelope(reaction, "", "", undefined, undefined, ref => inbox.exposedFilePath(ref)), /original submitted bytes/);
      delete reaction.source.reference!.attachment;
      await assert.rejects(inbox.saveState(binding), /Invalid Telegram reaction target/);
    }
  }
  assert.ok(await inbox.loadState());
});

test("conversation snapshot derives scoped participants and independent topic state", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const chatId = telegramTarget.chatId;
  binding.telegram.config.conversationReception = { [chatId]: { topics: { 7: cutoff } } };
  binding.telegram.config.senders["23"] = cutoff;
  const context = { botUsername: "Review_bot", sender: { name: "Human" }, chat: { name: "Development", type: "supergroup" as const, isForum: true } };
  binding.telegram.config = observeTelegram(binding.telegram.config, { chatId, triggeredAt: cutoff, context, topic: { id: 7, name: "Testing", messageId: 1 } });
  binding.telegram.config = observeTelegram(binding.telegram.config, { chatId, triggeredAt: cutoff, context, topic: { id: 7, state: "closed", messageId: 3 } });
  binding.telegram.config = observeTelegram(binding.telegram.config, { chatId, triggeredAt: cutoff, context, topic: { id: 7, state: "open", messageId: 2 } });
  const addressed = { ...telegramMessage, conversationTopic: "7", context };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, addressed, ["review_bot"]), "accepted");
  const otherTarget = { ...addressed.target, topicId: 8, messageId: 43 };
  assert.equal(await inbox.acceptTelegram(binding, { ...addressed, id: telegramEventId(otherTarget),
    target: otherTarget, senderId: "23", conversationTopic: "8" }, ["review_bot"]), "accepted");
  const legacyTarget = { ...addressed.target, messageId: 44 };
  const legacy = { ...addressed, id: telegramEventId(legacyTarget), target: legacyTarget, conversationTopic: undefined };
  assert.equal(await inbox.acceptTelegram(binding, legacy, ["review_bot"]), "accepted");
  const saved = await inbox.peekState();
  assert.ok(hasTelegram(saved));
  assert.equal(await inbox.acceptTelegram(saved, { ...legacy, conversationTopic: "7" }, ["review_bot"]), "duplicate");
  assert.equal(await inbox.acceptTelegram(saved, addressed, ["review_bot"]), "duplicate");
  await assert.rejects(inbox.acceptTelegram(saved, { ...addressed, conversationTopic: "1" }, ["review_bot"]), /duplicate conflict/);
  assert.deepEqual(await inbox.peekState(), saved);
  const snapshot = telegramConversationSnapshot(saved, chatId, ["review_bot"]);
  assert.deepEqual(snapshot?.observedParticipants, [{ id: "22", type: "human", name: "Human" }]);
  assert.deepEqual(snapshot?.knownTopics, [{ id: "7", name: "Testing", state: "closed" }]);
  assert.match(snapshot?.coverage ?? "", /Partial observations/);
  assert.equal(telegramConversationSnapshot(binding, "-999", ["review_bot"]), undefined);
});

function peer(chatId: string, messageId: number): TelegramIncoming {
  const target = { ...telegramTarget, chatId, messageId };
  return { ...telegramMessage, target, id: telegramEventId(target), senderId: "33", senderBot: true,
    addressing: { kind: "unaddressed" }, conversationTopic: "7", body: "Peer context" };
}

test("peer admission and delivery respect cutoffs, mutes and topic scope", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const chatId = telegramTarget.chatId;
  const config = binding.telegram.config;
  config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} } };
  const incoming = peer(chatId, 100);
  await inbox.saveState(binding);
  assert.equal(telegramPeerSince(config, chatId), cutoff);
  assert.equal(await inbox.acceptTelegram(binding, { ...incoming, triggeredAt: "2026-11-30T12:00:00.000Z" }, []), "irrelevant");
  config.peerReception = { chats: { [chatId]: false } };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, incoming, []), "irrelevant");
  const unmutedAt = "2026-11-30T12:00:02.000Z";
  config.peerReception = { chats: { [chatId]: unmutedAt } };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, incoming, []), "irrelevant");
  config.peerReception = undefined;
  config.conversationReception = { [chatId]: { topics: { 8: cutoff } } };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, incoming, []), "irrelevant");
  config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} } };
  await inbox.saveState(binding);
  const peerMessage = { ...incoming, reference: { origin: "telegram" as const, messageId: 99,
    content: { format: "text" as const, digest: digest("private parent") } }, referenceBody: "private parent" };
  assert.equal(await inbox.acceptTelegram(binding, peerMessage, []), "accepted");
  const first = binding.messages[peerMessage.id];
  assert.ok(isTelegramRecord(first));
  assert.deepEqual(first.source.reference, { origin: "telegram", messageId: 99 });
  assert.equal(matchesTelegramDelivery(first, binding.telegram, []), true);
  assert.match(envelope(first, "", peerMessage.body), /Sender type: bot/);
  assert.equal(await inbox.acceptTelegram(binding, peerMessage, []), "duplicate");
  const reopened = await inbox.peekState();
  assert.ok(hasTelegram(reopened));
  assert.equal(await inbox.acceptTelegram(reopened, { ...peer(chatId, 101), addressing: { kind: "reply" } }, []), "accepted");
  reopened.telegram.config.conversationReception = { [chatId]: { topics: { 8: cutoff } } };
  await inbox.saveState(reopened);
  assert.equal(await inbox.acceptTelegram(reopened, { ...peer(chatId, 102), addressing: { kind: "reply" } }, []), "irrelevant");
  reopened.telegram.config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} } };
  await inbox.saveState(reopened);
  assert.equal(await inbox.acceptTelegram(reopened, peer(chatId, 103), []), "accepted");
  const muted = { ...reopened.telegram.config, peerReception: { since: cutoff, chats: { [chatId]: false as const } } };
  assert.equal(telegramPeerSince(muted, chatId), undefined);
  assert.equal(matchesTelegramDelivery(first, { ...reopened.telegram, config: muted }, []), false);
  assert.equal(disconnectTelegramChat(muted, chatId, cutoff).peerReception?.chats, undefined);
});

test("peer cutoff cleanup preserves inbox history and explicit mutes", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  const chatId = telegramTarget.chatId;
  binding.telegram.config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} } };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["review_bot"]), "accepted");
  const later = "2026-11-30T12:00:03.000Z";
  const raw = { ...binding, telegram: { ...binding.telegram, config: { ...binding.telegram.config,
    peerReception: { since: cutoff, externalSince: later, chats: { [chatId]: false } } } } };
  await writeFile(statePath, JSON.stringify(raw));
  const saved = await inbox.peekState();
  assert.ok(hasTelegram(saved));
  assert.deepEqual(saved.telegram.config.peerReception, { since: later, chats: { [chatId]: false } });
  assert.equal(telegramPeerSince(saved.telegram.config, chatId), undefined);
  assert.deepEqual(saved.messages, binding.messages);
  await inbox.saveState(saved);
  assert.doesNotMatch(await readFile(statePath, "utf8"), /externalSince/);
});

test("passive peer admissions do not exhaust per-chat or binding-wide allowances", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const groups = ["-21", "-22", "-23", "-24", "-25"];
  binding.telegram.config.chats = Object.fromEntries(groups.map(id => [id, cutoff]));
  binding.telegram.config.conversationReception = Object.fromEntries(groups.map(id => [id, { allSince: cutoff, topics: {} }]));
  await inbox.saveState(binding);
  for (const group of groups.slice(0, 4)) {
    for (let id = 1; id <= 16; id++) assert.equal(await inbox.acceptTelegram(binding, peer(group, id), []), "accepted");
  }
  const reopened = await inbox.peekState();
  assert.ok(hasTelegram(reopened));
  assert.equal(await inbox.acceptTelegram(reopened, peer(groups[4], 1), []), "accepted");
  assert.equal(await inbox.acceptTelegram(reopened, peer(groups[0], 17), []), "accepted");
  const target = { ...telegramTarget, chatId: groups[4], messageId: 2 };
  assert.equal(await inbox.acceptTelegram(reopened, { ...telegramMessage, target, id: telegramEventId(target) }, ["review_bot"]), "accepted");
  assert.equal(await inbox.acceptTelegram(reopened, peer(groups[4], 3), []), "accepted");
});

test("native membership follows the verified operator, preserves restrictions and fences stale additions", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const chatId = "-99";
  const event = { botId: binding.telegram.config.botId, chatId, actorId: "22", triggeredAt: "2026-11-30T12:00:02.000Z",
    updateId: 5, present: true, context: { chat: { type: "supergroup" as const, isForum: true } } };
  const initial = binding.telegram.config;
  assert.equal(applyTelegramMembership(binding.telegram, { ...event, actorId: "23" }), initial);
  assert.equal(applyTelegramMembership(binding.telegram, { ...event, botId: "999" }), initial);
  const uninformed = applyTelegramMembership(binding.telegram, event);
  assert.equal(uninformed.chats[chatId], event.triggeredAt);
  assert.equal(uninformed.conversationReception?.[chatId]?.senders, undefined);
  binding.telegram.config = { ...initial, operatorId: "22" };
  const enrolled = applyTelegramMembership(binding.telegram, event);
  assert.deepEqual(enrolled.conversationReception?.[chatId], { allSince: event.triggeredAt, topics: {}, senders: { "22": event.triggeredAt } });
  binding.telegram.config = enrolled;
  assert.equal(applyTelegramMembership(binding.telegram, event), enrolled);
  const ordinary: TelegramIncoming = { ...telegramMessage, target: { ...telegramTarget, chatId }, addressing: { kind: "unaddressed" },
    conversationTopic: "7", triggeredAt: event.triggeredAt };
  assert.equal(matchesTelegramReception(ordinary, binding.telegram, []), false);
  assert.equal(matchesTelegramReception({ ...ordinary, triggeredAt: "2026-11-30T12:00:03.000Z" }, binding.telegram, []), true);
  enrolled.conversationReception![chatId] = { topics: { 7: event.triggeredAt }, senders: { "22": event.triggeredAt } };
  const readded = { ...event, triggeredAt: "2026-11-30T12:00:03.000Z", updateId: 6 };
  const unauthorizedReadd = applyTelegramMembership(binding.telegram, { ...readded, actorId: "23" });
  assert.equal(unauthorizedReadd.chats[chatId], undefined);
  assert.equal(unauthorizedReadd.conversationReception?.[chatId], undefined);
  binding.telegram.config = applyTelegramMembership(binding.telegram, readded);
  assert.deepEqual(binding.telegram.config.conversationReception?.[chatId], { topics: { 7: readded.triggeredAt }, senders: { "22": readded.triggeredAt } });
  binding.telegram.config = applyTelegramMembership(binding.telegram, { ...readded, present: false, actorId: "23", updateId: 7 });
  assert.equal(binding.telegram.config.chats[chatId], undefined);
  assert.equal(binding.telegram.config.conversationReception?.[chatId], undefined);
  await inbox.saveState(binding);
  const saved = await inbox.peekState();
  assert.ok(hasTelegram(saved));
  assert.equal(applyTelegramMembership(saved.telegram, event), saved.telegram.config);
  saved.telegram.config = applyTelegramMembership(saved.telegram, { ...readded, updateId: 8 });
  assert.ok(saved.telegram.config.chats[chatId]);
  saved.telegram.config = disconnectTelegramChat(saved.telegram.config, chatId, readded.triggeredAt);
  assert.equal(applyTelegramMembership(saved.telegram, { ...readded, updateId: 9 }), saved.telegram.config);
  const informed = { ...uninformed, operatorId: "22" };
  assert.equal(informed.conversationReception?.[chatId]?.senders, undefined, "verified operator identity alone never widens existing group coverage");
  const other = { ...binding.telegram, config: { ...initial, operatorId: "22", senders: { ...initial.senders, "23": cutoff } } };
  const addedByOther = applyTelegramMembership(other, { ...event, actorId: "23" });
  assert.equal(addedByOther.chats[chatId], event.triggeredAt);
  assert.equal(addedByOther.conversationReception?.[chatId]?.senders, undefined);
  const previouslyUnfollowed = applyTelegramMembership({ ...binding.telegram, config: informed }, readded);
  assert.equal(previouslyUnfollowed.conversationReception?.[chatId]?.senders, undefined);
});

test("Telegram migration retires only authorized predecessor scope and preserves immutable history", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const old = "-22";
  const nextId = telegramTarget.chatId;
  const later = "2026-11-30T12:00:02.000Z";
  const config = binding.telegram.config;
  config.chats = { [old]: cutoff };
  config.conversationReception = { [old]: { allSince: cutoff, topics: {}, senders: { "22": cutoff } } };
  config.peerReception = { since: cutoff, chats: { [old]: false } };
  const target = { botId: telegramTarget.botId, chatId: old, messageId: telegramTarget.messageId };
  const prior = { ...telegramMessage, target, id: telegramEventId(target) };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, prior, ["review_bot"]), "accepted");
  const history = binding.messages[prior.id];
  const migration = { fromChatId: old, toChatId: nextId, triggeredAt: later };
  assert.equal(migrateTelegramChat(binding.telegram, { ...migration, triggeredAt: "2026-11-30T12:00:00.000Z" }), config);
  assert.equal(migrateTelegramChat(binding.telegram, { ...migration, fromChatId: "-999" }), config);
  const migrated = migrateTelegramChat(binding.telegram, migration);
  assert.deepEqual(migrated.chats, { [nextId]: later });
  assert.deepEqual(migrated.conversationReception, { [nextId]: { allSince: cutoff, topics: {} } });
  assert.deepEqual(migrated.peerReception, { since: cutoff, chats: { [nextId]: false } });
  assert.deepEqual(migrated.senders, config.senders);
  assert.equal(migrated.assignmentId, config.assignmentId);
  const already = { ...binding.telegram, config: { ...config, chats: { ...config.chats, [nextId]: cutoff } } };
  const independent = migrateTelegramChat(already, migration);
  assert.deepEqual(independent.chats, { [nextId]: cutoff });
  assert.equal(independent.conversationReception, undefined);
  assert.equal(independent.peerReception?.chats, undefined);
  binding.telegram.config = migrated;
  await inbox.saveState(binding);
  assert.equal(migrateTelegramChat(binding.telegram, migration), migrated);
  assert.ok(isTelegramRecord(history));
  assert.equal(matchesTelegramDelivery(history, binding.telegram, ["review_bot"]), false);
  assert.equal(resolveTelegramDestination(binding, telegramReference(target)), undefined);
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["review_bot"]), "irrelevant");
  assert.equal(await inbox.acceptTelegram(binding, { ...telegramMessage, triggeredAt: later }, ["review_bot"]), "accepted");
  assert.deepEqual((await inbox.peekState())?.messages[prior.id], history);
  assert.equal(await inbox.readArtifact(history), prior.body);
  const revoked = { ...binding.telegram, config: { ...migrated, chats: {} } };
  assert.equal(migrateTelegramChat(revoked, migration), revoked.config);
});

test("Telegram conversation windows retain only continuously covered topics", () => {
  const later = "2026-11-30T12:00:02.000Z";
  const latest = "2026-11-30T12:00:03.000Z";
  const selected = updateConversationReception(undefined, { kind: "topics", topics: ["1", "7"] }, cutoff);
  const changed = updateConversationReception(selected, { kind: "topics", topics: ["7", "9"] }, later);
  assert.deepEqual(changed, { topics: { 7: cutoff, 9: later } });
  const all = updateConversationReception(changed, { kind: "all" }, later);
  assert.deepEqual(all, { topics: { 7: cutoff }, allSince: later });
  assert.deepEqual(updateConversationReception(all, { kind: "all" }, latest), all);
  assert.deepEqual(updateConversationReception(all, { kind: "topics", topics: ["1", "7", "9"] }, latest),
    { topics: { 1: later, 7: cutoff, 9: later } });
  assert.equal(updateConversationReception(all, { kind: "addressed" }, latest), undefined);
  assert.equal(updateConversationReception(all, { kind: "topics", topics: [] }, latest), undefined);
  assert.throws(() => updateConversationReception(all, { kind: "topics", topics: ["07"] }, latest));
});

test("Telegram conversation policy and followed senders are scoped to authorized groups and senders", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const { config } = binding.telegram;
  config.chats["22"] = cutoff;
  const invalidPolicies: { topics: Record<string, string>; allSince?: string; extra?: boolean }[] = [{ topics: {} }, { topics: { "01": cutoff } }, { topics: { 7: "invalid" } },
    { topics: { 7: cutoff }, allSince: cutoff }, { topics: {}, allSince: cutoff, extra: true }];
  for (const policy of invalidPolicies) {
    config.conversationReception = { "-10022": policy };
    await assert.rejects(inbox.saveState(binding), /Invalid Telegram inbox state/);
  }
  for (const chatId of ["22", "-99"]) {
    config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} } };
    await assert.rejects(inbox.saveState(binding), /Invalid Telegram inbox state/);
  }
  for (const senders of [{ "23": cutoff }, { "22": "invalid" }, {}, { "022": cutoff }] as Record<string, string>[]) {
    config.conversationReception = { "-10022": { allSince: cutoff, topics: {}, senders } };
    await assert.rejects(inbox.saveState(binding), /Invalid Telegram inbox state/);
  }
  for (const withdrawalSince of [{ "23": cutoff }, { "22": "invalid" }, { "22": cutoff }, {}] as Record<string, string>[]) {
    config.conversationReception = { "-10022": { allSince: cutoff, topics: {}, senders: { "22": cutoff }, withdrawalSince } };
    await assert.rejects(inbox.saveState(binding), /Invalid Telegram inbox state/);
  }
  delete config.conversationReception;
  config.operatorId = "23";
  await assert.rejects(inbox.saveState(binding), /Invalid Telegram inbox state/);
});

test("legacy Telegram grants migrate without expanding reception or altering accepted history", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  const { config } = binding.telegram;
  const { chatId } = telegramTarget;
  config.senders = { ...config.senders, "23": cutoff, "24": cutoff };
  config.chats["-99"] = cutoff;
  config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} }, "-99": { topics: { "1": cutoff } } };
  await inbox.saveState(binding);
  await inbox.acceptTelegram(binding, telegramMessage, ["review_bot"]);
  const legacy = { ...binding, telegram: { ...binding.telegram, config: { ...config,
    groupEnrollment: { "22": cutoff }, conversationConsent: {
      [chatId]: { "22": { allowed: true, decidedAt: cutoff, messageId: 1 },
        "23": { allowed: false, decidedAt: cutoff, messageId: 2 } },
    },
  } } };
  const raw = JSON.stringify(legacy);
  await writeFile(statePath, raw);
  const restored = await inbox.peekState();
  assert.ok(hasTelegram(restored));
  assert.equal(restored.telegram.config.operatorId, "22");
  assert.deepEqual(restored.telegram.config.conversationReception, {
    [chatId]: { allSince: cutoff, topics: {}, senders: { "22": cutoff } }, "-99": { topics: { "1": cutoff } },
  });
  assert.deepEqual(restored.messages, binding.messages);
  assert.equal(await readFile(statePath, "utf8"), raw);
  await inbox.saveState(restored);
  assert.deepEqual(await inbox.peekState(), restored);
  assert.ok(!(await readFile(statePath, "utf8")).includes("conversationConsent"));
  legacy.telegram.config.conversationConsent[chatId]["23"].decidedAt = "invalid";
  await writeFile(statePath, JSON.stringify(legacy));
  await assert.rejects(inbox.peekState(), /Invalid legacy Telegram reception/);
});

test("Telegram ordinary messages require a followed sender, historical admission windows and verified scope", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const { chatId } = telegramTarget;
  const later = "2026-11-30T12:00:02.000Z";
  const latest = "2026-11-30T12:00:03.000Z";
  const ordinary: TelegramIncoming = { ...telegramMessage, addressing: { kind: "unaddressed" }, conversationTopic: "7",
    triggeredAt: later, body: "ordinary", referenceBody: "private parent", reference: { origin: "telegram", messageId: 12,
      author: { id: "33", bot: false }, content: { format: "text", digest: digest("private parent") },
      quote: { text: "private", position: 0, isManual: true } } };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, ordinary, []), "irrelevant");
  const config = binding.telegram.config;
  config.conversationReception = { [chatId]: { topics: { 7: cutoff }, allSince: later } };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegram(binding, ordinary, []), "irrelevant");
  config.conversationReception[chatId] = updateConversationSenders(config.conversationReception[chatId], ["22"], cutoff);
  assert.equal(matchesTelegramReception({ ...ordinary, triggeredAt: cutoff, conversationTopic: undefined }, binding.telegram, []), false);
  assert.equal(matchesTelegramReception({ ...ordinary, conversationTopic: undefined }, binding.telegram, []), true);
  assert.equal(matchesTelegramReception({ ...ordinary, triggeredAt: cutoff }, binding.telegram, []), false);
  assert.equal(matchesTelegramReception(ordinary, binding.telegram, []), true);
  config.senders["23"] = cutoff;
  assert.equal(matchesTelegramReception({ ...ordinary, senderId: "23" }, binding.telegram, []), false);
  config.conversationReception[chatId] = updateConversationReception(config.conversationReception[chatId], { kind: "topics", topics: ["7"] }, later)!;
  await inbox.saveState(binding);
  for (const conversationTopic of [undefined, "1"]) {
    assert.equal(matchesTelegramReception({ ...ordinary, conversationTopic }, binding.telegram, []), false);
  }
  assert.equal(await inbox.acceptTelegram(binding, { ...ordinary,
    forwardedFrom: { kind: "hidden_user", name: "Hidden", date: cutoff } }, []), "irrelevant");
  assert.equal(await inbox.acceptTelegram(binding, ordinary, []), "accepted");
  const record = binding.messages[ordinary.id];
  assert.ok(isTelegramRecord(record));
  assert.deepEqual(record.source.reference, { origin: "telegram", messageId: 12 });
  await assert.rejects(inbox.readContent(digest("private parent")));
  assert.equal(await inbox.readArtifact(record), ordinary.body);
  assert.deepEqual(resolveTelegramDestination(binding, telegramReference(telegramTarget)), telegramTarget);
  assert.equal(await inbox.acceptTelegramReaction(binding, "10", { updateId: 1, chatId, messageId: 42, senderId: "22",
    triggeredAt: cutoff, old: [], next: [{ type: "emoji", emoji: "👍" }], context: { chat: { type: "supergroup" } } }, []), "irrelevant");
  config.conversationReception[chatId] = updateConversationSenders(config.conversationReception[chatId], [], later);
  await inbox.saveState(binding);
  assert.equal(matchesTelegramDelivery(record, binding.telegram, []), false);
  assert.equal(matchesTelegramReception(telegramMessage, binding.telegram, ["review_bot"]), true);
  assert.equal(await inbox.acceptTelegram(binding, ordinary, []), "duplicate");
  assert.equal(await inbox.acceptTelegram(binding, { ...ordinary, id: telegramEventId({ ...telegramTarget, messageId: 45 }),
    target: { ...telegramTarget, messageId: 45 }, triggeredAt: later }, []), "irrelevant");
  config.conversationReception[chatId] = updateConversationSenders(config.conversationReception[chatId], ["22"], latest);
  await inbox.saveState(binding);
  assert.equal(matchesTelegramDelivery(record, binding.telegram, []), true);
  assert.equal(matchesTelegramReception(ordinary, binding.telegram, []), false);
  config.conversationReception[chatId] = updateConversationSenders(config.conversationReception[chatId], [], latest);
  await inbox.saveState(binding);
  const reopened = await inbox.loadState();
  assert.ok(hasTelegram(reopened));
  assert.equal(matchesTelegramDelivery(record, reopened.telegram, []), false);
  assert.deepEqual(reopened.messages[ordinary.id].source, record.source);
});

test("Telegram alias changes do not replace accepted addressing or grant delivery on replay", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const { chatId } = telegramTarget;
  binding.telegram.config.conversationReception = { [chatId]: { topics: { 7: cutoff }, senders: { "22": "2026-11-30T12:00:00.000Z" } } };
  await inbox.saveState(binding);
  const normalize = (messageId: number, username: string) => normalizeTelegramMessage({ botId: "10", username,
    usernames: [username], canJoinGroups: true, canReadAllGroupMessages: true, canManageBots: false, hasTopicsEnabled: false }, {
    chatId, chatType: "supergroup", topicId: 7, conversationTopic: "7", messageId, senderId: "22", triggeredAt: cutoff,
    text: "@review_bot check", entities: [{ type: "mention", offset: 0, length: 11 }],
    reference: { origin: "telegram", messageId: 40, author: { id: "33", bot: false } },
  })!;
  for (const [id, before, after] of [[42, "review_bot", "other_bot"], [43, "other_bot", "review_bot"]] as const) {
    const first = normalize(id, before);
    assert.equal(await inbox.acceptTelegram(binding, first, [before]), "accepted");
    const replay = normalize(id, after);
    assert.notEqual(first.addressing.kind, replay.addressing.kind);
    const saved = await inbox.peekState();
    assert.ok(hasTelegram(saved));
    const record = saved.messages[first.id];
    assert.ok(isTelegramRecord(record));
    assert.equal(await inbox.acceptTelegram(saved, replay, [after]), "duplicate");
    assert.equal(matchesTelegramDelivery(record, { ...saved.telegram, config: { ...saved.telegram.config,
      conversationReception: undefined } }, [after]), false);
    for (const change of [{ body: replay.body + "!" }, { entities: [] }, { senderId: "33" },
      { triggeredAt: "2026-11-30T12:00:02.000Z" }, { target: { ...replay.target, topicId: 8 }, conversationTopic: undefined },
      { reference: { ...replay.reference!, messageId: 39 } }]) {
      await assert.rejects(inbox.acceptTelegram(saved, { ...replay, ...change }, [after]), /duplicate conflict/);
    }
    assert.deepEqual(await inbox.peekState(), saved);
  }
});

test("Telegram admission acknowledges only eligible or verified duplicate events", async t => {
  const { inbox, binding } = await savedTelegram(t);
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["Other_bot"]), "irrelevant");
  await assert.rejects(inbox.acceptTelegram(binding, { ...telegramMessage, entities: [
    { type: "mention", offset: 0, length: telegramMessage.body.length + 1 },
  ] }, ["review_bot"]), /Invalid Telegram inbox entities/);
  assert.equal(await inbox.acceptTelegram(binding, { ...telegramMessage, triggeredAt: "2026-11-30T12:00:00.000Z" }, ["Review_bot"]), "irrelevant");
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["review_bot"]), "accepted");
  const record = binding.messages[telegramMessage.id];
  assert.ok(isTelegramRecord(record));
  assert.equal(await inbox.readArtifact(record), telegramMessage.body);
  const originalEnvelope = envelope(record, "", telegramMessage.body);
  assert.ok(originalEnvelope.endsWith(telegramMessage.body));
  assert.equal(matchesTelegramDelivery(record, binding.telegram, ["review_bot"]), true);
  assert.equal(matchesTelegramDelivery(record, { ...binding.telegram, config: { ...binding.telegram.config, senders: {} } }, ["review_bot"]), false);
  assert.equal(matchesTelegramDelivery(record, binding.telegram, ["renamed_bot"]), false);
  const context = { botUsername: "Review_bot", sender: { name: "Jeffrey" }, chat: { type: "supergroup" as const, name: "Pi Bots", isForum: true } };
  assert.equal(await inbox.acceptTelegram(binding, { ...telegramMessage, context }, []), "duplicate");
  assert.equal(envelope(binding.messages[telegramMessage.id], "", telegramMessage.body), originalEnvelope);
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
  const unnamed = observeTelegram(binding.telegram.config, { ...rename, topic: { id: 8, messageId: 43 } });
  assert.equal(unnamed.metadata?.chats[target.chatId].topics?.[8].messageId, 43);
  const renamed = observeTelegram(unnamed, rename);
  const nameless = observeTelegram(renamed, { ...rename, topic: { id: 7, messageId: 45 } });
  assert.deepEqual(nameless.metadata?.chats[target.chatId].topics?.[7], { name: "Review", messageId: 44 });
  const replayed = observeTelegram(renamed, { ...rename, topic: { id: 7, name: "Old", messageId: 7 } });
  assert.equal(replayed.metadata?.chats[target.chatId].topics?.["7"].name, "Review");
  assert.equal(binding.telegram.config.metadata?.chats[target.chatId].topics?.["7"].name, "Development");
  const outside = observeTelegram(replayed, { ...rename, chatId: "-999" });
  assert.equal(outside.metadata?.chats["-999"], undefined);
  assert.deepEqual(pruneTelegramMetadata({ ...outside, chats: {} })?.chats, {});
  binding.telegram.config = replayed;
  await inbox.saveState(binding);
  const laterTarget = { ...target, messageId: 45 };
  const later = { ...rich, target: laterTarget, id: telegramEventId(laterTarget) };
  assert.equal(await inbox.acceptTelegram(binding, later, ["review_bot"]), "accepted");
  assert.match(envelope(binding.messages[later.id], "", later.body), /"Review"/);
  assert.equal(envelope(binding.messages[rich.id], "", rich.body), richEnvelope);
  await writeFile(record.artifactPath, "damaged");
  await assert.rejects(inbox.acceptTelegram(binding, telegramMessage, []), /digest mismatch/);
});

test("Telegram destinations distinguish canonical native messages from configured standalone routes", async t => {
  const binding = telegramBinding((await fixture(t)).state);
  const config = binding.telegram.config;
  const { botId, chatId } = telegramTarget;
  const resolve = (reference: string) => resolveTelegramDestination(binding, reference);
  for (const reference of ["telegram:10:22:0", "telegram:10:22:7:2", "telegram:10:-10022:1", "telegram:10:-10022:0:42"]) {
    const parsed = parseTelegramDestination(reference);
    assert.ok(parsed);
    assert.equal(telegramReference(parsed), reference);
  }
  for (const suffix of ["0:22:0", "010:22:0", "10:-0:1", "10:22", "10:22:7", "10:22:0:0", "10:22:0:02",
    "10:-22:01", "10:-22:-1", "10:22:0:", "10:22:0:1:2", "10:22:0\n", "10:22:0:1 ", "10:@name:0",
    "4503599627370496:22:0", "10:-4503599627370496:0", "10:-22:9007199254740993", "10:22:0:9007199254740993"]) {
    assert.equal(parseTelegramDestination("telegram:" + suffix), undefined, suffix);
  }
  config.chats["22"] = cutoff;
  assert.deepEqual(resolve("telegram:10:22:0"), { botId, chatId: "22" });
  for (const ref of ["telegram:11:22:0", "telegram:10:23:0", "telegram:10:-10022:0"]) assert.equal(resolve(ref), undefined);
  config.metadata = { senders: {}, chats: {
    "22": { type: "private", observedAt: cutoff, isForum: true },
    [chatId]: { type: "supergroup", observedAt: cutoff },
  } };
  assert.equal(resolve("telegram:10:22:0"), undefined);
  assert.deepEqual(resolve("telegram:10:-10022:0"), { botId, chatId });
  assert.equal(resolve("telegram:10:-10022:1"), undefined);
  const forum = config.metadata.chats[chatId];
  forum.isForum = true;
  forum.topics = { 7: { messageId: 7 } };
  assert.equal(resolve("telegram:10:-10022:0"), undefined);
  assert.equal(resolve("telegram:10:-10022:8"), undefined);
  assert.deepEqual(resolve("telegram:10:-10022:1"), { botId, chatId, topicId: 1 });
  assert.deepEqual(resolve("telegram:10:-10022:7"), { botId, chatId, topicId: 7 });
  forum.topics[1] = { messageId: 9, state: "hidden", stateMessageId: 9 };
  forum.topics[7] = { messageId: 7, state: "closed", stateMessageId: 10 };
  assert.equal(resolve("telegram:10:-10022:1"), undefined);
  assert.equal(resolve("telegram:10:-10022:7"), undefined);
});

test("standalone Telegram intents require current authority but General ancestry survives detachment", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const { botId, chatId } = telegramTarget;
  const config = binding.telegram.config;
  const target = { botId, chatId, topicId: 1 };
  const root = { botId, chatId, messageId: 100 };
  const intent: TelegramReply = { provider: "telegram", status: "publishing", id: "root", target, startedAt: cutoff, bodyDigest: digest("body") };
  const published: TelegramReply = { ...intent, status: "published", result: root, publishedAt: cutoff };
  const save = (reply: TelegramReply) => inbox.saveState({ ...binding, replies: { ...binding.replies, [reply.id]: reply } });
  await inbox.saveState(binding);
  config.metadata = { senders: {}, chats: { [chatId]: { type: "supergroup", isForum: true, observedAt: cutoff,
    topics: { 7: { messageId: 7 } } } } };
  await assert.rejects(save(intent), /Invalid new Telegram reply intent/);
  config.writesEnabled = false;
  await inbox.saveState(binding);
  config.writesEnabled = true;
  await assert.rejects(save(intent), /Invalid new Telegram reply intent/);
  await inbox.saveState(binding);
  config.writesEnabled = false;
  await assert.rejects(save(intent), /Invalid new Telegram reply intent/);
  config.writesEnabled = true;
  config.metadata.chats[chatId].isForum = false;
  await assert.rejects(save(intent), /Invalid new Telegram reply intent/);
  config.metadata.chats[chatId].isForum = true;
  await assert.rejects(save(published), /Invalid new Telegram reply intent/);
  await save(intent);
  assert.equal(sameReplyRequest(intent, { ...intent, target: { ...target, messageId: 1 } }), false);
  await assert.rejects(save({ ...intent, bodyDigest: digest("changed") }), /replace reply intent/);
  await assert.rejects(save({ ...intent, target: { ...target, topicId: 7 } }), /replace reply intent/);
  await assert.rejects(save({ ...published, result: { ...root, topicId: 1 } }), /Invalid inbox reply/);
  await save(published);
  binding.replies.root = published;
  const generic = { ...root, topicId: 100, messageId: 101 };
  const named = { ...root, topicId: 7, messageId: 103 };
  for (const [anchor, result] of [[root, generic], [generic, { ...generic, messageId: 102 }], [{ botId, chatId, topicId: 7 }, named]] as const) {
    const next = { ...intent, id: String(result.messageId), target: anchor };
    await save(next);
    const outcome = { ...published, id: next.id, target: anchor, result };
    await save(outcome);
    binding.replies[next.id] = outcome;
  }
  await save({ ...intent, id: "interrupted" });
  const recovered = await inbox.loadState();
  assert.ok(hasTelegram(recovered));
  assert.equal(recovered.replies.interrupted.status, "uncertain");
  const { telegram: _removed, ...detached } = recovered;
  await inbox.saveState(detached);
  const history = await inbox.loadState();
  assert.deepEqual(history, detached);
  assert.equal(telegramGeneral(generic, locator => knownTelegramMessage(history, locator)), true);
  assert.equal(telegramGeneral(named, locator => knownTelegramMessage(history, locator)), false);
});

test("independent provider bindings preserve mixed history and session-global intent ownership", async t => {
  const { inbox, state, statePath } = await fixture(t);
  assert.equal(await inbox.peekState(), undefined);
  await inbox.acceptGitHub(state, message);
  const github = await inbox.loadState();
  assert.ok(hasGitHub(github));
  const telegram = { ...github, telegram: telegramBinding(state).telegram };
  await inbox.saveState(telegram);
  assert.equal(await inbox.acceptTelegram(telegram, telegramMessage, ["review_bot"]), "accepted");
  const reference = telegramReference(telegramTarget);
  assert.deepEqual(resolveTelegramDestination(telegram, reference), telegramTarget);
  assert.equal(resolveTelegramDestination(telegram, reference.replace(":7:", ":8:")), undefined);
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
  for (const topicId of [8, telegramTarget.messageId, undefined]) {
    await assert.rejects(inbox.saveState({ ...publishing, replies: { ...publishing.replies,
      [outcome.id]: { ...outcome, result: { ...result, topicId } } } }), /Invalid inbox reply/);
  }
  const published = { ...publishing, replies: { ...publishing.replies, [outcome.id]: outcome } };
  await inbox.saveState(published);
  assert.deepEqual(resolveTelegramDestination(published, telegramReference(result)), result);

  const { telegram: _removed, ...neutral } = published;
  await inbox.saveState(neutral);
  assert.deepEqual(await inbox.loadState(), neutral);
  assert.equal(resolveTelegramDestination(neutral, reference), undefined);
  await assert.rejects(inbox.acceptTelegram(published, telegramMessage, ["review_bot"]), /Reload inbox/);
});

async function slackFixture(t: TestContext) {
  const { inbox, state: github } = await fixture(t);
  await inbox.saveState(github);
  const teamId = "T1", appId = "A1", channelId = "C1";
  const generations = { assignmentId: randomUUID(), credentialGeneration: randomUUID(), policyRevision: randomUUID() };
  const state: SlackState = { ...github, slack: { active: true, config: {
    teamId, appId, ...generations, botId: "B1", userId: "U1", operatorId: "U2", senderIds: [], channels: [{ channelId, mode: "all" }],
    writesEnabled: true, uploadsEnabled: true, activityEnabled: false,
  } } };
  await inbox.saveState(state);
  const target = { teamId, appId, channelId };
  const native = { target: { ...target, ts: "1700000000.000001" }, kind: "message" as const, eventId: "Ev123", addressed: false };
  const stage: SlackStage = { ...native, ...generations, id: slackEventId(native), actor: { bot_id: "B2" }, body: "note", fileIds: ["F1"] };
  return { inbox, state, target, stage, native, generations };
}

test("Slack v6 stages survive acquisition failure, then atomically become verified pending messages", async t => {
  const { inbox, state, native, stage, generations } = await slackFixture(t);
  const current = () => true;
  const stale = structuredClone(state);
  for (const invalid of [{ credentialGeneration: randomUUID() }, { policyRevision: randomUUID() }, { assignmentId: randomUUID() },
    { actor: { user: "U2", app_id: "A2" } }, { actor: { user: "U2", extra: "unexpected" } }, { body: "x".repeat(160001) }]) {
    assert.equal(await inbox.stageSlack(state, { ...stage, ...invalid }, current), "irrelevant");
  }
  assert.equal(await inbox.stageSlack(state, stage, current), "staged");
  await assert.rejects(inbox.saveState(stale), /staged Slack/);
  const loaded = await inbox.loadState();
  assert.ok(hasSlack(loaded) && hasGitHub(loaded));
  assert.deepEqual(loaded.messages, {});
  assert.deepEqual(loaded.slackStages, { [stage.id]: stage });
  assert.equal(await inbox.stageSlack(loaded, stage, current), "duplicate");
  await assert.rejects(inbox.stageSlack(loaded, { ...stage, body: "changed" }, current), /Conflicting/);
  const { assignmentId, policyRevision } = generations;
  const bytes = Buffer.from("abc");
  const source: SlackSource = { ...native, provider: "slack", id: stage.id, assignmentId, policyRevision, senderId: "B2", senderBot: true,
    attachments: [{ status: "available", id: "F1", name: "file.txt", size: 3, artifact: fileArtifact(bytes, "file.txt") }] };
  const accept = () => inbox.acceptSlack(loaded, source, stage.body, undefined, current);
  await assert.rejects(accept());
  assert.deepEqual(await inbox.loadState(), loaded);
  await inbox.storeFile(bytes, "file.txt");
  await assert.rejects(inbox.acceptSlack(loaded, source, "changed", undefined, current), /conflicting/);
  assert.equal(await accept(), "accepted");
  assert.equal(await accept(), "duplicate");
  assert.equal(await inbox.stageSlack(loaded, stage, current), "duplicate");
  assert.deepEqual(loaded.slackStages, {});
  assert.deepEqual(await inbox.loadState(), loaded);
  const record = loaded.messages[stage.id];
  assert.ok(isSlackRecord(record) && record.status === "pending" && isPassiveDelivery(record));
  const text = envelope(record, "", await inbox.readArtifact(record));
  assert.match(text, /passive peer context/);
  const attempt = { ...record, status: "dispatching" as const, envelopeDigest: digest(text) };
  assert.ok(matchesStartup(attempt, { text, customType: "pi-bots-slack" }));
  assert.ok(!matchesStartup(attempt, { text, customType: "pi-bots-discord" }));
});

test("Slack stages survive pause but cannot cross an operation or binding change", async t => {
  const { inbox, state, stage } = await slackFixture(t);
  await assert.rejects(inbox.stageSlack(state, stage, () => false), /operation changed/);
  assert.deepEqual(await inbox.loadState(), state);
  await inbox.stageSlack(state, stage, () => true);
  const paused = { ...state, slack: { ...state.slack, active: false } };
  await inbox.saveState(paused);
  await inbox.discardSlack(state, stage.id, () => true);
  assert.deepEqual(await inbox.loadState(), paused);
  await inbox.saveState(state);
  const rotated = { ...state, slack: { active: true, config: { ...state.slack.config, credentialGeneration: randomUUID() } } };
  await assert.rejects(inbox.saveState(rotated), /Invalid Slack stage/);
  await inbox.discardSlack(state, stage.id, () => true);
  assert.deepEqual((await inbox.loadState())?.slackStages, {});
  await inbox.stageSlack(state, stage, () => true);
  await inbox.saveState({ ...rotated, slackStages: {} });
  assert.equal(await inbox.stageSlack(state, stage, () => true), "irrelevant");
});

test("Slack interaction binds the publication and exact label before admission", async t => {
  const { inbox, state, target, generations, native } = await slackFixture(t);
  const { assignmentId, policyRevision } = generations;
  const intent: SlackReply = { provider: "slack", assignmentId, id: "button", target, status: "publishing", bodyDigest: digest("Pick"),
    bodyStored: true, startedAt: cutoff, buttons: [["Yes"]] };
  state.replies.button = intent;
  await inbox.saveState(state);
  state.replies.button = { ...intent, status: "published", result: native.target, publishedAt: cutoff };
  await inbox.saveState(state);
  const choice = { kind: "interaction" as const, target: native.target, actionId: slackButtonId(intent, 0, 0), actionTs: "1700000001.000001" };
  const id = slackEventId({ ...choice, senderId: "U2" });
  const stage: SlackStage = { ...choice, ...generations, actor: { user: "U2" }, id };
  assert.equal(await inbox.stageSlack(state, stage, () => true), "staged");
  const source: SlackSource = { ...choice, provider: "slack", id, assignmentId, policyRevision, senderId: "U2", senderBot: false,
    reference: { digest: intent.bodyDigest } };
  await assert.rejects(inbox.acceptSlack(state, source, "No", "Pick", () => true), /Invalid Slack choice/);
  assert.equal(await inbox.acceptSlack(state, source, "Yes", "Pick", () => true), "accepted");
  assert.equal(await inbox.readReference(state.messages[id]), "Pick");
});

test("Slack upload allocation is authorized once and cannot be changed or dropped", async t => {
  const { inbox, state, target, generations } = await slackFixture(t);
  const intent: SlackReply = { provider: "slack", assignmentId: generations.assignmentId, id: "upload", target, status: "publishing",
    bodyDigest: digest("caption"), bodyStored: true, startedAt: cutoff, attachment: { artifact: await inbox.storeFile(Buffer.from("abc"), "file.txt") } };
  const allocated = { ...intent, fileId: "F1" };
  const save = (upload: SlackReply) => inbox.saveState({ ...state, replies: { upload } });
  await assert.rejects(save(allocated), /new Slack reply/);
  await save(intent);
  await assert.rejects(save({ ...allocated, status: "failed" }), /allocation/);
  state.slack.config.uploadsEnabled = false;
  await assert.rejects(save(allocated), /allocation/);
  state.slack.config.uploadsEnabled = true;
  await save(allocated);
  assert.ok(sameReplyRequest(allocated, intent));
  await assert.rejects(save(intent), /allocation/);
  await assert.rejects(save({ ...allocated, fileId: "F2" }), /allocation/);
  await save({ ...allocated, status: "published", result: { ...target, fileId: "F1" }, publishedAt: cutoff });
  assert.ok((await inbox.loadState())?.replies.upload.status === "published");
});

test("Discord v6 admission fences old grants, retains snapshots and never routes passive peers through Telegram", async t => {
  const { inbox, state: github } = await fixture(t);
  await inbox.acceptGitHub(github, message);
  const assignmentId = randomUUID(), policyRevision = randomUUID();
  const state: DiscordState = { ...github, telegram: telegramBinding(github).telegram, discord: { active: true, config: {
    botId: "101", applicationId: "102", assignmentId, policyRevision, credentialGeneration: randomUUID(),
    operatorId: "103", senderIds: [], channels: [{ channelId: "200", guildId: "100", mode: "addressed" }],
    writesEnabled: true, uploadsEnabled: false, activityEnabled: false,
  } } };
  await inbox.saveState(state);
  const context = "\ufeffsource\r\n";
  const artifact = await inbox.storeFile(Buffer.from("abc"), "file.txt");
  const source: DiscordSource = {
    provider: "discord", id: "discord:101:message:300", kind: "message", target: { botId: "101", channelId: "201", messageId: "300" },
    assignmentId, policyRevision, senderId: "103", senderBot: false, guildId: "100", publicParentId: "200", addressed: false,
    reference: { kind: "forward", channelId: "999", messageId: "299", digest: digest(context),
      attachments: [{ status: "available", id: "7", name: "file.txt", size: 3, artifact }] },
  };
  const accept = () => inbox.acceptDiscord(state, source, "hello", context, () => true);
  assert.equal(await accept(), "irrelevant");
  state.discord.config.channels[0].mode = "all";
  state.discord.config.policyRevision = randomUUID();
  await inbox.saveState(state);
  assert.equal(await accept(), "irrelevant");
  source.policyRevision = state.discord.config.policyRevision;
  source.senderId = "104";
  source.senderBot = true;
  assert.equal(await accept(), "accepted");
  assert.equal(await accept(), "duplicate");
  const loaded = await inbox.loadState();
  assert.ok(hasDiscord(loaded) && hasGitHub(loaded) && hasTelegram(loaded));
  const record = loaded.messages[source.id];
  assert.ok(isDiscordRecord(record) && isPassiveDelivery(record));
  assert.deepEqual(discordFiles(record.source), [artifact]);
  assert.equal(await inbox.readReference(record), context);
  const attempt = { ...record, status: "dispatching" as const, envelopeDigest: digest("payload") };
  assert.ok(matchesStartup(attempt, { text: "payload", customType: "pi-bots-discord" }));
  assert.ok(!matchesStartup(attempt, { text: "payload", customType: "pi-bots-telegram" }));
  assert.deepEqual(telegramFeedbackRecords([{ ...record, status: "delivered" }]), []);
  assert.deepEqual(resolveDiscordDestination(loaded, "discord:101:201:300"), source.target);
  assert.equal(resolveDiscordDestination(loaded, "discord:101:201"), undefined);
  assert.equal(destinationProvider("unknown:101:201"), undefined);
  assert.equal(destinationProvider("discord:101:201:300"), "discord");
  await assert.rejects(inbox.saveState({ ...loaded, discord: { ...loaded.discord, config: { ...loaded.discord.config, assignmentId: "bad" } } }));
  await assert.rejects(inbox.saveState({ ...loaded, messages: { ...loaded.messages,
    [source.id]: { ...record, source: Object.assign({}, source, { token: "forbidden" }) } } }));
  await writeFile(inbox.referencePath(record)!, "changed");
  await assert.rejects(inbox.readReference(record), /digest mismatch/);
});

test("Discord buttons require exact immutable publication and assignment evidence", async t => {
  const { inbox, state: github } = await fixture(t);
  const assignmentId = randomUUID(), policyRevision = randomUUID();
  const state: DiscordState = { ...github, discord: { active: true, config: {
    botId: "101", applicationId: "102", assignmentId, policyRevision, credentialGeneration: randomUUID(),
    operatorId: "103", senderIds: [], channels: [{ channelId: "200", mode: "all" }],
    writesEnabled: true, uploadsEnabled: false, activityEnabled: false,
  } } };
  await inbox.saveState(state);
  const target = { botId: "101", channelId: "200" };
  const intent: DiscordReply = { provider: "discord", id: "call/1", target, assignmentId, status: "publishing", startedAt: cutoff,
    bodyStored: true, bodyDigest: digest("Which?"), buttons: [["One", "Two"]] };
  await inbox.storeContent("Which?");
  state.replies[intent.id] = intent;
  await inbox.saveState(state);
  assert.ok(!sameReplyRequest(intent, { ...intent, buttons: [["Other"]] }));
  const result = { ...target, messageId: "300" };
  state.replies[intent.id] = { ...intent, status: "published", result, publishedAt: cutoff };
  await inbox.saveState(state);
  const source: DiscordSource = { provider: "discord", id: "discord:101:interaction:301", target: result, assignmentId, policyRevision,
    kind: "interaction", interactionId: "301", applicationId: "102", senderId: "103", senderBot: false,
    customId: discordButtonId(intent, 0, 1), reference: { kind: "target", channelId: "200", messageId: "300", digest: intent.bodyDigest } };
  assert.equal(discordEventId(source), source.id);
  assert.equal(await inbox.acceptDiscord(state, source, "Two", "Which?", () => true), "accepted");
  const invalid = { ...source, id: "discord:101:interaction:302", interactionId: "302" };
  await assert.rejects(inbox.acceptDiscord(state, invalid, "One", "Which?", () => true), /Invalid Discord choice/);
  state.discord.config.assignmentId = randomUUID();
  await inbox.saveState(state);
  assert.equal(await inbox.acceptDiscord(state, invalid, "Two", "Which?", () => true), "irrelevant");
  assert.equal(resolveDiscordDestination(state, "discord:101:200:300"), undefined);
  assert.deepEqual(await inbox.loadState(), state);
});

test("bound Telegram preserves preactivation scopes but requires activation for reception and delivery", async t => {
  const { inbox, state, statePath } = await fixture(t);
  const binding = telegramBinding(state);
  const preactivation: BoundTelegramState = { ...binding, telegram: { config: binding.telegram.config, active: false } };
  await inbox.saveState(preactivation);
  assert.deepEqual(await inbox.loadState(), preactivation);
  await assert.rejects(inbox.acceptTelegram(preactivation, telegramMessage, ["review_bot"]), /binding is not active/);
  assert.deepEqual((await inbox.peekState())?.messages, {});

  const activatedAt = "2026-11-30T12:00:02.000Z";
  const active: BoundTelegramState = { ...binding, telegram: { ...binding.telegram, active: true, activatedAt } };
  await inbox.saveState(active);
  assert.equal(await inbox.acceptTelegram(active, telegramMessage, ["review_bot"]), "irrelevant");
  assert.equal(await inbox.acceptTelegram(active, { ...telegramMessage, triggeredAt: activatedAt }, ["review_bot"]), "accepted");
  const record = active.messages[telegramMessage.id];
  assert.ok(isTelegramRecord(record));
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

test("session writer claims are exclusive, exact-marker recovery fences the old owner", async t => {
  const { inbox, dir, sessionId, sessionFile } = await fixture(t);
  const other = new Inbox(dir, sessionId, sessionFile);
  const first = await inbox.claimWriter();
  try {
    let observed: import("../extensions/core/inbox.ts").SessionWriterInfo | undefined;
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

test("bot availability observes the matching assignment without changing state or writer ownership", async t => {
  const { inbox, dir, state, sessionId, sessionFile, sessionDir, statePath } = await fixture(t);
  const paused = telegramBinding(state);
  paused.telegram.active = false;
  const { botId, assignmentId } = paused.telegram.config;
  const owner = { sessionId, sessionFile, assignmentId };
  const filelessOwner = { sessionId, assignmentId };
  let reservation: typeof owner | typeof filelessOwner = owner;
  const availability = (observed: typeof owner | typeof filelessOwner = owner) =>
    Inbox.botAvailability(dir, "telegram", botId, observed, () => reservation, false);
  assert.equal(await availability(), "Unknown"); // No persisted assignment evidence yet.
  assert.equal(await Inbox.botAvailability(dir, "telegram", botId, undefined, () => undefined, true), "In use");
  await inbox.saveState(paused);
  const original = await readFile(statePath);
  const lock = join(sessionDir, "writer.lock");
  let writer = await inbox.claimWriter();
  try {
    // Before the first message: Pi has a session-file path but no transcript yet.
    assert.equal(await availability(), "In use");
    // A reservation not yet strengthened with a session-file path is consistent.
    reservation = filelessOwner;
    assert.equal(await availability(filelessOwner), "In use");
    reservation = owner;
    // Assignment identity mismatch is ambiguous.
    reservation = { ...owner, assignmentId: crypto.randomUUID() };
    assert.equal(await availability(), "Unknown");
    reservation = owner;
    assert.equal(await availability({ ...owner, sessionFile: join(dir, "different.jsonl") }), "Unknown");
    assert.equal(writer.fence(), true);
  } finally { await writer.close(); }
  // Message-free normal exit (also the writer release a session switch performs
  // before any transcript exists): the assignment remains but is available.
  assert.equal(await availability(), "Available");
  // Message-free forced termination: a verified-dead writer PID is available.
  writer = await inbox.claimWriter();
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(dead, "exit");
  assert.ok(dead.pid);
  const nonce = (await readdir(lock))[0];
  await writeFile(join(lock, nonce), JSON.stringify({ nonce, pid: dead.pid }));
  assert.equal(await availability(), "Available");
  await writer.close();
  // Resume, then the first message persists a transcript: still in use.
  writer = await inbox.claimWriter();
  try {
    assert.equal(await availability(), "In use");
    await writeFile(sessionFile, "transcript fixture");
    assert.equal(await availability(), "In use");
    assert.equal(writer.fence(), true);
    assert.deepEqual(await readFile(statePath), original);
  } finally { await writer.close(); }
  assert.equal(await availability(), "Available");
  // Interrupted (empty) and malformed writer locks are ambiguous.
  await mkdir(lock);
  assert.equal(await availability(), "Unknown");
  assert.deepEqual(await readdir(lock), []);
  await rm(lock, { recursive: true });
  await mkdir(lock);
  await writeFile(join(lock, "bogus"), "not a writer marker");
  assert.equal(await availability(), "Unknown");
  assert.deepEqual(await readFile(statePath), original);
  await writeFile(statePath, "{");
  assert.equal(await availability(), "Unknown");
  assert.equal(await readFile(statePath, "utf8"), "{");
});

test("current inbox rejects unsupported fields and missing artifact aliases or assignment IDs", async t => {
  const { inbox, state, statePath } = await fixture(t);
  await inbox.acceptGitHub(state, message);
  const record = state.messages[message.id];
  const telegram = telegramBinding(state).telegram;
  for (const invalid of [
    { ...state, active: true },
    { ...state, config: {} },
    { ...state, messages: { [message.id]: { ...record, fileName: undefined } } },
    { ...state, messages: { [message.id]: { ...record, source: { ...record.source, provider: undefined } } } },
    { ...state, telegram: { ...telegram, config: { ...telegram.config, assignmentId: undefined } } },
  ]) {
    const raw = JSON.stringify(invalid);
    await writeFile(statePath, raw);
    await assert.rejects(inbox.peekState(), /Invalid .*inbox/);
    assert.equal(await readFile(statePath, "utf8"), raw);
  }
});

test("unsupported state blocks reads and writes until archived under the session writer", async t => {
  const { inbox, state, statePath, sessionDir, artifactPath } = await fixture(t);
  await inbox.acceptGitHub(state, message);
  const old = state.messages[message.id];
  for (const version of [undefined, 7]) {
    await writeFile(statePath, JSON.stringify({ ...state, version }));
    await assert.rejects(inbox.peekState(), /Unsupported inbox version/);
  }
  const raw = JSON.stringify({ ...state, version: 5 });
  await writeFile(statePath, raw);
  await assert.rejects(inbox.peekState(), /Unsupported inbox version/);
  await assert.rejects(inbox.loadState(), /Unsupported inbox version/);
  await assert.rejects(inbox.saveState(state), /Unsupported inbox version/);
  await assert.rejects(inbox.acceptGitHub(state, { ...message, id: "new", contentId: "new" }), /Unsupported inbox version/);
  assert.equal(await readFile(statePath, "utf8"), raw);
  assert.deepEqual(await readFile(artifactPath), Buffer.from(message.body));
  const writer = await inbox.claimWriter();
  try {
    const archive = await inbox.archiveUnsupported(writer);
    assert.ok(archive);
    assert.equal(await readFile(join(archive, "state.json"), "utf8"), raw);
    assert.deepEqual(await readFile(join(archive, "artifacts", basename(artifactPath))), Buffer.from(message.body));
    assert.deepEqual(await readFile(inbox.exposedPath(old)), Buffer.from(message.body));
    assert.equal(await inbox.peekState(), undefined);
    assert.equal(writer.fence(), true);
    assert.ok((await readdir(sessionDir)).includes("writer.lock"));
    const fresh = { ...state, messages: {}, replies: {}, reactionTargets: {} };
    assert.equal(await inbox.acceptGitHub(fresh, { ...message, body: "# Request\n@bot new content" }), true);
    const current = await inbox.peekState();
    assert.ok(hasGitHub(current));
    assert.notEqual(current.messages[message.id].deliveryId, old.deliveryId);
    assert.notEqual(current.messages[message.id].fileName, old.fileName);
    assert.equal(await inbox.readArtifact(current.messages[message.id]), "# Request\n@bot new content");
    assert.equal(await inbox.archiveUnsupported(writer), undefined);
    assert.deepEqual(await inbox.peekState(), current);
    assert.deepEqual(await readFile(inbox.exposedPath(old)), Buffer.from(message.body));
  } finally { await writer.close(); }
  await assert.rejects(inbox.archiveUnsupported(writer), /ownership changed/);
});

test("Telegram external references are context only, absent from passive receipts", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const { chatId } = telegramTarget;
  binding.telegram.config.conversationReception = { [chatId]: { allSince: cutoff, topics: {} } };
  await inbox.saveState(binding);
  const original = { kind: "hidden_user" as const, date: cutoff, name: "A\nB" };
  const reference = { origin: "external" as const, original, messageId: 500, quote: { text: "selected", position: 0 },
    media: { kind: "document" as const, originalName: "report" } };
  const names = ["review_bot"];
  const request = { ...telegramMessage, reference };
  assert.equal(await inbox.acceptTelegram(binding, request, names), "accepted");
  assert.equal(await inbox.acceptTelegram(binding, { ...request, reference: { ...reference, messageId: undefined } }, names), "duplicate");
  await assert.rejects(inbox.acceptTelegram(binding, { ...request, reference: { ...reference, quote: { text: "changed", position: 0 } } }, names), /duplicate conflict/);
  const record = (await inbox.peekState())!.messages[request.id];
  assert.equal(await inbox.readReference(record), undefined);
  assert.equal(inbox.referencePath(record), undefined);
  const rendered = envelope(record, "", request.body);
  assert.match(rendered, /External reply origin:?.*A\\nB/);
  assert.match(rendered, /External message ID: 500/);
  assert.match(rendered, /Full referenced message unavailable/);
  assert.match(rendered, /Referenced attachment unavailable: .*report/);
  assert.ok(rendered.endsWith(request.body));
  assert.equal(resolveTelegramDestination(binding, telegramReference({ ...telegramTarget, messageId: 500 })), undefined);
  const target = { ...telegramTarget, messageId: 43 };
  const peer = { ...request, id: telegramEventId(target), target, senderBot: true as const, senderId: "33" };
  assert.equal(await inbox.acceptTelegram(binding, { ...peer, addressing: { kind: "reply" },
    reference: { origin: "telegram", messageId: 40, author: { id: "10", bot: true } }, forwardedFrom: original }, names), "irrelevant");
  assert.equal(await inbox.acceptTelegram(binding, peer, names), "accepted");
  const passive = binding.messages[peer.id];
  assert.ok(isTelegramRecord(passive));
  assert.equal(passive.source.reference, undefined);
  assert.equal(await inbox.acceptTelegram(binding, peer, names), "duplicate");
});

test("Telegram native reply context is immutable, separate from the exact artifact and not a write destination", async t => {
  const { inbox, binding, sessionDir } = await savedTelegram(t);
  const parent = "First proposal 🚀\r\n";
  const request: TelegramIncoming = { ...telegramMessage, referenceBody: parent, reference: {
    origin: "telegram", messageId: 41, author: { id: "10", bot: true },
    content: { format: "text", digest: digest(parent) },
    quote: { text: "First", position: 0, isManual: true },
  } };
  assert.equal(await inbox.acceptTelegram(binding, request, ["review_bot"]), "accepted");
  const record = binding.messages[request.id];
  assert.ok(isTelegramRecord(record));
  assert.equal(await inbox.readArtifact(record), telegramMessage.body);
  const snapshot = await inbox.readReference(record);
  assert.equal(snapshot, parent);
  const text = envelope(record, "", request.body, inbox.exposedPath(record), snapshot);
  assert.match(text, /In reply to: telegram:10:-10022:7:41/);
  assert.match(text, /Selected quote .*"First"/);
  assert.match(text, /First proposal 🚀/);
  assert.ok(text.endsWith(telegramMessage.body));
  assert.equal(resolveTelegramDestination(binding, telegramReference({ ...telegramTarget, messageId: 41 })), undefined);
  assert.equal(request.reference?.origin, "telegram");
  const modified = "Edited later";
  assert.equal(await inbox.acceptTelegram(binding, { ...request, referenceBody: modified, reference: {
    ...request.reference!, content: { format: "text", digest: digest(modified) },
  } }, ["review_bot"]), "duplicate");
  const restored = (await inbox.peekState())!.messages[request.id];
  assert.deepEqual(restored, JSON.parse(JSON.stringify(record)));
  assert.equal(await inbox.readReference(restored), parent);
  assert.equal(envelope(restored, "", request.body, inbox.exposedPath(restored), parent), text);
  await assert.rejects(inbox.acceptTelegram(binding, { ...request, reference: {
    ...request.reference!, messageId: 40,
  } }, ["review_bot"]), /duplicate conflict/);
  const path = join(sessionDir, "artifacts", digest("telegram-content:" + digest(parent)) + ".md");
  await writeFile(path, "corruption");
  await assert.rejects(inbox.readReference(record), /digest mismatch/);
  await assert.rejects(inbox.acceptTelegram(binding, request, ["review_bot"]), /digest mismatch/);
});

test("Telegram selections retain verified context, deduplicate native queries and expire with authorization", async t => {
  const { inbox, binding, statePath } = await savedTelegram(t);
  const context = { chat: { type: "supergroup" as const, isForum: true } };
  await inbox.acceptTelegram(binding, { ...telegramMessage, context, conversationTopic: "7" }, ["review_bot"], { id: 7, messageId: 7, name: "Topic" });
  const prefix = "Q".repeat(16 * 1024 - 1);
  const question = prefix + "🚀 remainder";
  await inbox.storeContent(question);
  const assignmentId = binding.telegram.config.assignmentId;
  const keyboard = { assignmentId, rows: [["Yes", "No"]] };
  const intent: TelegramReply = { provider: "telegram", id: "question", target: telegramTarget, status: "publishing",
    keyboard, bodyDigest: digest(question), bodyStored: true, startedAt: cutoff };
  const moved = { ...intent, keyboard: { ...keyboard, assignmentId: "b72b6448-c78d-453d-9fe5-d2cb423b2494" } };
  assert.equal(sameReplyRequest(intent, moved), false);
  binding.replies[intent.id] = moved;
  await assert.rejects(inbox.saveState(binding), /Invalid new Telegram reply intent/);
  binding.replies[intent.id] = intent;
  await inbox.saveState(binding);
  const changed = { ...intent, keyboard: { assignmentId, rows: [["No", "Yes"]] } };
  await assert.rejects(inbox.saveState({ ...binding, replies: { [intent.id]: changed } }), /Cannot replace reply intent/);
  const markup = telegramKeyboardMarkup(intent)!;
  const target = { ...telegramTarget, messageId: 90 };
  const input = { queryId: "opaque", updateId: 101, observedAt: cutoff, senderId: "22", target, isTopicMessage: true,
    context, markup, data: markup.inline_keyboard[0][1].callback_data };
  assert.equal(await inbox.acceptTelegramCallback(binding, input, []), "irrelevant");
  binding.replies[intent.id] = { ...intent, status: "published", result: target, publishedAt: cutoff };
  await inbox.saveState(binding);
  assert.equal(await inbox.acceptTelegramCallback(binding, { ...input, senderId: "23" }, []), "irrelevant");
  assert.equal(await inbox.acceptTelegramCallback(binding, { ...input, data: "forged" }, []), "irrelevant");
  await assert.rejects(inbox.acceptTelegramCallback(binding, input, [], () => false), /operation changed/);
  assert.equal(await inbox.acceptTelegramCallback(binding, input, []), "accepted");
  const id = telegramCallbackEventId("10", input.queryId);
  const record = binding.messages[id];
  assert.ok(isTelegramRecord(record));
  assert.equal(await inbox.readArtifact(record), "No");
  assert.equal(await inbox.readReference(record), question);
  const path = inbox.referencePath(record)!;
  assert.equal(await readFile(path, "utf8"), question);
  const text = envelope(record, "", "No", inbox.exposedPath(record), question, undefined, path);
  assert.ok(text.includes(JSON.stringify(path)) && text.includes(intent.bodyDigest) && text.endsWith("No"));
  assert.ok(text.includes(prefix) && !text.includes("remainder") && !text.includes("�"));
  assert.deepEqual(knownTelegramMessage(binding, target), binding.replies[intent.id]);
  const restored = await inbox.loadState();
  assert.ok(hasTelegram(restored));
  const later = "2030-01-01T00:00:00.000Z";
  assert.equal(await inbox.acceptTelegramCallback(restored, { ...input, observedAt: later, updateId: 102 }, []), "duplicate");
  assert.deepEqual(restored.messages[id], record);
  await assert.rejects(inbox.acceptTelegramCallback(restored, { ...input, data: markup.inline_keyboard[0][0].callback_data }, []), /duplicate conflict/);
  const highlighted = telegramKeyboardMarkup(intent, { row: 0, col: 1 })!;
  assert.equal(await inbox.acceptTelegramCallback(restored, { ...input, markup: highlighted, queryId: "again", updateId: 103 }, []), "accepted");
  const again = restored.messages[telegramCallbackEventId("10", "again")];
  assert.equal(await inbox.readArtifact(again), "No");
  assert.ok(isTelegramRecord(again));
  const previous = { ...record, status: "delivered" as const, deliveredAt: cutoff, feedback: { status: "attempted" as const } };
  const latest = { ...again, status: "delivered" as const, deliveredAt: later, feedback: { status: "queued" as const } };
  assert.deepEqual(telegramFeedbackRecords([latest, previous]), [latest]);
  assert.deepEqual(telegramFeedbackRecords([{ ...latest, feedback: undefined }, previous]), []);
  const forgedMarkup = structuredClone(highlighted);
  forgedMarkup.inline_keyboard[0][1].text = "✓ Forged";
  assert.equal(await inbox.acceptTelegramCallback(restored, { ...input, markup: forgedMarkup, queryId: "forged" }, []), "irrelevant");
  assert.equal(matchesTelegramDelivery(record, restored.telegram, []), true);
  assert.equal(matchesTelegramDelivery(record, { ...restored.telegram, config: {
    ...restored.telegram.config, assignmentId: moved.keyboard.assignmentId,
  } }, []), false);
  restored.telegram.config.senders["22"] = later;
  await inbox.saveState(restored);
  assert.equal(matchesTelegramDelivery(record, restored.telegram, []), false);
  assert.equal(await inbox.acceptTelegramCallback(restored, { ...input, queryId: "late", observedAt: later }, []), "irrelevant");
  await writeFile(path, "replaced");
  await assert.rejects(inbox.readReference(record), /digest mismatch/);
  for (const patch of [{ col: 0 }, { replyId: "foreign" }, { assignmentId: moved.keyboard.assignmentId }]) {
    const forged = structuredClone(restored);
    const selection = forged.messages[id];
    assert.ok(isTelegramRecord(selection));
    Object.assign(selection.source.callback!, patch);
    await writeFile(statePath, JSON.stringify(forged));
    await assert.rejects(inbox.peekState(), /Invalid Telegram/);
  }
});

test("Telegram selections reference the submitted file even without a caption", async t => {
  const { inbox, state } = await fixture(t);
  const binding = telegramBinding(state);
  const config = binding.telegram.config;
  config.chats["22"] = cutoff;
  config.uploadsEnabled = true;
  await inbox.saveState(binding);
  const artifact = await inbox.storeFile(Buffer.from("original"), "image.jpg");
  await inbox.storeContent("");
  const intent: TelegramReply = { provider: "telegram", id: "photo", target: { botId: "10", chatId: "22" },
    attachment: { presentation: "photo", artifact }, keyboard: { assignmentId: config.assignmentId, rows: [["Keep"]] },
    status: "publishing", bodyDigest: digest(""), bodyStored: true, startedAt: cutoff };
  binding.replies[intent.id] = intent;
  await inbox.saveState(binding);
  const target = { ...intent.target, messageId: 90 };
  binding.replies[intent.id] = { ...intent, status: "published", result: target, publishedAt: cutoff };
  await inbox.saveState(binding);
  const markup = telegramKeyboardMarkup(intent)!;
  assert.equal(await inbox.acceptTelegramCallback(binding, { target, queryId: "photo", updateId: 1, observedAt: cutoff,
    senderId: "22", context: { chat: { type: "private" } }, isTopicMessage: false, markup,
    data: markup.inline_keyboard[0][0].callback_data }, []), "accepted");
  const record = binding.messages[telegramCallbackEventId("10", "photo")];
  assert.ok(isTelegramRecord(record));
  assert.deepEqual(record.source.reference?.attachment, intent.attachment);
  const text = envelope(record, "", "Keep", inbox.exposedPath(record), await inbox.readReference(record), ref => inbox.exposedFilePath(ref));
  assert.match(text, /no caption/);
  assert.ok(text.includes(artifact.fileName));
});

test("Telegram reactions use distinct event identities, known targets and exact retained content", async t => {
  const { inbox, binding } = await savedTelegram(t);
  assert.equal(await inbox.acceptTelegram(binding, telegramMessage, ["review_bot"]), "accepted");
  const input: TelegramReactionInput = { updateId: 99, chatId: telegramTarget.chatId, messageId: telegramTarget.messageId,
    senderId: "22", triggeredAt: cutoff, old: [], next: [{ type: "emoji", emoji: "🦄" }],
    context: { chat: { type: "supergroup", isForum: true }, sender: { name: "Human" } } };
  const id = (v: TelegramReactionInput) => telegramReactionEventId("10", v.updateId, v.triggeredAt);
  const accept = (v: TelegramReactionInput) => inbox.acceptTelegramReaction(binding, "10", v, ["review_bot"]);
  assert.equal(await accept({ ...input, senderId: "23" }), "irrelevant");
  assert.equal(await accept({ ...input, chatId: "-10023" }), "irrelevant");
  assert.equal(await accept({ ...input, messageId: 43 }), "irrelevant");
  assert.equal(await accept({ ...input, triggeredAt: "2000-01-01T00:00:00.000Z" }), "irrelevant");
  assert.equal(await accept({ ...input, old: input.next, next: [] }), "irrelevant");
  assert.equal(await accept(input), "accepted");
  assert.equal(await accept(input), "duplicate");
  const first = binding.messages[id(input)];
  assert.ok(isTelegramRecord(first));
  assert.equal(first.source.target.topicId, telegramTarget.topicId);
  assert.equal(await inbox.readArtifact(first), telegramMessage.body);
  const reactionText = envelope(first, "", telegramMessage.body);
  assert.match(reactionText, /Incoming Telegram reaction/);
  assert.match(reactionText, /Added reactions: .*🦄/);
  assert.match(reactionText, /not a new request/);
  const withFeedback = { ...first, feedback: { status: "queued" as const } };
  await assert.rejects(inbox.saveState({ ...binding, messages: { ...binding.messages, [first.messageId]: withFeedback } }),
    /Invalid Telegram inbox record/);
  const delivered = { ...withFeedback, status: "delivered" as const, dispatchedAt: cutoff, deliveredAt: cutoff,
    envelopeDigest: digest(reactionText) };
  binding.messages[first.messageId] = delivered;
  await inbox.saveState(binding);
  assert.equal(await accept(input), "duplicate");
  assert.deepEqual((await inbox.peekState())?.messages[first.messageId], delivered);
  assert.equal(resolveTelegramDestination(binding, telegramReference(telegramTarget))?.messageId, telegramTarget.messageId);
  assert.equal(await accept({ ...input, updateId: 100, old: input.next, next: [{ type: "custom_emoji", custom_emoji_id: "9876543210123456789" }] }), "accepted");
  assert.equal(await accept({ ...input, updateId: 101 }), "accepted");
  assert.equal(await accept({ ...input, triggeredAt: "2030-01-01T00:00:00.000Z" }), "accepted");
  assert.equal(Object.keys(binding.messages).length, 5);
  const replyBody = "Exact outgoing Markdown café\r\n";
  await inbox.storeContent(replyBody);
  const intent: TelegramReply = { provider: "telegram", id: "new-reply", target: telegramTarget,
    status: "publishing", bodyDigest: digest(replyBody), bodyStored: true, startedAt: cutoff };
  binding.replies[intent.id] = intent;
  await inbox.saveState(binding);
  assert.equal(await accept({ ...input, updateId: 102, messageId: 90 }), "irrelevant");
  binding.replies[intent.id] = { ...intent, status: "published", result: { ...telegramTarget, messageId: 90 }, publishedAt: cutoff };
  await inbox.saveState(binding);
  const onReply = { ...input, updateId: 102, messageId: 90 };
  assert.equal(await accept(onReply), "accepted");
  const received = binding.messages[id(onReply)];
  assert.ok(isTelegramRecord(received));
  assert.equal(received.source.reaction?.contentAvailable, true);
  assert.equal(await inbox.readArtifact(received), replyBody);
  assert.match(envelope(received, "", replyBody), /original submitted Markdown/);
  const historical: TelegramReply = { provider: "telegram", id: "historical", target: telegramTarget,
    status: "publishing", bodyDigest: digest("Historical reply"), startedAt: cutoff };
  binding.replies[historical.id] = historical;
  await inbox.saveState(binding);
  binding.replies[historical.id] = { ...historical, status: "published", result: { ...telegramTarget, messageId: 91 }, publishedAt: cutoff };
  await inbox.saveState(binding);
  const onHistorical = { ...input, updateId: 103, messageId: 91 };
  assert.equal(await accept(onHistorical), "accepted");
  const old = binding.messages[id(onHistorical)];
  assert.ok(isTelegramRecord(old));
  assert.equal(old.source.reaction?.contentAvailable, false);
  assert.equal(await inbox.readArtifact(old), "");
  assert.match(envelope(old, "", ""), /Reaction target content unavailable/);
  assert.equal((await inbox.peekState())?.messages[received.messageId].contentDigest, digest(replyBody));
});

test("Telegram feedback recovery has a durable attempt and age bound", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const attempt = { status: "attempted" as const, attempts: 1, firstAttemptAt: new Date(now).toISOString(),
    retryAt: new Date(now + 1000).toISOString() };
  assert.equal(telegramFeedbackRetryAt(attempt, now), now + 1000);
  assert.equal(telegramFeedbackRetryAt(attempt, now + 2000), now + 1000);
  assert.equal(telegramFeedbackRetryAt({ status: "attempted" }, now), undefined);
  assert.equal(telegramFeedbackRetryAt({ ...attempt, attempts: 3 }, now), undefined);
  assert.equal(telegramFeedbackRetryAt({ ...attempt, retryAt: undefined }, now), undefined);
  assert.equal(telegramFeedbackRetryAt(attempt, now + 600_000), undefined);
  assert.equal(telegramFeedbackRetryAt({ ...attempt, retryAt: new Date(now + 600_000).toISOString() }, now), undefined);
});
