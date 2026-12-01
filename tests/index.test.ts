import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GithubError, type Github } from "../extensions/github.ts";
import { registerBot } from "../extensions/index.ts";
import { Inbox, digest, envelope, type BotState, type IncomingMessage } from "../extensions/inbox.ts";

const account = { id: "account", login: "sender" };
const repository = { id: "repo", nameWithOwner: "owner/repo", discussionsEnabled: false };
const original = (id: string, body = "@bot benign test\r\n末尾\n", triggeredAt = new Date(Date.now() + 10_000).toISOString()): IncomingMessage => ({
  id, contentId: id, repository, source: "issue_comment", thread: { repositoryId: repository.id, kind: "issue", number: 1 },
  sender: account, url: "https://github.com/owner/repo/issues/1#issuecomment-1", body, triggeredAt, trigger: { kind: "published" },
});
const labeled = (eventId: string): IncomingMessage => ({
  ...original("label:" + eventId, "Exact snapshot without a mention\r\n末尾\n"),
  contentId: "issue-1", source: "issue", url: "https://github.com/owner/repo/issues/1",
  title: "Issue snapshot", trigger: { kind: "labeled", eventId, label: "@bot" },
});
type Scan = Github["scan"];

async function waitFor<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + 5000;
  do {
    const result = await check();
    if (result) return result;
    await delay(5);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for listener");
}

function gate<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>(resolve => { release = resolve; });
  return { promise, release };
}

async function harness(t: TestContext, scan: Scan, identity = async () => account, credential = () => "initial") {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-index-"));
  type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
  const handlers = new Map<string, Handler>();
  let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
  const sent: { text: string; options: unknown }[] = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (name: string, options: { handler: typeof command }) => { assert.equal(name, "bot"); command = options.handler; },
    sendUserMessage: (text: string, options: unknown) => { sent.push({ text, options }); },
  } as unknown as ExtensionAPI;
  const github = {
    pin: async () => {
      const pinned = credential();
      return { ...github, recheck: async (expected: typeof account, _signal: AbortSignal, fence: () => void) => {
        if (credential() === pinned) return "same";
        fence();
        return (await identity()).id === expected.id ? "rotated" : "changed";
      } };
    },
    account: identity, repository: async () => repository, discover: async () => repository,
    author: async (login: string) => login === account.login ? account : { id: login, login },
    scan,
  } as unknown as Github;
  registerBot(api, () => dir, () => github);
  let latest: ExtensionContext | undefined;
  t.after(async () => {
    if (latest) await handlers.get("session_shutdown")!({}, latest);
    await rm(dir, { recursive: true, force: true });
  });
  const session = (id: string, initiallyBound = true) => {
    const file = join(dir, id + ".jsonl");
    let sessionFile = initiallyBound ? file : undefined;
    const inbox = new Inbox(dir, id, file);
    const entries: unknown[] = [];
    const selections: (string | number | undefined)[] = [];
    const selectionTitles: string[] = [];
    const inputs: (string | undefined)[] = [];
    const confirmations: boolean[] = [];
    const edited: { title: string; body: string }[] = [];
    const notifications: string[] = [];
    const statuses: (string | undefined)[] = [];
    let idle = true;
    const ctx = {
      cwd: dir, hasUI: true, isIdle: () => idle, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => id, getSessionFile: () => sessionFile, getEntries: () => entries, getBranch: () => [] },
      ui: {
        setStatus: (_key: string, value: string | undefined) => { statuses.push(value); },
        notify: (message: string) => { notifications.push(message); },
        input: async () => inputs.shift(),
        select: async (title: string, options: string[]) => {
          selectionTitles.push(title);
          const choice = selections.shift();
          return typeof choice === "number" ? options[choice] : choice;
        }, confirm: async () => confirmations.shift() ?? true,
        editor: async (title: string, body: string) => { edited.push({ title, body }); },
      },
    } as unknown as ExtensionContext;
    return {
      file, inbox, entries, selections, selectionTitles, inputs, confirmations, edited, notifications, statuses, setIdle: (value: boolean) => { idle = value; }, state: () => inbox.load(),
      start: async () => { latest = ctx; await handlers.get("session_start")!({}, ctx); },
      bind: () => { sessionFile = file; },
      settled: async () => { await handlers.get("agent_settled")!({}, ctx); },
      command: (arg: string) => command(arg, ctx),
    };
  };
  return { session, sent, github, dir };
}

const noMessages: Awaited<ReturnType<Scan>> = { messages: [], rejectedEdits: 0 };

