// Native-runtime session-switch coverage against the PRODUCTION extension
// (registerBot from extensions/index.ts) loaded through the stock Pi
// resource loader: every AgentSessionRuntime replacement re-runs the
// factory with fresh instances/closures and a fresh event bus, while the
// process-local ticket bridge (extensions/core/session-switch.ts) carries
// correlation across the switch. An earlier exploratory proof of the
// loader/realm premise with a parallel proof bridge was deleted once the
// production bridge and handlers were covered here directly; the
// loader/realm facts it established (same realm, fresh bus, fresh
// instances, file-based correlation only) are exercised behaviorally by
// the cases below rather than by duplicate instrumentation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { InMemoryCredentialStore, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, ModelRuntime, SessionManager, SettingsManager, type AgentSessionRuntime, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { registerBot } from "../extensions/index.ts";
import { clearSwitchTickets, consumeSwitchTicket, publishSwitchTicket, type SwitchTicket } from "../extensions/core/session-switch.ts";
import { Inbox } from "../extensions/core/inbox.ts";
import { TelegramAccounts } from "../extensions/telegram/accounts.ts";

function makeFaux() {
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 40 }, () => async () => fauxAssistantMessage("ok")));
  return faux;
}

async function productionRuntime(dir: string, agentDir: string, sessionManager: SessionManager,
  factory: (pi: ExtensionAPI) => void, uiContext?: ExtensionUIContext, faux = makeFaux(), mode: "rpc" | "tui" = "rpc") {
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const runtime: AgentSessionRuntime = await createAgentSessionRuntime(async options => {
    const services = await createAgentSessionServices({
      cwd: options.cwd, agentDir: options.agentDir, modelRuntime,
      settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"], extensionFactories: [factory] },
    });
    assert.deepEqual(services.diagnostics, []);
    return { ...(await createAgentSessionFromServices({ services, sessionManager: options.sessionManager, sessionStartEvent: options.sessionStartEvent, model: faux.getModel() })), services, diagnostics: services.diagnostics };
  }, { cwd: dir, agentDir, sessionManager });
  const errors: string[] = [];
  const bind = async (session: AgentSessionRuntime["session"]) => { await session.bindExtensions({ mode, uiContext, onError: (e: { error?: unknown }) => errors.push(String(e?.error ?? e)) }); };
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  assert.deepEqual(errors, []);
  return runtime;
}

async function prompt(runtime: AgentSessionRuntime, text = "hi") {
  await runtime.session.prompt(text);
  await runtime.session.waitForIdle();
}

