import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { createRequire } from "node:module";
import { test, type TestContext } from "node:test";
import { SlackClient, SlackError, type SlackEnvelope } from "../extensions/slack/slack.ts";

const authority = { signal: new AbortController().signal, fence() {} };
const post = "chat.postMessage";

function transport(t: TestContext) {
  const writes: { path?: string | null; bytes?: Buffer }[] = [];
  const connections: ReturnType<typeof connect>[] = [];
  function connect(options: https.RequestOptions, respond: (response: EventEmitter) => void) {
    assert.equal(options.hostname, "slack.com");
    assert.equal(options.agent, false);
    const request = Object.assign(new EventEmitter(), {
      destroy() {}, end(bytes?: Buffer) { writes.push({ path: options.path, bytes }); },
    });
    return {
      request,
      ready() {
        const socket = new EventEmitter();
        request.emit("socket", socket);
        socket.emit("secureConnect");
      },
      reply(data: unknown, statusCode = 200, headers = {}) {
        const res = Object.assign(new EventEmitter(), { headers, statusCode, complete: true });
        respond(res);
        res.emit("data", Buffer.from(JSON.stringify(data)));
        res.emit("end");
      },
    };
  }
  t.mock.method(https, "request", (options: https.RequestOptions, respond: (res: EventEmitter) => void) => {
    const connection = connect(options, respond);
    connections.push(connection);
    return connection.request;
  });
  return { connections, writes };
}

test("Slack reports only bounded OAuth scopes from successful responses", async t => {
  const { connections } = transport(t);
  const client = new SlackClient("fixture");
  const seen: string[][] = [];
  for (const header of ["apps:write, users:read.email", undefined, "apps:write,invalid scope", "apps:write," + "a,".repeat(2048) + "b"]) {
    const pending = client.request("auth.test", { ...authority, onScopes(scopes) { seen.push(scopes); } });
    const connection = connections.at(-1)!;
    connection.ready();
    connection.reply({ ok: true }, 200, { "x-oauth-scopes": header, "x-accepted-oauth-scopes": "chat:write" });
    assert.deepEqual(await pending, { ok: true });
  }
  const rejected = client.request("auth.test", { ...authority, onScopes(scopes) { seen.push(scopes); } });
  connections.at(-1)!.ready();
  connections.at(-1)!.reply({ ok: false, error: "invalid_auth" }, 200, { "x-oauth-scopes": "apps:write" });
  await assert.rejects(rejected, { code: "invalid_auth" });
  assert.deepEqual(seen, [["apps:write", "users:read.email"], [], [], []]);
});

test("Slack submits exact bytes only under current authority at TLS readiness", async t => {
  const { connections, writes } = transport(t);
  const client = new SlackClient("fixture");
  await assert.rejects(client.request("../other", authority), SlackError);
  const controller = new AbortController();
  let stale = false;
  const a = client.request(post, { ...authority, fence() { if (stale) throw new Error(); } });
  const b = client.request(post, { ...authority, signal: controller.signal });
  const prepared = { bytes: Buffer.from("original"), contentType: "multipart/form-data; boundary=test" };
  const c = client.request("apps.icon.set", { ...authority, prepared });
  assert.equal(writes.length, 0);
  stale = true;
  controller.abort();
  prepared.bytes.fill(0);
  for (const connection of connections) connection.ready();
  await assert.rejects(a, { uncertain: false });
  await assert.rejects(b, { uncertain: false });
  assert.deepEqual(writes, [{ path: "/api/apps.icon.set", bytes: Buffer.from("original") }]);
  connections[2].reply({ ok: true });
  assert.deepEqual(await c, { ok: true });
});

test("Slack distinguishes native rejection, ambiguous writes and read outages without replay", async t => {
  const { connections, writes } = transport(t);
  const client = new SlackClient("fixture");
  for (const [method, data, status, uncertain] of [
    [post, { ok: false, error: "invalid_auth" }, 200, false],
    [post, { ok: false, error: "internal_error" }, 200, true],
    [post, {}, 200, true], [post, {}, 503, true], ["auth.test", {}, 503, false],
    [post, { ok: true, text: "a".repeat(2 ** 21) }, 200, true], [post, null, 0, true],
  ] as const) {
    const pending = client.request(method, authority);
    const connection = connections.at(-1)!;
    connection.ready();
    if (status) connection.reply(data, status);
    else connection.request.emit("error", new Error("private"));
    await assert.rejects(pending, { uncertain, ...(data && "error" in data ? { code: data.error } : {}) });
  }
  assert.equal(writes.length, 7);
});