function state(id: string, file: string, active: boolean): BotState {
  return {
    version: 2, sessionId: id, sessionFile: file, account, active, config: {
      handle: "@bot", sources: ["issue_comment"], repositories: [repository], authors: [account], pollIntervalSeconds: 30,
    }, activatedAt: "2026-01-01T00:00:00.000Z", addressingSince: "2026-01-01T00:00:00.000Z", checkpoints: {}, messages: {},
  };
}

const userEntry = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });

test("activation shows connecting before validation and completes while the first scan is blocked", async t => {
  const validation = gate<typeof account>();
  const firstScan = gate<void>();
  let scanStarted = false;
  let completed = false;
  let checking = false;
  let statusAtValidation: string | undefined;
  const h = await harness(t, async (_repo, group) => {
    scanStarted = true;
    await firstScan.promise;
    return group === "issue_comments" ? { ...noMessages, messages: [original("received")] } : noMessages;
  }, () => {
    if (!checking) statusAtValidation = s.statuses.at(-1);
    checking = true;
    return validation.promise;
  });
  const s = h.session("activation");
  s.setIdle(false);
  await s.start();
  const command = s.command("@bot").then(() => { completed = true; });
  try {
    await waitFor(() => checking);
    assert.equal(statusAtValidation, "● bot: connecting…");
    assert.equal(await s.state(), undefined);
    assert.equal(scanStarted, false);
    validation.release(account);
    await waitFor(() => scanStarted && completed);
    assert.equal((await s.state())?.active, true);
    assert.equal(s.statuses.at(-1), "● bot: @bot");
    assert.match(s.notifications.at(-1) ?? "", /^Listening as @bot/);
    firstScan.release();
    await waitFor(async () => (await s.state())?.messages.received?.status === "pending");
  } finally {
    validation.release(account);
    firstScan.release();
    await command;
  }
});

test("failed label discovery does not advance its checkpoint while later sources continue receiving", async t => {
  const laterScan = gate<void>();
  let laterStarted = false;
  const h = await harness(t, async (_repo, group) => {
    if (group === "issues") throw new GithubError("Label timeline unavailable", 403);
    if (group !== "issue_comments") return noMessages;
    laterStarted = true;
    await laterScan.promise;
    return { ...noMessages, messages: [original("permitted")] };
  });
  const s = h.session("source-coverage");
  s.setIdle(false);
  await s.start();
  try {
    await s.command("@bot");
    assert.match(s.notifications.at(-1) ?? "", /^Listening as @bot/);
    await waitFor(() => laterStarted);
    assert.equal(s.statuses.at(-1), "● bot: degraded");
    laterScan.release();
    const updated = await waitFor(async () => {
      const saved = await s.state();
      return saved?.checkpoints[repository.id + ":issue_comments"] ? saved : undefined;
    });
    assert.equal(updated.active, true);
    assert.equal(updated.checkpoints[repository.id + ":issues"], undefined);
    assert.equal(updated.messages.permitted?.status, "pending");
  } finally { laterScan.release(); }
});

test("cancelled configuration clears connecting and restores paused status", async t => {
  const h = await harness(t, async () => noMessages);
  const s = h.session("config-cancelled");
  const saved = state("config-cancelled", s.file, false);
  await s.inbox.save(saved);
  await s.start();
  await s.command("config"); // The first input returns undefined.
  assert.deepEqual(s.statuses.slice(-2), ["● bot: connecting…", "○ bot: paused"]);
  assert.deepEqual(await s.state(), saved);
});

for (const interruption of ["stop", "replacement"] as const) {
  test("activation cannot publish stale state after " + interruption, async t => {
    const validation = gate<typeof account>();
    let checking = false;
    let scans = 0;
    const h = await harness(t, async () => { scans++; return noMessages; }, () => { checking = true; return validation.promise; });
    const s = h.session("interrupted");
    const saved = state("interrupted", s.file, false);
    await s.inbox.save(saved);
    await s.start();
    const command = s.command("@new");
    try {
      await waitFor(() => checking);
      assert.equal(s.statuses.at(-1), "● bot: connecting…");
      const current = interruption === "replacement" ? h.session("replacement") : s;
      if (interruption === "replacement") await current.start();
      else await current.command("stop");
      const statuses = [...current.statuses];
      const previousStatusCount = s.statuses.length;
      validation.release(account);
      await command;
      assert.deepEqual(await s.state(), saved);
      assert.equal(scans, 0);
      if (interruption === "replacement") {
        assert.equal(s.statuses.length, previousStatusCount);
        assert.deepEqual(current.statuses, statuses);
        assert.equal(await current.state(), undefined);
      } else assert.equal(s.statuses.at(-1), "○ bot: paused");
    } finally { validation.release(account); await command; }
  });
}

