import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import https from "node:https";
import { test, type TestContext } from "node:test";
import { DiscordClient, DiscordError } from "../extensions/discord/discord.ts";

const path = "/channels/111/messages";
const authority = { signal: new AbortController().signal, fence() {} };
const notSent = (error: unknown) => error instanceof DiscordError && !error.uncertain;

function transport(t: TestContext) {
  const writes: { path: string; headers: Record<string, string>; bytes?: Buffer }[] = [];
  const connections: ReturnType<typeof connect>[] = [];
  const events = new EventEmitter();
  function connect(options: https.RequestOptions, respond: (response: EventEmitter) => void) {
    const socket = new EventEmitter();
    const request = Object.assign(new EventEmitter(), {
      destroy() {},
      end(bytes?: Buffer) {
        writes.push({ path: String(options.path), headers: options.headers as Record<string, string>, bytes });
      },
    });
    options.signal?.addEventListener("abort", () => request.emit("error", new Error("aborted")));
    return {
      request,
      ready() {
        request.emit("socket", socket);
        socket.emit("secureConnect");
      },
      reply(statusCode: number, headers = {}, body = {}) {
        const response = Object.assign(new EventEmitter(), { headers, statusCode });
        respond(response);
        response.emit("data", Buffer.from(JSON.stringify(body)));
        response.emit("end");
      },
    };
  }
  t.mock.method(https, "request", (options: https.RequestOptions, respond: (response: EventEmitter) => void) => {
    const connection = connect(options, respond);
    connections.push(connection);
    events.emit("connected");
    return connection.request;
  });
  return { writes, connections, events };
}

test("Discord fences at TLS readiness, cancels queued work and never repeats ambiguous writes", async t => {
  const { connections, writes } = transport(t);
  const client = new DiscordClient("fixture", "1");
  let stale = false;
  const pending = client.request("POST", path, { ...authority, fence() { if (stale) throw new Error("stale"); } });
  const cancel = new AbortController();
  const queued = client.request("POST", path, { ...authority, signal: cancel.signal });
  cancel.abort();
  await assert.rejects(queued, notSent);
  stale = true;
  connections[0].ready();
  await assert.rejects(pending, notSent);
  assert.equal(writes.length, 0);
  const prepared = { bytes: Buffer.from("exact"), contentType: "multipart/form-data; boundary=example" };
  const send = client.request("POST", path, { ...authority, prepared });
  connections[1].ready();
  assert.deepEqual(writes[0].bytes, prepared.bytes);
  connections[1].request.emit("error", new Error("lost"));
  await assert.rejects(send, { uncertain: true });
  assert.equal(connections.length, 2);
});

test("Discord carries first bucket reset across identity verification and rotation, separating major resources", async t => {
  const { connections, writes } = transport(t);
  const setup = new DiscordClient("import");
  const first = setup.request("POST", path, authority);
  connections[0].ready();
  connections[0].reply(200, { "x-ratelimit-bucket": "messages", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "60" });
  await first;
  setup.identify("2");
  const runtime = new DiscordClient("replacement", "2");
  const cancel = new AbortController();
  const waiting = runtime.request("POST", path, { ...authority, signal: cancel.signal });
  const other = runtime.request("POST", "/channels/222/messages", authority);
  connections[1].ready();
  connections[1].reply(200);
  await other;
  cancel.abort();
  await assert.rejects(waiting, notSent);
  assert.equal(connections.length, 2);
  assert.equal(writes[1].path, "/api/v10/channels/222/messages");
});

test("Discord keeps an active channel turn when another channel discovers the bucket", async t => {
  const { connections, events, writes } = transport(t);
  const client = new DiscordClient("discovery", "4");
  const first = client.request("POST", path, authority);
  connections[0].ready();
  const other = client.request("POST", "/channels/222/messages", authority);
  connections[1].ready();
  connections[1].reply(200, { "x-ratelimit-bucket": "messages" });
  await other;

  const resumed = once(events, "connected");
  const queued = client.request("POST", path, authority);
  connections[2]?.ready();
  assert.equal(writes.length, 2);
  connections[0].reply(200, { "x-ratelimit-bucket": "messages" });
  await first;
  await resumed;
  connections[2].ready();
  connections[2].reply(200);
  await queued;
  assert.equal(writes.length, 3);
});

test("Discord retries only definite 429 under fresh authority; callbacks bypass global waits without credentials", async t => {
  const { connections, writes, events } = transport(t);
  const client = new DiscordClient("limited", "3");
  const abort = new AbortController();
  const blocked = client.request("POST", path, { ...authority, signal: abort.signal });
  connections[0].ready();
  connections[0].reply(429, { "retry-after": "60", "x-ratelimit-global": "true" });
  await Promise.resolve();
  const ordinary = client.request("GET", "/users/@me", { ...authority, signal: abort.signal });
  let checked = 0;
  const callback = client.request("POST", "/interactions/1/secret/callback", {
    ...authority, body: { type: 6 }, fence() { if (++checked > 1) throw new Error("revoked"); },
  });
  connections[1].ready();
  assert.equal(writes[1].headers.Authorization, undefined);
  const retry = once(events, "connected");
  connections[1].reply(429, {}, { retry_after: 0.001 });
  await retry;
  connections[2].ready();
  await assert.rejects(callback, notSent);
  assert.equal(checked, 2);
  abort.abort();
  await assert.rejects(ordinary, notSent);
  await assert.rejects(blocked, notSent);
  assert.equal(writes.length, 2);
});