async function waitFor<T>(check: () => Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 10_000;
  do {
    const result = await check().catch(() => undefined);
    if (result) return result;
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for condition");
}

const fakeGithub = {
  pin: async () => fakeGithub,
  account: async () => ({ id: "account", login: "sender" }),
  recheck: async () => "same" as const,
  discover: async () => ({ id: "repo", nameWithOwner: "owner/repo" }),
  scan: async () => ({ messages: [], rejectedEdits: 0 }),
};
const productionFactory = (agentDir: string, telegramFetch?: typeof fetch) =>
  (pi: ExtensionAPI) => registerBot(pi, () => agentDir, () => fakeGithub as never, undefined, telegramFetch);

async function seedGitHub(agentDir: string, id: string, file: string) {
  await new Inbox(agentDir, id, file).saveState({ version: 6, sessionId: id, sessionFile: file,
    messages: {}, replies: {}, reactionTargets: {},
    github: { account: { id: "account", login: "sender" }, active: false,
      config: { handle: "@bot", sources: ["issue_comment"], repositories: [{ id: "repo", nameWithOwner: "owner/repo" }],
        authors: [{ id: "account", login: "sender" }], pollIntervalSeconds: 30, writesEnabled: true },
      activatedAt: "2026-01-01T00:00:00.000Z", checkpoints: { "repo:issues": "2026-01-02T00:00:00.000Z" } } });
}

async function setup(t: TestContext, prefix: string) {
  clearSwitchTickets();
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const agentDir = join(dir, "agent");
  await mkdir(agentDir);
  return { dir, agentDir, cleanup: async () => { clearSwitchTickets(); await rm(dir, { recursive: true, force: true }); } };
}

test("production bridge: single match consumed once, replay and mismatches miss, ambiguous matches all discarded", t => {
  clearSwitchTickets();
  t.after(() => clearSwitchTickets());
  const profile = join(tmpdir(), "pi-bots-bridge-profile");
  const dest = { reason: "new", previousSessionFile: "/src.jsonl", id: "dest-1", file: "/dst.jsonl" };
  const ticket = (sourceId: string): SwitchTicket => ({
    profile, reason: "new", sourceId, sourceFile: "/src.jsonl", sourceCwd: "/work",
    targetFile: "/dst.jsonl", fingerprints: { github: "fp-" + sourceId },
  });
  assert.equal(consumeSwitchTicket(profile, dest), undefined);
  publishSwitchTicket(ticket("src-1"));
  assert.equal(consumeSwitchTicket("/tmp/other-profile", dest), undefined);
  assert.equal(consumeSwitchTicket(profile, { ...dest, reason: "fork" }), undefined);
  assert.equal(consumeSwitchTicket(profile, { ...dest, file: "/elsewhere.jsonl" }), undefined);
  assert.equal(consumeSwitchTicket(profile, { ...dest, reason: "startup" }), undefined);
  assert.equal(consumeSwitchTicket(profile, dest)?.sourceId, "src-1");
  assert.equal(consumeSwitchTicket(profile, dest), undefined);
  publishSwitchTicket(ticket("dest-1"));
  assert.equal(consumeSwitchTicket(profile, dest), undefined);
  publishSwitchTicket(ticket("src-a"));
  publishSwitchTicket(ticket("src-b"));
  assert.equal(consumeSwitchTicket(profile, dest), undefined);
  assert.equal(consumeSwitchTicket(profile, dest), undefined);
  publishSwitchTicket(ticket("src-c"));
  assert.equal(consumeSwitchTicket(profile, dest)?.sourceId, "src-c");
});

test("production handlers: cold start, /new twice before first message, chained moves across fresh instances", { timeout: 60_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-switch-prod-new2-");
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  const sourceId = manager.getSessionId();
  const sourceFile = manager.getSessionFile()!;
  await seedGitHub(agentDir, sourceId, sourceFile);
  const runtime = await productionRuntime(dir, agentDir, manager, productionFactory(agentDir));
  t.after(async () => { await runtime.dispose().catch(() => {}); await cleanup(); });
  assert.equal(runtime.session.sessionManager.getSessionId(), sourceId);
  assert.equal(existsSync(sourceFile), false, "no transcript before first message");
  const source = (await new Inbox(agentDir, sourceId, sourceFile).peekState())?.github;
  assert.ok(source?.botId && source.assignmentId, "legacy binding adopted before the native switch");
  const first = await runtime.newSession();
  assert.equal(first.cancelled, false);
  const midId = runtime.session.sessionManager.getSessionId();
  const midFile = runtime.session.sessionManager.getSessionFile()!;
  const mid = await waitFor(async () => {
    const state = await new Inbox(agentDir, midId, midFile).peekState();
    return state?.github ? state : undefined;
  });
  assert.deepEqual(mid.github!.checkpoints, {}, "fresh cutoff on first move");
  assert.equal(mid.github!.botId, source.botId);
  assert.notEqual(mid.github!.assignmentId, source.assignmentId);
  assert.equal(existsSync(midFile), false);
  const second = await runtime.newSession();
  assert.equal(second.cancelled, false);
  const finalId = runtime.session.sessionManager.getSessionId();
  const finalFile = runtime.session.sessionManager.getSessionFile()!;
  const final = await waitFor(async () => {
    const state = await new Inbox(agentDir, finalId, finalFile).peekState();
    return state?.github ? state : undefined;
  });
  assert.ok(final.github!.moveId && final.github!.moveId !== mid.github!.moveId, "fresh assignment evidence per move");
  assert.equal(final.github!.botId, source.botId);
  assert.notEqual(final.github!.assignmentId, mid.github!.assignmentId);
  assert.equal((await new Inbox(agentDir, sourceId, sourceFile).peekState())?.github, undefined);
  assert.equal((await new Inbox(agentDir, midId, midFile).peekState())?.github, undefined, "intermediate session detached");
});

test("production handlers: cancelled switch publishes and moves nothing; later switch works once", { timeout: 60_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-switch-prod-cancel-");
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  const sourceId = manager.getSessionId();
  const sourceFile = manager.getSessionFile()!;
  await seedGitHub(agentDir, sourceId, sourceFile);
  let cancelNext = true;
  const factory = (pi: ExtensionAPI) => {
    pi.on("session_before_switch", () => {
      if (cancelNext) { cancelNext = false; return { cancel: true }; }
      return undefined;
    });
    productionFactory(agentDir)(pi);
  };
  const runtime = await productionRuntime(dir, agentDir, manager, factory);
  t.after(async () => { await runtime.dispose().catch(() => {}); await cleanup(); });
  await prompt(runtime);
  const cancelled = await runtime.newSession();
  assert.equal(cancelled.cancelled, true);
  assert.equal(runtime.session.sessionManager.getSessionId(), sourceId);
  assert.ok((await new Inbox(agentDir, sourceId, sourceFile).peekState())?.github, "binding stayed after cancellation");
  const switched = await runtime.newSession();
  assert.equal(switched.cancelled, false);
  const destId = runtime.session.sessionManager.getSessionId();
  const destFile = runtime.session.sessionManager.getSessionFile()!;
  await waitFor(async () => (await new Inbox(agentDir, destId, destFile).peekState())?.github ? true : undefined);
  assert.equal((await new Inbox(agentDir, sourceId, sourceFile).peekState())?.github, undefined);
});

test("production handlers: persisted fork moves the binding to the forked session", { timeout: 60_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-switch-prod-fork-");
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  const sourceId = manager.getSessionId();
  const sourceFile = manager.getSessionFile()!;
  await seedGitHub(agentDir, sourceId, sourceFile);
  const runtime = await productionRuntime(dir, agentDir, manager, productionFactory(agentDir));
  t.after(async () => { await runtime.dispose().catch(() => {}); await cleanup(); });
  await prompt(runtime, "fork me");
  const entry = runtime.session.sessionManager.getEntries().find(e => e.type === "message" && (e as { message?: { role?: string } }).message?.role === "user");
  assert.ok(entry);
  const forked = await runtime.fork(entry!.id, { position: "at" });
  assert.equal(forked.cancelled, false);
  const destId = runtime.session.sessionManager.getSessionId();
  const destFile = runtime.session.sessionManager.getSessionFile()!;
  assert.notEqual(destId, sourceId);
  await waitFor(async () => (await new Inbox(agentDir, destId, destFile).peekState())?.github ? true : undefined);
  assert.equal((await new Inbox(agentDir, sourceId, sourceFile).peekState())?.github, undefined);
});

function transportEvent() {
  let signal!: () => void;
  const observed = new Promise<void>(resolve => { signal = resolve; });
  return { signal, observed };
}

const telegramToken = "710:synthetic_telegram_token";
const telegramBot = { id: 710, is_bot: true, first_name: "Fixture", username: "Review_bot", can_join_groups: true, can_read_all_group_messages: true };
const telegramHuman = { id: 42, is_bot: false, first_name: "Human" };
const telegramOk = (result: unknown) => Response.json({ ok: true, result });

test("two independent TUI launches share one poller and accept only first eligible whole-second prompts", { timeout: 45_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-concurrent-topics-");
  const sessions = [0, 1].map(() => SessionManager.create(dir, join(dir, "sessions")));
  const models = sessions.map(() => makeFaux());
  const release = transportEvent();
  const names: string[] = [];
  const sent: { message_thread_id: number; reply_parameters: { message_id: number } }[] = [];
  const updates: unknown[] = [];
  const notices: string[] = [];
  let polling = false;
  const transport: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1)!;
    if (method === "getMe") return telegramOk({ ...telegramBot, has_topics_enabled: true });
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    if (method === "getUserProfilePhotos") return telegramOk({ total_count: 1, photos: [[{}]] });
    if (method === "createForumTopic") {
      const body = JSON.parse(String(init?.body));
      names.push(body.name);
      return telegramOk({ ...body, message_thread_id: 100 + names.length });
    }
    if (method === "getUpdates") {
      if (!polling) {
        polling = true;
        await release.observed;
        return telegramOk(updates);
      }
      const signal = init!.signal!;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw signal.reason;
    }
    if (method === "setMessageReaction") return telegramOk(true);
    assert.equal(method, "sendRichMessage");
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    const original = { message_id: body.reply_parameters.message_id, chat: { id: 42, type: "private" }, from: telegramHuman,
      message_thread_id: body.message_thread_id, is_topic_message: true, date: Math.floor(Date.now() / 1000), text: "Prompt" };
    return telegramOk({ ...original, message_id: 500 + body.message_thread_id, from: telegramBot, reply_to_message: original,
      rich_message: { blocks: [] } });
  };
  const accounts = new TelegramAccounts(agentDir, transport);
  await accounts.importToken(telegramToken, { mode: "shared" });
  const { topics } = accounts;
  await topics.pair(topics.snapshot("710"), "42", () => true);
  await topics.configure(topics.snapshot("710"), undefined, "startup", true, () => true);
  const runtimes: AgentSessionRuntime[] = [];
  t.after(async () => { release.signal(); await Promise.all(runtimes.map(r => r.dispose())); await cleanup(); });
  await Promise.all(sessions.map(async (manager, index) => {
    const ui = { notify: (text: string) => notices.push(text), setStatus() {}, theme: { fg: (_: string, value: string) => value } };
    runtimes.push(await productionRuntime(dir, agentDir, manager, productionFactory(agentDir, transport),
      ui as unknown as ExtensionUIContext, models[index], "tui"));
  }));
  const links = await waitFor(async () => {
    const { links } = topics.snapshot("710");
    return links.length === 2 && links.every(l => l.assignment?.provisional) ? links : undefined;
  });
  assert.equal(new Set(names).size, 2, notices.join("; "));
  assert.equal(new Set(links.map(l => l.sessionId)).size, 2);
  await waitFor(async () => links.every(l => Math.floor(Date.now() / 1000) * 1000 >= Date.parse(l.assignment!.since)));
  for (const [index, manager] of sessions.entries()) {
    const link = links.find(l => l.sessionId === manager.getSessionId())!;
    const topic = link.topicId;
    assert.equal(existsSync(manager.getSessionFile()!), false);
    models[index].setResponses([
      fauxAssistantMessage(fauxToolCall("bot_send", { destination: "telegram:710:42:" + topic + ":" + topic, body: "Answer" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
    ]);
    const message = { chat: { id: 42, type: "private" }, from: telegramHuman, message_id: topic, message_thread_id: topic,
      is_topic_message: true, date: Math.floor(Date.now() / 1000), text: "Prompt " + topic };
    updates.push({ update_id: updates.length + 1, message: { ...message, message_id: topic - 10,
      date: Math.ceil(Date.parse(link.assignment!.since) / 1000) - 1, text: "Before cutoff" } });
    updates.push({ update_id: updates.length + 1, message });
  }
  release.signal();
  await waitFor(async () => sent.length === 2);
  await Promise.all(runtimes.map(r => r.session.waitForIdle()));
  for (const link of links) {
    const transcript = await readFile(link.sessionFile, "utf8");
    assert.match(transcript, new RegExp("Prompt " + link.topicId));
    assert.doesNotMatch(transcript, /Before cutoff/);
    assert.ok(!transcript.includes("Prompt " + (203 - link.topicId)));
    const assignment = topics.snapshot("710").links.find(l => l.topicId === link.topicId)!.assignment!;
    assert.equal(assignment.provisional, undefined);
    assert.equal(assignment.since, link.assignment!.since);
    assert.equal(assignment.assignmentId, link.assignment!.assignmentId);
    assert.equal(sent.find(s => s.message_thread_id === link.topicId)?.reply_parameters.message_id, link.topicId);
  }
});

for (const scenario of ["fileless", "deleted", "off branch", "invalid", "mismatch", "dangling", "saved", "old inbox", "old registry", "cold promotion"] as const) test("explicit topic identity: " + scenario, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-topic-identity-");
  const manager = scenario === "fileless" ? SessionManager.inMemory(dir) : SessionManager.create(dir, join(dir, "sessions"));
  const file = manager.getSessionFile()!;
  const sessionId = manager.getSessionId();
  const calls: string[] = [];
  const transport: typeof fetch = async input => {
    const method = String(input).split("/").at(-1)!;
    calls.push(method);
    if (method === "getMe") return telegramOk({ ...telegramBot, has_topics_enabled: true });
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    throw new Error("Unexpected request");
  };
  const accounts = new TelegramAccounts(agentDir, transport);
  await accounts.importToken(telegramToken, { mode: "shared" });
  const { topics } = accounts;
  await topics.pair(topics.snapshot("710"), "42", () => true);
  let assignmentId: string | undefined;
  if (scenario === "old inbox") {
    const id = randomUUID();
    await new Inbox(agentDir, id, file).saveState({ version: 6, sessionId: id, messages: {}, replies: {}, reactionTargets: {} });
  }
  if (scenario === "cold promotion" || scenario === "old registry") {
    const owner = scenario === "old registry" ? randomUUID() : sessionId;
    const writer = await new Inbox(agentDir, owner, file).claimWriter();
    const target = topics.snapshot("710");
    const transition = { session: { sessionId: owner, sessionFile: file }, provisional: writer.enableProof(), fence: writer.fence };
    const prepared = await topics.prepare(target, transition, "Original", {
      verify: async () => {}, create: async () => ({ topicId: 101 }),
    });
    const scope = await topics.activate(target, transition, prepared);
    assignmentId = scope.assignmentId;
    await topics.update(scope, { paused: true }, writer.fence);
    if (scenario === "cold promotion") manager.appendMessage({ role: "user", content: "Saved before exit", timestamp: Date.now() });
    await writer.close();
  }
  if (scenario === "deleted" || scenario === "off branch") {
    manager.appendMessage({ role: "user", content: "Historical", timestamp: Date.now() });
    if (scenario === "off branch") {
      manager.resetLeaf();
      await rm(file);
    }
  }
  if (scenario === "saved" || scenario === "dangling") {
    await mkdir(manager.getSessionDir(), { recursive: true });
    if (scenario === "saved") await writeFile(file, JSON.stringify(manager.getHeader()) + "\n");
    else await symlink(join(dir, "absent"), file, process.platform === "win32" ? "junction" : "file");
  }
  if (scenario === "invalid") {
    await mkdir(manager.getSessionDir(), { recursive: true });
    await writeFile(file, "not a transcript\n");
  }
  if (scenario !== "mismatch") await topics.configure(topics.snapshot("710"), undefined, "startup", true, () => true);
  calls.length = 0;
  const choices = ["710", "connect"];
  const notices: string[] = [];
  const runtime = await productionRuntime(dir, agentDir, manager, pi => registerBot(pi, () => agentDir,
    () => fakeGithub as never, undefined, transport, async () => choices.shift()),
    { notify: (text: string) => notices.push(text), setStatus() {}, theme: { fg: (_: string, value: string) => value } } as unknown as ExtensionUIContext,
    makeFaux(), "tui");
  t.after(async () => { await runtime.dispose(); await cleanup(); });
  if (scenario === "cold promotion") {
    const active = topics.snapshot("710").links[0].assignment!;
    assert.equal(active.assignmentId, assignmentId);
    assert.equal(active.paused, true);
    assert.equal(active.provisional, undefined);
    assert.equal((await new Inbox(agentDir, sessionId, file).peekState())?.telegram?.config.assignmentId, assignmentId);
  } else {
    if (scenario === "mismatch") {
      await mkdir(manager.getSessionDir(), { recursive: true });
      await writeFile(file, JSON.stringify({ type: "session", id: "another" }) + "\n");
      await runtime.session.prompt("/bot-telegram");
      choices.push("710", "connect");
    }
    if (scenario === "deleted") await rm(file);
    if (["invalid", "mismatch", "saved", "dangling"].includes(scenario)) {
      await rm(file, { recursive: true });
      await runtime.session.reload();
      notices.length = 0;
    }
    await runtime.session.prompt("/bot-telegram");
    if (scenario === "old registry") {
      assert.equal(topics.snapshot("710").links[0].assignment?.assignmentId, assignmentId);
      assert.equal(topics.snapshot("710").attempts.length, 1);
    } else {
      assert.match(notices.join("; "), /disk-backed/);
      assert.equal(topics.snapshot("710").attempts.length, 0);
    }
  }
  assert.deepEqual(calls, []);
});

for (const outcome of ["rpc", "opt-out", "late", "timeout", "429", "quit", "reload"] as const)
test("independent startup does not retry or activate after " + outcome, { timeout: 20_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-startup-stop-");
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  const entered = transportEvent();
  const release = transportEvent();
  const warning = transportEvent();
  let creates = 0;
  let active = false;
  const transport: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1)!;
    if (method === "getMe") {
      if (active && outcome === "opt-out") { entered.signal(); await release.observed; }
      return telegramOk({ ...telegramBot, has_topics_enabled: true });
    }
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    assert.equal(method, "createForumTopic");
    creates++;
    entered.signal();
    if (outcome === "quit" || outcome === "reload") {
      const signal = init!.signal!;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw signal.reason;
    }
    await release.observed;
    if (outcome === "timeout") throw new Error("Missing response");
    if (outcome === "429") return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 7 } }, { status: 429 });
    return telegramOk({ ...JSON.parse(String(init?.body)), message_thread_id: 101 });
  };
  const accounts = new TelegramAccounts(agentDir, transport);
  await accounts.importToken(telegramToken, { mode: "shared" });
  const { topics } = accounts;
  await topics.pair(topics.snapshot("710"), "42", () => true);
  await topics.configure(topics.snapshot("710"), undefined, "startup", true, () => true);
  active = true;
  const ui = { notify(text: string) { if (text.includes("auto-connect stopped")) warning.signal(); },
    setStatus() {}, theme: { fg: (_: string, value: string) => value } };
  const runtime = await productionRuntime(dir, agentDir, manager, productionFactory(agentDir, transport),
    ui as unknown as ExtensionUIContext, makeFaux(), outcome === "rpc" ? "rpc" : "tui");
  t.after(async () => { release.signal(); if (outcome !== "quit") await runtime.dispose(); await cleanup(); });
  if (outcome !== "rpc") {
    await entered.observed;
    if (outcome === "quit") await runtime.dispose();
    else if (outcome === "reload") await runtime.session.reload();
    else {
      if (outcome === "opt-out" || outcome === "late")
        await topics.configure(topics.snapshot("710"), topics.selection(), "startup", false, () => true);
      release.signal();
      await warning.observed;
      await runtime.session.reload();
    }
  }
  const state = topics.snapshot("710");
  assert.equal(creates, outcome === "rpc" || outcome === "opt-out" ? 0 : 1);
  assert.equal(state.links.length, 0);
  assert.equal(state.attempts.length, creates);
  if (creates) assert.equal(state.attempts[0].status, outcome === "429" ? "rejected" : "pending");
  if (outcome === "late") assert.equal(state.attempts[0].result, 101);
});