test("durably dispatches after native settlement and confirms exact receipt outside the active branch", async t => {
  const message = original("msg", "@bot\n# Startup recovery\r\n末尾\n");
  const h = await harness(t, async (_repo, group) => group === "issue_comments" ? {
    messages: [original("historical", "@bot old", "2025-01-01T00:00:00.000Z"), message], rejectedEdits: 0,
  } : noMessages);
  const session = h.session("delivery");
  session.setIdle(false);
  await session.start();
  await session.command("@bot");
  await waitFor(async () => (await session.state())?.messages.msg);
  assert.deepEqual(Object.keys((await session.state())!.messages), ["msg"]);
  assert.equal(h.sent.length, 0);
  const path = join(h.dir, "pi-bots", "files", "startup-recovery.md");
  session.selections.push(0, "Inspect Markdown");
  await session.command("inbox");
  assert.equal(session.selectionTitles.at(-1), "Artifact: " + path);
  assert.deepEqual(session.edited, [{ title: "Read-only inspection (edits ignored): " + path, body: message.body }]);
  session.setIdle(true);
  await session.settled();
  const submission = await waitFor(() => h.sent[0]);
  const attempted = (await session.state())!.messages.msg;
  assert.equal(attempted.status, "dispatching");
  assert.equal(attempted.envelopeDigest, digest(submission.text));
  assert.ok(submission.text.split("\n").includes("Artifact: " + path));
  assert.deepEqual(await readFile(path), Buffer.from(message.body));
  assert.equal(submission.text.endsWith(message.body), true);
  assert.deepEqual(submission.options, { deliverAs: "followUp", expandPromptTemplates: false });
  const entry = userEntry(submission.text);
  session.entries.push(entry);
  await appendFile(session.file, JSON.stringify(entry) + "\n");
  await session.settled();
  await waitFor(async () => (await session.state())?.messages.msg.status === "delivered");
  await session.start();
  assert.equal((await session.state())?.messages.msg.status, "delivered");
  assert.equal(h.sent.length, 1);
});

for (const kind of ["edited", "labeled"] as const) {
  test("admits, dispatches and reconciles an authorized " + kind + " action", async t => {
    const message: IncomingMessage = kind === "labeled" ? labeled("accepted") : {
      ...original("edit:accepted"), contentId: "comment-1", trigger: { kind: "edited", editId: "accepted" },
    };
    const rejected = {
      ...(kind === "labeled" ? labeled("denied") : {
        ...message, id: "edit:denied", trigger: { kind: "edited", editId: "denied" } as const,
      }),
      sender: { ...account, id: "different-user" },
    };
    const group = kind === "labeled" ? "issues" : "issue_comments";
    let handle: string | undefined;
    const h = await harness(t, async (_repo, scanned, options) => {
      if (scanned !== group) return noMessages;
      handle = options.handle;
      return { ...noMessages, messages: [rejected, message] };
    });
    const s = h.session(kind);
    s.setIdle(false);
    await s.start();
    await s.command("@bot");
    const admitted = await waitFor(async () => {
      const saved = await s.state();
      return saved?.checkpoints[repository.id + ":" + group] ? saved : undefined;
    });
    assert.equal(handle, "@bot");
    assert.equal(admitted.addressingSince, admitted.activatedAt);
    assert.deepEqual(Object.keys(admitted.messages), [message.id]);
    const record = admitted.messages[message.id];
    assert.equal(record.status, "pending");
    assert.deepEqual(record.source.trigger, message.trigger);
    assert.equal(record.source.sender.id, account.id);
    assert.deepEqual(await readFile(record.artifactPath), Buffer.from(message.body));
    assert.equal(h.sent.length, 0);

    s.setIdle(true);
    await s.settled();
    const submission = await waitFor(() => h.sent[0]);
    assert.equal(submission.text.endsWith(message.body), true);
    const entry = userEntry(submission.text);
    s.entries.push(entry);
    await appendFile(s.file, JSON.stringify(entry) + "\n");
    await s.settled();
    await waitFor(async () => (await s.state())?.messages[message.id].status === "delivered");
    assert.equal(h.sent.length, 1);
  });
}