test("Slack checks access after the write cooldown, without sending on denied access", async t => {
  const { connections, writes } = transport(t);
  t.mock.timers.enable({ apis: ["Date"] });
  const client = new SlackClient("cooldown");
  const first = client.request(post, authority);
  connections[0].ready();
  connections[0].reply({}, 429, { "retry-after": "60" });
  await assert.rejects(first, { retryAfterMs: 60_000 });
  const beforeSubmit = async () => {
    const result = await client.request("conversations.info", { ...authority, body: { channel: "C1" } });
    if (!result.allowed) throw new SlackError();
  };
  const controller = new AbortController();
  const waiting = client.request(post, { ...authority, beforeSubmit, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { uncertain: false });
  assert.equal(connections.length, 1);
  t.mock.timers.tick(60_000);
  const pending = client.request(post, { ...authority, beforeSubmit });
  connections[1].ready();
  connections[1].reply({ ok: true, allowed: false });
  await assert.rejects(pending, { uncertain: false });
  assert.deepEqual(writes.map(w => w.path), ["/api/chat.postMessage", "/api/conversations.info?channel=C1"]);
});

test("Slack honors shared method cooldowns even during TLS and cancels waits", async t => {
  const { connections, writes } = transport(t);
  const controller = new AbortController();
  const first = new SlackClient("one", "manager").request(post, authority);
  const next = new SlackClient("two", "manager");
  const waiting = next.request(post, { ...authority, signal: controller.signal });
  connections[0].ready();
  connections[0].reply({}, 429, { "retry-after": "60" });
  await assert.rejects(first, { uncertain: false, retryAfterMs: 60_000 });
  connections[1].ready();
  const other = next.request("bots.info", { ...authority, body: { bot: "B&2" } });
  connections[2].ready();
  connections[2].reply({ ok: true });
  await other;
  controller.abort();
  await assert.rejects(waiting, { uncertain: false });
  assert.deepEqual(writes.map(w => w.path), ["/api/chat.postMessage", "/api/bots.info?bot=B%262"]);
});

// Exercise the pinned SDK's real start, message, ack and disconnect paths. Replace
// only its underlying WebSocket constructor; no external connections are allowed.
function sockets(t: TestContext) {
  const undici = createRequire(import.meta.resolve("@slack/socket-mode"))("undici");
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    sent: unknown[] = [];
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.receive({ type: "hello", connection_info: { app_id: "A1" } }));
    }
    receive(data: unknown) {
      this.dispatchEvent(new undici.MessageEvent("message", { data: JSON.stringify(data) }));
    }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() {
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new undici.CloseEvent("close")));
    }
  }
  const original = undici.WebSocket;
  undici.WebSocket = Socket;
  t.after(() => { undici.WebSocket = original; });
  return sockets;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const open = { ok: true, url: "wss://wss-primary.slack.com/link?ticket=private" };
const event = { type: "interactive", envelope_id: "one", payload: { type: "block_actions" } };
const options = { ...authority, appId: "A1", dispatch() {}, failed() { assert.fail(); } };

test("Slack rejects untrusted URLs, stale late opens and mismatched app hello", async t => {
  const ws = sockets(t);
  const client = new SlackClient("fixture");
  const late = deferred<typeof open>();
  const called = deferred<void>();
  t.mock.method(client, "request", () => { called.resolve(); return late.promise; });
  const controller = new AbortController();
  const pending = client.socket({ ...options, signal: controller.signal });
  await called.promise;
  controller.abort();
  late.resolve(open);
  await assert.rejects(pending, SlackError);
  t.mock.method(client, "request", async () => ({ ...open, url: "wss://wss.slack.com@other.invalid/" }));
  await assert.rejects(client.socket(options), SlackError);
  assert.equal(ws.length, 0);
  t.mock.method(client, "request", async () => open);
  await assert.rejects(client.socket({ ...options, appId: "A2" }), SlackError);
  assert.equal(ws[0].readyState, 3);
});

test("Slack rejects oversized envelopes before dispatch", async t => {
  const ws = sockets(t);
  const client = new SlackClient("fixture");
  t.mock.method(client, "request", async () => open);
  const failed = deferred<void>();
  const dispatch = t.mock.fn();
  const socket = await client.socket({ ...options, failed: failed.resolve, dispatch });
  ws[0].receive({ ...event, payload: { text: "a".repeat(512 * 1024) } });
  await failed.promise;
  await socket.stop();
  assert.equal(dispatch.mock.callCount(), 0);
  assert.deepEqual(ws[0].sent, []);
});

test("Slack caller controls ACK; stop fences pending ACKs and dispatch independently", async t => {
  const ws = sockets(t);
  const client = new SlackClient("fixture");
  t.mock.method(client, "request", async () => open);
  const gate = deferred<void>();
  const failed = deferred<void>();
  let count = 0;
  let ack!: SlackEnvelope["ack"];
  const a = await client.socket({ ...options, dispatch(e) { ++count; ack = e.ack; return gate.promise; } });
  const b = await client.socket({ ...options, failed: failed.resolve, async dispatch(e) {
    if (e.envelope_id === "two") throw new Error("admission failed");
    await e.ack();
  } });
  ws[0].receive(event);
  assert.deepEqual(ws[0].sent, []);
  const stopped = a.stop();
  ws[0].receive(event);
  await assert.rejects(ack(), SlackError);
  gate.resolve();
  await stopped;
  assert.equal(count, 1);
  assert.deepEqual(ws[0].sent, []);
  ws[1].receive(event);
  assert.deepEqual(ws[1].sent, [{ envelope_id: "one", payload: {} }]);
  ws[1].receive({ ...event, envelope_id: "two" });
  await failed.promise;
  await b.stop();
  assert.equal(ws[1].sent.length, 1);
});