for (const scenario of ["two cycles", "legacy cleanup", "startup disabled", "cancel resume"] as const)
test("saved shared topic: " + scenario, { timeout: 45_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-saved-quit-");
  const fresh = () => SessionManager.create(dir, join(dir, "sessions"));
  const manager = fresh();
  const file = manager.getSessionFile()!;
  const id = manager.getSessionId();
  const inbox = new Inbox(agentDir, id, file);
  const deleting: number[] = [];
  const entered = transportEvent();
  const release = transportEvent();
  let creates = 0;
  let received = false;
  const transport: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1)!;
    if (method === "getMe") return telegramOk({ ...telegramBot, has_topics_enabled: true });
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    if (method === "getUserProfilePhotos") return telegramOk({ total_count: 1, photos: [] });
    if (method === "setMessageReaction") return telegramOk(true);
    if (method === "deleteForumTopic") {
      const body = JSON.parse(String(init?.body));
      deleting.push(body.message_thread_id);
      const retired = link();
      assert.equal(body.chat_id, 42);
      assert.equal(retired.assignment, undefined);
      assert.equal(retired.deletion?.status, "intent");
      return telegramOk(true);
    }
    if (method === "createForumTopic") {
      creates++;
      if (scenario !== "cancel resume" || creates !== 2)
        return telegramOk({ ...JSON.parse(String(init?.body)), message_thread_id: 100 + creates });
      entered.signal();
    } else {
      assert.equal(method, "getUpdates");
      if (creates === 4 && !received) {
        received = true;
        await release.observed;
        return telegramOk([101, 102, 104].map(topic => ({ update_id: topic, message: {
          chat: { id: 42, type: "private" }, from: telegramHuman, message_id: topic, message_thread_id: topic,
          is_topic_message: true, date: Math.floor(Date.now() / 1000), text: "Traffic " + topic,
        } })));
      }
    }
    const signal = init!.signal!;
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw signal.reason;
  };
  const accounts = new TelegramAccounts(agentDir, transport);
  const { topics } = accounts;
  const snapshot = () => topics.snapshot("710");
  const link = (sessionId = id) => snapshot().links.find(l => l.sessionId === sessionId)!;
  await accounts.importToken(telegramToken, { mode: "shared" });
  await topics.pair(snapshot(), "42", () => true);
  await topics.configure(snapshot(), undefined, "cleanup", scenario === "legacy cleanup" ? true : "saved", () => true);
  await topics.configure(snapshot(), undefined, "startup", true, () => true);
  let status: string | undefined;
  const ui = { notify() {}, setStatus(key: string, value?: string) { if (key === "bot") status = value; },
    theme: { fg: (_: string, value: string) => value } } as unknown as ExtensionUIContext;
  const open = (m: SessionManager) => productionRuntime(dir, agentDir, m, productionFactory(agentDir, transport), ui, makeFaux(), "tui");
  let runtime: AgentSessionRuntime | undefined;
  t.after(async () => { release.signal(); await runtime?.dispose(); await cleanup(); });
  const ready = (topic: number, m = manager) => waitFor(async () => {
    const current = link(m.getSessionId());
    const saved = await new Inbox(agentDir, m.getSessionId(), m.getSessionFile()).peekState();
    const assignment = current?.assignment;
    // The footer shows "connecting…" for both an unverified topic and one still
    // in its starting window, so either would prove too little here. Only the
    // label-free ready form for this single Telegram provider (a pending count
    // may still be shown) proves verification finished and the window passed.
    const footerReady = new RegExp(`^● TG@${topic}(?: · \\d+ pending)? Fixture$`).test(status ?? "");
    return current?.topicId === topic && current.sessionFile === m.getSessionFile() && assignment && !assignment.provisional &&
      saved?.telegram?.config.assignmentId === assignment.assignmentId && footerReady
      ? assignment : undefined;
  });
  runtime = await open(manager);
  await waitFor(async () => link()?.assignment?.provisional);
  await prompt(runtime, "First saved turn");
  const first = await ready(101);
  await runtime.dispose();
  runtime = undefined;
  if (scenario === "legacy cleanup") {
    assert.deepEqual(deleting, []);
    assert.deepEqual(link().assignment, first);
    assert.equal((await inbox.peekState())?.telegram?.config.assignmentId, first.assignmentId);
    return;
  }
  assert.deepEqual(deleting, [101]);
  assert.equal(link().deletion?.status, "deleted");
  assert.equal((await inbox.peekState())?.telegram, undefined);
  if (scenario === "startup disabled") await topics.configure(snapshot(), topics.selection(), "startup", false, () => true);
  runtime = await open(SessionManager.open(file));
  if (scenario === "startup disabled" || scenario === "cancel resume") {
    if (scenario === "cancel resume") {
      await entered.observed;
      await runtime.session.reload();
      assert.equal(snapshot().attempts.find(a => a.status === "pending")?.sessionId, id);
    }
    await prompt(runtime);
    await runtime.dispose();
    runtime = undefined;
    assert.equal(creates, scenario === "startup disabled" ? 1 : 2);
    assert.equal(link().topicId, 101);
    assert.equal(link().assignment, undefined);
    assert.deepEqual(deleting, [101]);
    return;
  }
  const second = await ready(102);
  await prompt(runtime, "Second saved turn");
  await runtime.dispose();
  runtime = undefined;
  assert.deepEqual(deleting, [101, 102]);
  assert.equal(link().deletion?.status, "deleted");
  assert.equal((await inbox.peekState())?.telegram, undefined);

  const sibling = fresh();
  runtime = await open(sibling);
  await waitFor(async () => link(sibling.getSessionId())?.assignment?.provisional);
  await prompt(runtime, "Sibling turn");
  const source = await ready(103, sibling);
  assert.equal((await runtime.switchSession(file)).cancelled, false);
  const third = await ready(104);
  assert.equal(creates, 4);
  assert.equal(new Set([first, second, third].map(a => a.assignmentId)).size, 3);
  assert.deepEqual(snapshot().retiredLinks?.map(l => [l.topicId, l.deletion?.savedQuit?.assignmentId]),
    [[101, first.assignmentId], [102, second.assignmentId]]);
  assert.deepEqual(link(sibling.getSessionId()).assignment, source);
  assert.deepEqual(deleting, [101, 102]);
  await waitFor(async () => Math.floor(Date.now() / 1000) * 1000 >= Date.parse(third.since));
  release.signal();
  const messages = await waitFor(async () => {
    const records = Object.values((await inbox.peekState())?.messages ?? {});
    return records.some(r => r.status === "delivered") ? records : undefined;
  });
  assert.equal(messages.length, 1);
  await runtime.session.waitForIdle();
  const history = await readFile(file, "utf8");
  assert.match(history, /First saved turn/);
  assert.match(history, /Second saved turn/);
  assert.match(history, /Traffic 104/);
  assert.doesNotMatch(history, /Traffic 10[12]|Sibling turn/);
});