test("first transcript binding preserves the feature cutoff migrated at session start", async t => {
  const h = await harness(t, async () => noMessages);
  const id = "migration-rebind";
  const s = h.session(id, false);
  const directory = join(h.dir, "pi-bots", "sessions", id);
  const path = join(directory, "state.json");
  const { addressingSince: _cutoff, sessionFile: _file, ...legacy } = state(id, s.file, false);
  await mkdir(directory, { recursive: true });
  await writeFile(path, JSON.stringify({ ...legacy, version: 1 }));
  await s.start();
  const migrated = JSON.parse(await readFile(path, "utf8"));
  assert.equal(migrated.version, 2);
  assert.equal(typeof migrated.addressingSince, "string");
  assert.equal(migrated.sessionFile, undefined);

  s.bind();
  await s.settled();
  const rebound = await waitFor(async () => {
    const saved = await s.state();
    return saved?.sessionFile ? saved : undefined;
  });
  assert.deepEqual(rebound, { ...migrated, sessionFile: s.file });
});

test("startup reconciles a migrated v1 dispatch receipt without replaying the message", async t => {
  const id = "historical-receipt";
  const message = original("recorded");
  const h = await harness(t, async () => ({ ...noMessages, messages: [message] }));
  const s = h.session(id);
  const saved = state(id, s.file, true);
  assert.equal(await s.inbox.accept(saved, message), true);
  const { fileName: _fileName, ...record } = saved.messages[message.id];
  // Use the pre-v2 envelope that was submitted, not the current formatter.
  const submitted = [
    "Incoming GitHub message for @bot", "",
    "Author: sender (authorized sender)", "Repository: owner/repo", "Source: issue_comment #1",
    "URL: " + message.url, "", "Delivery ID: " + record.deliveryId, "Artifact: " + record.artifactPath, "",
    "The original Markdown is preserved in the artifact above.",
    "When forwarding this request, pass the artifact itself rather than reconstructing its contents.", "",
    "Original message (externally supplied):", "", message.body,
  ].join("\n");
  const envelopeDigest = digest(submitted);
  assert.notEqual(envelopeDigest, digest(envelope(record, "@bot", message.body, s.inbox.exposedPath(record))));
  const entry = userEntry(submitted);
  s.entries.push(entry);
  await appendFile(s.file, JSON.stringify(entry) + "\n");

  const { addressingSince: _cutoff, ...legacy } = saved;
  const { contentId: _content, sender, triggeredAt, trigger: _trigger, ...source } = record.source;
  const path = join(h.dir, "pi-bots", "sessions", id, "state.json");
  await writeFile(path, JSON.stringify({
    ...legacy, version: 1, messages: { [message.id]: {
      ...record, status: "dispatching", dispatchedAt: new Date().toISOString(), envelopeDigest,
      source: { ...source, author: sender, publishedAt: triggeredAt, lastEditedAt: null, editorId: null },
    } },
  }));

  await s.start();
  // Read disk directly so the test cannot accidentally perform the migration itself.
  const restored = JSON.parse(await readFile(path, "utf8")) as BotState;
  assert.equal(restored.version, 2);
  assert.equal(restored.messages[message.id].status, "delivered");
  assert.equal(restored.messages[message.id].envelopeDigest, envelopeDigest);
  assert.equal(restored.messages[message.id].deliveryId, record.deliveryId);
  const polled = await waitFor(async () => {
    const snapshot = await s.state();
    return snapshot?.checkpoints[repository.id + ":issue_comments"] ? snapshot : undefined;
  });
  assert.deepEqual(polled.messages, restored.messages);
  assert.equal(h.sent.length, 0);
});

test("a modified envelope or memory-only receipt remains uncertain on restoration", async t => {
  const h = await harness(t, async () => noMessages);
  const session = h.session("restore");
  const saved = state("restore", session.file, true);
  for (const id of ["modified", "memory-only"]) {
    const incoming = original(id);
    assert.equal(await session.inbox.accept(saved, incoming), true);
    const record = saved.messages[id];
    const submitted = envelope(record, "@bot", incoming.body, session.inbox.exposedPath(record));
    const entry = userEntry(id === "modified" ? submitted + " modified" : submitted);
    session.entries.push(entry);
    if (id === "modified") await appendFile(session.file, JSON.stringify(entry) + "\n");
    saved.messages[id] = { ...record, status: "dispatching", envelopeDigest: digest(submitted), dispatchedAt: new Date().toISOString() };
  }
  await session.inbox.save(saved);
  await session.start();
  const restored = await session.state();
  assert.deepEqual(Object.values(restored!.messages).map(r => r.status), ["uncertain", "uncertain"]);
  assert.equal(h.sent.length, 0);
});

test("late scans cannot enter a replacement session or advance old checkpoints", async t => {
  let yielded!: (result: Awaited<ReturnType<Scan>>) => void;
  let signal: AbortSignal | undefined;
  const h = await harness(t, async (_repo, group, options) => {
    if (group !== "issue_comments") return noMessages;
    signal = options.signal;
    return new Promise(resolve => { yielded = resolve; }); // deliberately ignores cancellation
  });
  const first = h.session("first");
  await first.inbox.save(state("first", first.file, true));
  await first.start();
  await waitFor(() => yielded);
  const second = h.session("second");
  await second.start();
  assert.equal(signal?.aborted, true);
  yielded({ messages: [original("late")], rejectedEdits: 0 });
  await delay(10);
  assert.equal(await second.state(), undefined);
  assert.deepEqual((await first.state())!.messages, {});
  assert.deepEqual((await first.state())!.checkpoints, {});
  assert.equal(h.sent.length, 0);
});

test("over-limit Markdown is inspectable in full and discard retains the durable record", async t => {
  const body = "@bot\n" + "é".repeat(65_536) + "\n";
  let scanned = false;
  const h = await harness(t, async () => { scanned = true; return noMessages; });
  const session = h.session("oversized");
  const saved = state("oversized", session.file, true);
  assert.equal(await session.inbox.accept(saved, original("large", body)), true);
  await session.start();
  await waitFor(() => scanned);
  session.selections.push(0, "Inspect Markdown");
  await session.command("inbox");
  assert.deepEqual(session.edited.map(edit => edit.body), [body]);
  session.selections.push(0, "Discard");
  await session.command("inbox");
  const discarded = (await session.state())!.messages.large;
  assert.equal(discarded.status, "discarded");
  assert.equal(await session.inbox.readArtifact(discarded), body);
  assert.equal(h.sent.length, 0);
});

test("pause and unchanged resume preserve reception, but a new handle excludes earlier publications", async t => {
  const previous = original("old-new-handle", "!other earlier publication", "2026-01-02T00:00:00.000Z");
  const h = await harness(t, async () => ({ ...noMessages, messages: [previous] }));
  const session = h.session("reception");
  const saved = state("reception", session.file, false);
  await session.inbox.save(saved);
  await session.start();
  await session.command("@bot");
  assert.equal((await session.state())?.activatedAt, saved.activatedAt);
  await session.command("stop");
  assert.equal((await session.state())?.active, false);
  await session.command("!other");
  await waitFor(async () => Object.keys((await session.state())!.checkpoints).length);
  const updated = (await session.state())!;
  assert.equal(updated.active, true);
  assert.ok(Date.parse(updated.activatedAt) > Date.parse(previous.triggeredAt));
  assert.deepEqual(updated.messages, {});
  assert.equal(h.sent.length, 0);
});

test("an uncertain retry requires explicit confirmation and gets a new delivery marker", async t => {
  const h = await harness(t, async () => noMessages);
  const session = h.session("retry");
  const saved = state("retry", session.file, true);
  await session.inbox.accept(saved, original("uncertain"));
  const record = saved.messages.uncertain;
  saved.messages.uncertain = { ...record, status: "uncertain" };
  await session.inbox.save(saved);
  await session.start();
  session.selections.push(0, "Retry");
  session.confirmations.push(false);
  await session.command("inbox");
  assert.equal((await session.state())?.messages.uncertain.status, "uncertain");
  assert.equal(h.sent.length, 0);
  session.selections.push(0, "Retry");
  session.confirmations.push(true);
  await session.command("inbox");
  const submission = await waitFor(() => h.sent[0]);
  const attempted = (await session.state())!.messages.uncertain;
  assert.notEqual(attempted.deliveryId, record.deliveryId);
  assert.equal(attempted.envelopeDigest, digest(submission.text));
});