for (const first of ["automatic", "cleanup", "both", "Telegram", "read-only", "reload before", "first load", "explicit path", "named reconnect", "local", "new", "reload", "exit"] as const) test("explicit fresh topic: " + first, { timeout: 30_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-fresh-topic-");
  const manager = first === "explicit path" ? SessionManager.open(join(dir, "custom.jsonl"), join(dir, "sessions"), dir)
    : SessionManager.create(dir, join(dir, "sessions"));
  if (first === "named reconnect") manager.appendSessionInfo("Work");
  const readOnly = first === "read-only";
  const remote = readOnly || ["automatic", "Telegram", "reload before", "first load", "explicit path", "named reconnect"].includes(first);
  let extension: ExtensionAPI | undefined;
  let createdTitle: string | undefined;
  const edits: unknown[] = [];
  let ready = first !== "named reconnect";
  let replaced = false;
  let creations = 0;
  const file = manager.getSessionFile()!;
  const inbox = new Inbox(agentDir, manager.getSessionId(), file);
  const notices: string[] = [];
  const sent: unknown[] = [];
  const deletes: unknown[] = [];
  const premature: string[] = [];
  let reactions = 0;
  const release = transportEvent();
  let received = false;
  const message = { message_id: 27, chat: { id: 42, type: "private" }, from: telegramHuman, message_thread_id: 101,
    is_topic_message: true, date: Math.ceil(Date.now() / 1000) + 10, text: "First request" };
  const transport: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1)!;
    if (method === "getMe" && extension) {
      if (first === "automatic" && !creations) extension.setSessionName("Before creation");
      if (first === "local" && creations && !manager.getSessionName()) extension.setSessionName("Verifying");
    }
    if (method === "getMe") return telegramOk({ ...telegramBot, has_topics_enabled: true });
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    if (method === "createForumTopic") {
      creations++;
      createdTitle = JSON.parse(String(init?.body)).name;
      if (first === "automatic") extension!.setSessionName("During creation");
      return telegramOk({ ...JSON.parse(String(init?.body)), message_thread_id: 101 });
    }
    if (method === "getUpdates") {
      if (remote && ready && !received) {
        received = true;
        await release.observed;
        if (replaced) return telegramOk([
          { update_id: 2, message: { ...message, message_id: 29, message_thread_id: 101, text: "Retired route" } },
          { update_id: 3, message },
        ]);
        return telegramOk([{ update_id: 1, message }]);
      }
      const signal = init!.signal!;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw signal.reason;
    }
    if (method === "deleteForumTopic") {
      assert.equal(topics.snapshot("710").links[0].deletion?.status, "intent");
      deletes.push(JSON.parse(String(init?.body)));
      return telegramOk(true);
    }
    if (!existsSync(file) || topics.snapshot("710").links[0].assignment?.provisional) premature.push(method);
    if (method === "editForumTopic") {
      edits.push(JSON.parse(String(init?.body)));
      return telegramOk(true);
    }
    if (method === "sendRichMessage") {
      sent.push(JSON.parse(String(init?.body)));
      return telegramOk({ ...message, message_id: replaced ? 31 : 28, from: telegramBot, reply_to_message: message, rich_message: { blocks: [] } });
    }
    assert.equal(method, "setMessageReaction");
    reactions++;
    return telegramOk(true);
  };
  const accounts = new TelegramAccounts(agentDir, transport);
  await accounts.importToken(telegramToken, { mode: "shared" });
  const { topics } = accounts;
  await topics.pair(topics.snapshot("710"), "42", () => true);
  const automatic = first === "automatic" || first === "both";
  const retire = first === "cleanup" || first === "both";
  if (retire || first === "reload" || first === "new")
    await topics.configure(topics.snapshot("710"), undefined, "cleanup", true, () => true);
  if (automatic) {
    for (const setting of ["typing", "files", "startup"] as const)
      await topics.configure(topics.snapshot("710"), undefined, setting, true, () => true);
  }
  const choices = ["710", readOnly ? "connect-read-only" : "connect"];
  const faux = makeFaux();
  if (remote) faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bot_send", { destination: "telegram:710:42:101:27", body: "Answer" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("ok"),
  ]);
  let enabled = first !== "first load";
  let runtime = await productionRuntime(dir, agentDir, manager, pi => {
    extension = pi;
    if (enabled) registerBot(pi, () => agentDir, () => fakeGithub as never, undefined, transport, async () => choices.shift());
  }, { notify: (text: string) => notices.push(text), setStatus() {}, theme: { fg: (_: string, value: string) => value } } as unknown as ExtensionUIContext, faux, automatic ? "tui" : "rpc");
  t.after(async () => { release.signal(); if (first !== "exit" && !retire) await runtime.dispose(); await cleanup(); });
  enabled = true;
  if (first === "reload before" || first === "first load") await runtime.session.reload();
  if (automatic) {
    const active = await waitFor(async () => topics.snapshot("710").links[0]?.assignment);
    await waitFor(async () => Math.floor(Date.now() / 1000) * 1000 >= Date.parse(active.since));
    message.date = Math.floor(Date.now() / 1000);
  } else {
    assert.equal(creations, 0);
    await runtime.session.prompt("/bot-telegram");
  }
  if (first === "named reconnect") {
    const old = topics.snapshot("710").links[0].assignment!;
    await runtime.session.reload();
    assert.deepEqual(topics.snapshot("710").links[0].retired, [old.assignmentId]);
    assert.equal(topics.snapshot("710").links[0].assignment, undefined);
    runtime.session.setSessionName("Changed while disconnected");
    ready = true;
    choices.push("710", "connect");
    await runtime.session.prompt("/bot-telegram");
    const next = topics.snapshot("710").links[0].assignment;
    assert.notEqual(next?.assignmentId, old.assignmentId);
    assert.notDeepEqual(next?.provisional, old.provisional);
  }
  assert.equal(manager.getEntries().some(e => e.type === "message"), false);
  assert.equal(creations, 1, notices.join("; "));
  const assignment = topics.snapshot("710").links[0]?.assignment;
  assert.ok(assignment?.provisional, notices.join("; "));
  assert.equal(existsSync(file), false);
  if (first === "automatic") {
    assert.equal(createdTitle, "Before creation · " + basename(dir));
    assert.equal(topics.snapshot("710").attempts[0].title, createdTitle);
  }
  if (first === "local" || readOnly) {
    if (first === "local") await waitFor(async () => manager.getSessionName() === "Verifying");
    runtime.session.setSessionName("Draft");
    runtime.session.setSessionName("Final");
  }
  if (first === "local" || remote) {
    if (first === "local") await prompt(runtime);
    else if (readOnly) {
      release.signal();
      const delivered = await waitFor(async () => {
        const saved = await inbox.peekState();
        return saved && Object.values(saved.messages).find(r => r.status === "delivered");
      });
      await runtime.session.waitForIdle();
      assert.equal(topics.snapshot("710").links[0].assignment?.writesEnabled, false);
      assert.equal(delivered.feedback, undefined);
      assert.deepEqual(sent, []);
      assert.equal(reactions, 0);
      assert.match(await readFile(file, "utf8"), /First request/);
    } else {
      release.signal();
      await waitFor(async () => sent.length);
      await runtime.session.waitForIdle();
      assert.deepEqual(sent, [{ chat_id: 42, message_thread_id: 101, rich_message: { markdown: "Answer" },
        reply_parameters: { message_id: 27, allow_sending_without_reply: false } }]);
      const state = await waitFor(async () => {
        const saved = await inbox.peekState();
        return saved && Object.values(saved.replies).some(reply => reply.status === "published") ? saved : undefined;
      });
      assert.equal(Object.values(state.messages)[0].status, "delivered");
      const [receipt] = Object.values(state.replies);
      assert.equal(Object.keys(state.replies).length, 1);
      assert.ok(receipt.provider === "telegram" && receipt.status === "published");
      assert.equal(receipt.assignmentId, assignment.assignmentId);
      assert.deepEqual(receipt.result, { botId: "710", chatId: "42", topicId: 101, messageId: 28 });
      assert.match(await readFile(file, "utf8"), /First request/);
    }
    const current = await waitFor(async () => {
      const active = topics.snapshot("710").links[0].assignment;
      return active?.provisional ? undefined : active;
    });
    assert.equal(current.assignmentId, assignment.assignmentId);
    assert.equal(current.revision, assignment.revision);
    assert.equal(current.since, assignment.since);
    if (first === "local" || first === "automatic") {
      const confirmed = async (name: string) => {
        const title = name + " · " + basename(dir);
        await waitFor(async () => topics.snapshot("710").links[0].title === title);
        assert.deepEqual(edits.at(-1), { chat_id: 42, message_thread_id: 101, name: title });
      };
      await confirmed(first === "automatic" ? "During creation" : "Final");
      assert.equal(edits.length, 1);
      if (first === "local") {
        runtime.session.setSessionName("Saved correction");
        await confirmed("Saved correction");
        assert.equal(edits.length, 2);
      }
    } else {
      assert.deepEqual(edits, []);
      if (first === "named reconnect") assert.equal(topics.snapshot("710").links[0].title, createdTitle);
    }
    if (first === "Telegram") {
      // Model interruption between registry commit and inbox projection. The
      // next native runtime must ignore the old route, including new traffic.
      await runtime.dispose();
      const target = topics.snapshot("710");
      const old = target.links[0];
      const transition = { session: { sessionId: manager.getSessionId(), sessionFile: file }, replaceLink: old, fence: () => true };
      const candidate = await topics.prepare(target, transition, old.title, {
        async verify() {}, async create() { return { topicId: 102 }; },
      });
      const next = await topics.activate(target, transition, candidate);
      replaced = true;
      received = false;
      Object.assign(message, { message_thread_id: 102, message_id: 30, text: "Second request", date: Math.ceil(Date.now() / 1000) + 10 });
      const responder = makeFaux();
      responder.setResponses([
        fauxAssistantMessage(fauxToolCall("bot_send", { destination: "telegram:710:42:102:30", body: "Second answer" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("ok"),
      ]);
      runtime = await productionRuntime(dir, agentDir, SessionManager.open(file), productionFactory(agentDir, transport), undefined, responder);
      const restored = await waitFor(async () => {
        const saved = await inbox.peekState();
        return saved && Object.values(saved.replies).filter(r => r.status === "published").length === 2 ? saved : undefined;
      });
      await runtime.session.waitForIdle();
      assert.equal(restored.telegram?.config.assignmentId, next.assignmentId);
      assert.equal(Object.keys(restored.messages).length, 2);
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1], { chat_id: 42, message_thread_id: 102, rich_message: { markdown: "Second answer" },
        reply_parameters: { message_id: 30, allow_sending_without_reply: false } });
      const transcript = await readFile(file, "utf8");
      assert.match(transcript, /First request/);
      assert.match(transcript, /Second request/);
      assert.doesNotMatch(transcript, /Retired route/);
      assert.equal(creations, 1);
    }
  } else {
    if (first === "new") {
      await runtime.session.prompt("/bot-stop");
      assert.equal(topics.snapshot("710").links[0].assignment?.paused, true);
      await runtime.newSession();
    }
    if (first === "reload") await runtime.session.reload();
    // Auto-connect publishes the assignment before projecting it into the owner's inbox.
    if (first === "both") await waitFor(async () =>
      (await inbox.peekState())?.telegram?.config.assignmentId === assignment.assignmentId);
    if (first === "exit" || retire) await runtime.dispose();
    assert.equal(existsSync(file), false);
    assert.deepEqual(topics.snapshot("710").links[0].retired, [assignment.assignmentId]);
    assert.equal((await inbox.peekState())?.telegram, undefined);
  }
  assert.deepEqual(deletes, retire ? [{ chat_id: 42, message_thread_id: 101 }] : []);
  if (retire) assert.equal(topics.snapshot("710").links[0].deletion?.status, "deleted", notices.join("; "));
  assert.deepEqual(premature, []);
});