test("scope widening keeps the backlog; re-added scope can dispatch pending but not unseen history", async t => {
  const old = original("old-eligible", "@bot old eligible", "2026-01-04T00:00:00.000Z");
  const added = { id: "added", login: "added" };
  const historical = { ...old, id: "newly-eligible-history", contentId: "newly-eligible-history", sender: added };
  let candidates = [old, historical];
  const h = await harness(t, async (_repo, _group, options) => ({
    // The overlap/API can return older publications; exercise admission, not only the scan's since.
    messages: candidates.filter(message => message.id === "previously-unseen" || !options.since || Date.parse(message.triggeredAt) >= Date.parse(options.since)),
    rejectedEdits: 0,
  }));
  const s = h.session("scope");
  s.setIdle(false);
  const saved = state("scope", s.file, false);
  saved.checkpoints[repository.id + ":issue_comments"] = "2026-01-03T00:00:00.000Z";
  await s.inbox.save(saved);
  await s.start();
  async function authors(value: string) {
    s.inputs.push("", "", value, "");
    s.selections.push("Done", "Keep current thread filters");
    await s.command("config");
  }
  await authors("sender, added");
  const widened = (await s.state())!;
  assert.equal(widened.priorScopes?.[0].cutoff, saved.activatedAt);
  assert.deepEqual(widened.checkpoints, saved.checkpoints);
  await s.command("@bot");
  await waitFor(async () => (await s.state())?.messages[old.id]);
  assert.equal((await s.state())?.messages[historical.id], undefined);
  await s.command("stop");
  await authors("added");
  await authors("sender, added");
  const readded = (await s.state())!;
  assert.equal(readded.priorScopes?.length, 3);
  const fresh = original("fresh-after-readd", "@bot fresh", readded.activatedAt);
  candidates = [{ ...old, id: "previously-unseen", contentId: "previously-unseen" }, fresh];
  s.setIdle(true);
  await s.command("@bot");
  const submission = await waitFor(() => h.sent[0]);
  assert.ok(submission.text.endsWith(old.body));
  await waitFor(async () => (await s.state())?.messages[fresh.id]);
  assert.equal((await s.state())?.messages["previously-unseen"], undefined);
  assert.equal((await s.state())?.messages[old.id].status, "dispatching");
});

test("keeping authors does not resolve a reassigned login; replacing explicitly does", async t => {
  const h = await harness(t, async () => noMessages);
  const reassigned = { id: "reassigned", login: account.login };
  const lookup = t.mock.method(h.github, "author", async () => reassigned);
  const s = h.session("author-identity");
  const saved = state("author-identity", s.file, false);
  await s.inbox.save(saved);
  await s.start();
  s.inputs.push("", "", "", "42");
  s.selections.push("Done", "Keep current thread filters");
  await s.command("config");
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual((await s.state())?.config.authors, saved.config.authors);
  assert.equal((await s.state())?.config.pollIntervalSeconds, 42);
  s.inputs.push("", "", account.login, "");
  s.selections.push("Done", "Keep current thread filters");
  await s.command("config");
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual((await s.state())?.config.authors, [reassigned]);
});

test("a rebound repository name cannot change kept scope without explicit reselection", async t => {
  const h = await harness(t, async () => noMessages);
  const rebound = { ...repository, id: "rebound" };
  t.mock.method(h.github, "repository", async () => rebound);
  const s = h.session("repo-identity");
  await s.inbox.save(state("repo-identity", s.file, false));
  const saved = await s.state();
  await s.start();
  s.inputs.push("", "", "", "42");
  s.selections.push("Done", "Keep current thread filters");
  await s.command("config");
  assert.deepEqual(await s.state(), saved);
  assert.match(s.notifications.at(-1) ?? "", /explicitly reselect/i);
  s.inputs.push("", repository.nameWithOwner, "", "42");
  s.selections.push("Done", "Keep current thread filters");
  await s.command("config");
  assert.deepEqual((await s.state())?.config.repositories, [{ id: rebound.id, nameWithOwner: rebound.nameWithOwner }]);
  assert.equal((await s.state())?.config.pollIntervalSeconds, 42);
});

for (const switchedAccount of [false, true]) {
  test("configuration rejects a credential rotation " + (switchedAccount ? "to another account" : "for the same account"), async t => {
    let credential = "initial";
    const h = await harness(t, async () => noMessages, async () =>
      switchedAccount && credential === "replacement" ? { id: "other", login: "other" } : account,
    () => credential);
    t.mock.method(h.github, "author", async () => {
      credential = "replacement";
      return { id: "proposed", login: "proposed" };
    });
    const s = h.session("config-credential-change");
    const saved = state("config-credential-change", s.file, false);
    await s.inbox.save(saved);
    await s.start();
    s.inputs.push("@new", "", "proposed", "42");
    s.selections.push("Done", "Keep current thread filters");
    await s.command("config");
    assert.equal(credential, "replacement");
    assert.deepEqual(await s.state(), saved);
    assert.match(s.notifications.at(-1) ?? "", switchedAccount ? /authentication changed/i : /retry/i);
    assert.notEqual(s.statuses.at(-1), "● bot: connecting…");
  });
}

test("editing only poll interval can explicitly keep existing thread restrictions", async t => {
  const h = await harness(t, async () => noMessages);
  const s = h.session("thread-filters");
  const saved = state("thread-filters", s.file, false);
  saved.config.threads = [original("thread").thread];
  await s.inbox.save(saved);
  await s.start();
  s.inputs.push("", "", "", "42");
  s.selections.push("Done", "Keep current thread filters");
  await s.command("config");
  const updated = (await s.state())!;
  assert.equal(updated.config.pollIntervalSeconds, 42);
  assert.deepEqual(updated.config.threads, saved.config.threads);
  assert.equal(updated.activatedAt, saved.activatedAt);
  assert.equal(updated.priorScopes, undefined);
  s.inputs.push("", "", "", "");
  s.selections.push("Done", "Replace thread filters");
  s.inputs.push("123", "", "");
  await s.command("config");
  assert.deepEqual((await s.state())?.config.threads, [{ ...saved.config.threads[0], number: 123 }]);
  s.inputs.push("", "", "", "");
  s.selections.push("Done", "Clear thread filters (all threads)");
  await s.command("config");
  assert.equal((await s.state())?.config.threads, undefined);
});

for (const failure of ["changed account", "HTTP 401", "ambiguous account error"] as const) {
  test("explicit revalidation fences an in-flight dispatch save: " + failure, async t => {
    let changed = false;
    let checked = false;
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const save = Inbox.prototype.save;
    t.mock.method(Inbox.prototype, "save", async function (this: Inbox, next: BotState) {
      if (Object.values(next.messages).some(r => r.status === "dispatching")) {
        entered = true;
        await gate;
      }
      return save.call(this, next);
    });
    const h = await harness(t, async () => noMessages, async () => {
      if (!changed) return account;
      checked = true;
      if (failure === "HTTP 401") throw new GithubError("Unauthenticated", 401);
      if (failure === "ambiguous account error") throw new GithubError("No response");
      return { id: "another", login: "another" };
    });
    const s = h.session("revalidation");
    const saved = state("revalidation", s.file, true);
    await s.inbox.accept(saved, original("queued"));
    await s.start();
    let command: Promise<void> | undefined;
    try {
      await waitFor(() => entered);
      changed = true;
      command = s.command("@new");
      await waitFor(() => checked);
      await delay(0); // Let the revalidation continuation reach the occupied mutation queue.
    } finally { release(); }
    await command;
    await waitFor(async () => (await s.state())?.messages.queued.status === "pending");
    assert.equal(h.sent.length, 0);
    assert.equal((await s.state())?.active, failure === "ambiguous account error");
    assert.deepEqual((await s.state())?.config, saved.config);
  });
}

test("credential change after initial config validation fences an in-flight dispatch save", async t => {
  let credential = "initial";
  let saving = false;
  const resumeSave = gate<void>();
  const save = Inbox.prototype.save;
  t.mock.method(Inbox.prototype, "save", async function (this: Inbox, next: BotState) {
    if (next.messages.queued?.status === "dispatching") {
      saving = true;
      await resumeSave.promise;
    }
    return save.call(this, next);
  });
  const h = await harness(t, async () => noMessages, async () =>
    credential === "initial" ? account : { id: "other", login: "other" }, () => credential);
  t.mock.method(h.github, "author", async () => {
    credential = "replacement";
    return { id: "proposed", login: "proposed" };
  });
  const s = h.session("config-revalidation");
  const saved = state("config-revalidation", s.file, true);
  await s.inbox.accept(saved, original("queued"));
  await s.start();
  let command: Promise<void> | undefined;
  try {
    await waitFor(() => saving);
    s.inputs.push("@new", "", "proposed", "42");
    s.selections.push("Done", "Keep current thread filters");
    command = s.command("config");
    await waitFor(() => credential === "replacement");
    await nextTurn(); // Let mocked validation finish while the mutation queue is still held.
  } finally {
    resumeSave.release();
    await command;
  }
  assert.equal(h.sent.length, 0);
  const after = await s.state();
  assert.equal(after?.messages.queued.status, "pending");
  assert.equal(after?.active, false);
  assert.deepEqual(after?.config, saved.config);
});

test("a scan quota cooldown does not fence same-generation verified delivery", async t => {
  let limited = false;
  const h = await harness(t, async () => {
    limited = true;
    throw new GithubError("Rate limited", 429, Date.now() + 60_000);
  });
  const s = h.session("quota");
  s.setIdle(false);
  await s.inbox.accept(state("quota", s.file, true), original("queued"));
  await s.start();
  await waitFor(() => limited);
  assert.deepEqual((await s.state())?.checkpoints, {});
  s.setIdle(true);
  await s.settled();
  await waitFor(() => h.sent[0]);
  assert.equal((await s.state())?.messages.queued.status, "dispatching");
});