for (const reason of ["new", "fork", "empty fork", "in-flight", "ambiguous", "retry"] as const) test("production handlers: shared Telegram " + reason + " connects only the saved child", { timeout: 60_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-switch-topic-");
  let creations = 0;
  let failVerification = false;
  const verificationFailed = transportEvent();
  const creationStarted = transportEvent();
  const created = transportEvent();
  const transport: typeof fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split("/")[2];
    if (method === "getMe" && failVerification) {
      failVerification = false;
      verificationFailed.signal();
      throw new Error("offline");
    }
    if (method === "getMe") return telegramOk({ ...telegramBot, has_topics_enabled: true });
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    if (method === "createForumTopic") {
      const { name, icon_color } = JSON.parse(String(init?.body));
      creations++;
      if ((reason === "in-flight" || reason === "ambiguous") && creations === 1) {
        creationStarted.signal();
        const signal = init!.signal!;
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        throw signal.reason;
      }
      created.signal();
      return telegramOk({ name, icon_color, message_thread_id: 102 });
    }
    assert.equal(method, "getUpdates");
    const signal = init!.signal!;
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    throw signal.reason;
  };
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  const entry = manager.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
  const session = { sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile()! };
  const accounts = new TelegramAccounts(agentDir, transport);
  await accounts.importToken(telegramToken, { mode: "shared" });
  const { topics } = accounts;
  await topics.pair(topics.snapshot("710"), "42", () => true);
  const target = topics.snapshot("710");
  const transition = { session, fence: () => true };
  const prepared = await topics.prepare(target, transition, "Parent", {
    verify: async () => {}, create: async () => ({ topicId: 101 }),
  });
  const initialParent = await topics.activate(target, transition, prepared);
  const parent = reason === "new" || reason === "fork"
    ? await topics.update(initialParent, { writesEnabled: false, uploadsEnabled: true }, () => true) : initialParent;
  const runtime = await productionRuntime(dir, agentDir, manager, productionFactory(agentDir, transport));
  t.after(async () => { await runtime.dispose().catch(() => {}); await cleanup(); });
  if (reason === "fork") assert.equal((await runtime.fork(entry, { position: "at" })).cancelled, false);
  else {
    if (reason === "empty fork") assert.equal((await runtime.fork(entry)).cancelled, false);
    else assert.equal((await runtime.newSession()).cancelled, false);
    if (reason === "new") {
      assert.equal((await runtime.newSession()).cancelled, false);
      await runtime.session.reload();
    }
    assert.equal(creations, 0);
    failVerification = reason === "retry";
    await prompt(runtime);
    if (reason === "retry") {
      await verificationFailed.observed;
      await prompt(runtime);
    }
    if (reason === "in-flight" || reason === "ambiguous") {
      await creationStarted.observed;
      const abandoned = runtime.session.sessionManager.getSessionId();
      if (reason === "ambiguous") {
        await runtime.session.reload();
        await prompt(runtime);
        assert.equal(creations, 1);
        assert.equal(topics.snapshot("710").attempts.find(a => a.sessionId === abandoned)?.status, "pending");
        return;
      }
      await runtime.newSession();
      assert.equal(creations, 1);
      assert.equal(topics.snapshot("710").attempts.find(a => a.sessionId === abandoned)?.status, "pending");
      await prompt(runtime);
    }
  }
  await created.observed;
  const child = runtime.session.sessionManager;
  const inbox = new Inbox(agentDir, child.getSessionId(), child.getSessionFile());
  const binding = await waitFor(async () => (await inbox.peekState())?.telegram);
  assert.equal(binding.config.privateTopicId, 102);
  assert.equal(binding.config.writesEnabled, reason !== "new" && reason !== "fork");
  assert.notEqual(binding.config.assignmentId, parent.assignmentId);
  assert.equal(binding.config.uploadsEnabled, undefined);
  assert.equal((await runtime.switchSession(session.sessionFile)).cancelled, false);
  assert.equal(topics.current(parent).paused, false);
  assert.equal((await new Inbox(agentDir, session.sessionId, session.sessionFile).peekState())?.telegram?.config.assignmentId,
    parent.assignmentId);
  assert.equal(creations, reason === "in-flight" ? 2 : 1);
});