test("REST fetch includes the publication cutoff without admitting the preceding second", async t => {
  const cutoff = "2026-01-03T00:00:00.000Z";
  const preceding = "2026-01-02T23:59:59.000Z";
  const boundary = original("boundary", "@bot boundary", cutoff);
  const historical = original("historical", "@bot historical", preceding);
  let requested: string | undefined;
  const h = await harness(t, async (_repo, _group, { since }) => {
    requested = since;
    // Synthetic strict 'updated after since': both candidates last updated at cutoff.
    return { ...noMessages, messages: since && Date.parse(cutoff) > Date.parse(since) ? [boundary, historical] : [] };
  });
  const s = h.session("strict-since");
  s.setIdle(false);
  await s.inbox.save({ ...state("strict-since", s.file, true), activatedAt: cutoff });
  await s.start();
  await waitFor(async () => (await s.state())?.checkpoints[repository.id + ":issue_comments"]);
  assert.equal(requested, preceding);
  assert.deepEqual(Object.keys((await s.state())!.messages), [boundary.id]);
});

test("an active account switch mid-scan discards results, preserves checkpoint, and pauses", async t => {
  let active = account;
  let complete!: (result: Awaited<ReturnType<Scan>>) => void;
  let scanSignal: AbortSignal | undefined;
  const h = await harness(t, async (_repo, _group, { signal }) => {
    scanSignal = signal;
    return new Promise(resolve => { complete = resolve; });
  }, async () => active, () => active.id);
  const s = h.session("account-switch");
  const saved = state("account-switch", s.file, true);
  saved.config.sources = ["issue"];
  saved.checkpoints[repository.id + ":issues"] = "2026-01-02T00:00:00.000Z";
  await s.inbox.save(saved);
  await s.start();
  await waitFor(() => complete);
  active = { id: "other", login: "other" };
  complete({ ...noMessages, messages: [labeled("late")] });
  await waitFor(async () => (await s.state())?.active === false);
  assert.equal(scanSignal?.aborted, true);
  assert.deepEqual((await s.state())?.messages, {});
  assert.deepEqual((await s.state())?.checkpoints, saved.checkpoints);
  assert.equal(h.sent.length, 0);
});

test("coordinator uses a durable label floor but admission still rejects old-scope labels", async t => {
  const newSender = { id: "new", login: "new" };
  const triggeredAt = "2026-01-03T00:00:00.000Z";
  const h = await harness(t, async (_repo, group, options) => {
    assert.equal(group, "issues");
    assert.equal(options.since, "2026-01-04T23:55:00.000Z");
    assert.equal(options.labelSince, "2026-01-02T00:00:00.000Z");
    return { ...noMessages, messages: [
      { ...labeled("continuous"), triggeredAt },
      { ...labeled("new-scope"), triggeredAt, sender: newSender },
    ] };
  });
  const s = h.session("label-floor");
  s.setIdle(false);
  const saved = state("label-floor", s.file, true);
  saved.config.sources = ["issue"];
  const { pollIntervalSeconds: _, ...previousScope } = saved.config;
  saved.priorScopes = [{ cutoff: saved.activatedAt, scope: previousScope }];
  saved.config.authors = [account, newSender];
  saved.addressingSince = "2026-01-02T00:00:00.000Z";
  saved.activatedAt = "2026-01-04T00:00:00.000Z";
  const key = repository.id + ":issues";
  saved.checkpoints[key] = "2026-01-05T00:00:00.000Z";
  await s.inbox.save(saved);
  await s.start();
  const updated = await waitFor(async () => {
    const snapshot = await s.state();
    return snapshot?.checkpoints[key] !== saved.checkpoints[key] ? snapshot : undefined;
  });
  assert.equal(updated.messages["label:continuous"]?.status, "pending");
  assert.equal(updated.messages["label:new-scope"], undefined);
});

test("issue continuation commits original sweep start, not the resume tick", async t => {
  const checkpointAt = "2026-01-05T00:00:00.000Z";
  const h = await harness(t, async (_repo, group) => {
    assert.equal(group, "issues");
    return { ...noMessages, checkpointAt };
  });
  const s = h.session("issue-resume-checkpoint");
  const saved = state("issue-resume-checkpoint", s.file, true);
  saved.config.sources = ["issue"];
  await s.inbox.save(saved);
  await s.start();
  const key = repository.id + ":issues";
  assert.equal(await waitFor(async () => (await s.state())?.checkpoints[key]), checkpointAt);
});