test("production handlers: genuine Telegram A->B->A, post-switch message lands only in A", { timeout: 60_000 }, async t => {
  const { dir, agentDir, cleanup } = await setup(t, "pi-switch-prod-tg-");
  let deliver = false;
  const delivery = transportEvent();
  let delivered = false;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.pathname.split("/")[1], "bot" + telegramToken);
    const method = url.pathname.split("/")[2];
    if (method === "getMe") return telegramOk(telegramBot);
    if (method === "getWebhookInfo") return telegramOk({ url: "" });
    if (method === "getMyDescription" || method === "getMyShortDescription") return telegramOk(method === "getMyDescription" ? { description: "" } : { short_description: "" });
    if (method === "getUserProfilePhotos") return telegramOk({ total_count: 0, photos: [] });
    assert.equal(method, "getUpdates");
    if (deliver && !delivered) {
      delivered = true;
      delivery.signal();
      return telegramOk([{ update_id: 9101, message: { message_id: 88, from: telegramHuman, chat: { id: 42, type: "private" },
        date: Math.ceil(Date.now() / 1000) + 5, text: "native round trip" } }]);
    }
    const signal = init?.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  const aId = manager.getSessionId();
  const aFile = manager.getSessionFile()!;
  const accounts = new TelegramAccounts(agentDir, fakeFetch);
  await accounts.importToken(telegramToken);
  const at = "2026-01-01T00:00:00.000Z";
  const configPath = join(agentDir, "pi-bots", "telegram", "config-710");
  const registryConfig = JSON.parse(await readFile(configPath, "utf8"));
  registryConfig.policy.senders = { "42": at };
  registryConfig.policy.chats = { "42": at };
  await writeFile(configPath, JSON.stringify(registryConfig));
  const claim = await accounts.claimBinding("710", { sessionId: aId, sessionFile: aFile }, accounts.bindingSnapshot("710"));
  const aAssignment = claim.owner.assignmentId;
  const revision = claim.configuration.revision;
  await claim.close();
  await new Inbox(agentDir, aId, aFile).saveState({ version: 6, sessionId: aId, sessionFile: aFile, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: true, activatedAt: at, policyRevision: revision,
      config: { botId: "710", assignmentId: aAssignment, writesEnabled: true, senders: { "42": at }, chats: { "42": at } } } });
  const runtime = await productionRuntime(dir, agentDir, manager, productionFactory(agentDir, fakeFetch));
  t.after(async () => { await runtime.dispose().catch(() => {}); await cleanup(); });
  await waitFor(async () => accounts.reservation("710")?.sessionId === aId ? true : undefined);
  await prompt(runtime, "hello A"); // materialize A's transcript so resume keeps its ID
  const toB = await runtime.newSession();
  assert.equal(toB.cancelled, false);
  const bId = runtime.session.sessionManager.getSessionId();
  const bFile = runtime.session.sessionManager.getSessionFile()!;
  const bAssignment = (await waitFor(async () => {
    const state = await new Inbox(agentDir, bId, bFile).peekState();
    return state?.telegram?.active ? state.telegram.config.assignmentId : undefined;
  }));
  assert.notEqual(bAssignment, aAssignment);
  assert.equal(accounts.reservation("710")?.sessionId, bId);
  deliver = true;
  const toA = await runtime.switchSession(aFile);
  assert.equal(toA.cancelled, false);
  assert.equal(runtime.session.sessionManager.getSessionId(), aId);
  const aAssignment2 = await waitFor(async () => {
    const state = await new Inbox(agentDir, aId, aFile).peekState();
    const current = state?.telegram?.config.assignmentId;
    return current && current !== aAssignment && current !== bAssignment ? current : undefined;
  });
  assert.deepEqual(accounts.reservation("710"), { sessionId: aId, sessionFile: aFile, assignmentId: aAssignment2 });
  await delivery.observed;
  const received = await waitFor(async () => {
    const state = await new Inbox(agentDir, aId, aFile).peekState();
    return Object.values(state?.messages ?? {}).find(record => record.source.provider === "telegram");
  });
  assert.ok(received, "post-switch Telegram message received in A through production handlers");
  const bMessages = Object.values((await new Inbox(agentDir, bId, bFile).peekState())?.messages ?? {});
  assert.ok(!bMessages.some(record => record.messageId === received.messageId), "message did not land in B");
  assert.equal(randomUUID().length > 0, true);
});
