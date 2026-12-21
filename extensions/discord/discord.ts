import { createHash } from "node:crypto";
import { once } from "node:events";
import https from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { isValidObservedName } from "../core/display-name.ts";
import { object } from "../core/model.ts";

export class DiscordError extends Error {
  readonly uncertain: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(uncertain = false, status?: number, retryAfterMs?: number) {
    super(uncertain ? "Discord request outcome unknown." : status ?
      `Discord rejected the request (HTTP ${status}).` : "Discord request not submitted.");
    this.uncertain = uncertain;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

type Authority = { signal: AbortSignal; fence(): void };
type RequestOptions = Authority & { body?: unknown; prepared?: { bytes: Buffer; contentType: string }; throwRateLimited?: boolean };
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Reply = { status: number; headers: IncomingHttpHeaders; data: unknown };

function retryAfterMs(reply: Reply) {
  if (reply.status !== 429) return undefined;
  const data = object(reply.data) ? reply.data : {};
  const seconds = Math.max(Number(reply.headers["retry-after"]) || 0, Number(data.retry_after) || 0);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : undefined;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// A bucket hash excludes its major resource. Before discovery serialize on the
// normalized route; after discovery carry its reset across the hash transition.
function route(method: Method, path: string) {
  const [, resource, id, secret] = path.split("?", 1)[0].split("/");
  const interaction = resource === "interactions" || resource === "webhooks";
  const major = interaction ? digest(id + "/" + secret) :
    resource === "channels" || resource === "guilds" ? resource + "/" + id : "-";
  const name = interaction ? resource : path.split("?", 1)[0]
    .replace(/\/\d+(?=\/|$)/g, "/:id").replace(/\/reactions\/[^/]+/, "/reactions/:emoji");
  return { key: method + ":" + name, major, interaction };
}

type Route = ReturnType<typeof route>;

class Limits {
  readonly hashes = new Map<string, string>();
  readonly resets = new Map<string, number>();
  readonly active = new Map<Route, AbortController>();
  global = 0;

  bucket(r: Route) {
    return (this.hashes.get(r.key) ?? r.key) + ":" + r.major;
  }

  // Another major resource can discover a hash while a turn is in flight.
  busy(r: Route) {
    const key = this.bucket(r);
    for (const [other, turn] of this.active) {
      if (other !== r && this.bucket(other) === key) return turn;
    }
  }

  wait(r: Route) {
    return Math.max(r.interaction ? 0 : this.global, this.resets.get(this.bucket(r)) ?? 0) - Date.now();
  }

  observe(r: Route, { headers, data, status }: Reply) {
    const hash = headers["x-ratelimit-bucket"];
    if (typeof hash === "string") this.hashes.set(r.key, hash);
    const failure = status === 429 && typeof data === "object" && data ? data as Record<string, unknown> : {};
    const retry = status === 429 ? Math.max(Number(headers["retry-after"]) || 0, Number(failure.retry_after) || 0) : 0;
    const reset = headers["x-ratelimit-remaining"] === "0" ? Number(headers["x-ratelimit-reset-after"]) || 0 : 0;
    const seconds = Math.max(reset, retry);
    if (!(seconds > 0) || !Number.isFinite(seconds)) return false;
    const until = Date.now() + Math.ceil(seconds * 1000);
    if (!r.interaction && (headers["x-ratelimit-global"] === "true" || failure.global === true)) {
      this.global = Math.max(this.global, until);
    }
    const key = this.bucket(r);
    for (const [k, end] of this.resets) if (end <= Date.now()) this.resets.delete(k);
    this.resets.set(key, Math.max(until, this.resets.get(key) ?? 0));
    return true;
  }
}

// Identity imports start under a token digest. Link to the verified bot before
// any setup, runtime or rotation can bypass known limits for that identity.
const bots = new Map<string, Limits>();
const credentials = new Map<string, { limits: Limits; id?: string }>();

// fetch can queue internally after the last authority check. Never flush a
// header or body before TLS is ready. A private connection cannot be replayed
// by a pool, and nothing asynchronous separates the final check from end().
function submit(token: string | undefined, method: Method, path: string, options: RequestOptions,
  current: () => boolean): Promise<Reply | undefined> {
  const { prepared, body, fence } = options;
  const bytes = prepared?.bytes ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]);
  return new Promise((resolve, reject) => {
    let sent = false;
    const fail = () => reject(new DiscordError(sent));
    const req = https.request({ hostname: "discord.com", method, path: "/api/v10" + path, agent: false, signal,
      headers: { "User-Agent": "DiscordBot (https://github.com/boadij/pi-bots, 1)",
        ...(token ? { Authorization: "Bot " + token } : {}),
        ...(bytes ? { "Content-Type": prepared?.contentType ?? "application/json", "Content-Length": bytes.length } : {}),
      },
    }, res => {
      const chunks: Buffer[] = [];
      res.on("error", fail);
      res.on("data", chunk => chunks.push(chunk));
      res.once("end", () => {
        const status = res.statusCode ?? 0;
        let data: unknown;
        try { if (chunks.length) data = JSON.parse(Buffer.concat(chunks).toString()); }
        catch { if (status < 400) return fail(); }
        resolve({ status, headers: res.headers, data });
      });
    });
    req.on("error", fail);
    req.once("socket", socket => socket.once("secureConnect", () => {
      try {
        if (!current()) {
          resolve(undefined);
          req.destroy();
          return;
        }
        fence();
        signal.throwIfAborted();
        if (req.destroyed) throw new DiscordError();
        sent = true;
        req.end(bytes);
      } catch {
        fail();
        req.destroy();
      }
    }));
  });
}

export function discordMemberNick(member: unknown, botId: string | undefined): string | null | undefined {
  if (!object(member) || !Object.prototype.hasOwnProperty.call(member, "nick") || !isValidObservedName(member.nick)) return undefined;
  if (botId !== undefined && (!object(member.user) || member.user.id !== botId)) return undefined;
  return member.nick;
}

export class DiscordClient {
  readonly #token: string;
  readonly #account: { limits: Limits; id?: string };

  constructor(token: string, botId?: string) {
    this.#token = token;
    const key = digest(token);
    this.#account = credentials.get(key) ?? { limits: new Limits() };
    credentials.set(key, this.#account);
    if (botId) this.identify(botId);
  }

  identify(botId: string) {
    const account = this.#account;
    if (!botId || (account.id && account.id !== botId)) throw new DiscordError();
    account.id = botId;
    const limits = bots.get(botId);
    if (!limits) bots.set(botId, account.limits);
    else if (account.limits !== limits) {
      limits.global = Math.max(limits.global, account.limits.global);
      for (const [route, hash] of account.limits.hashes) limits.hashes.set(route, hash);
      for (const [key, until] of account.limits.resets) limits.resets.set(key, Math.max(limits.resets.get(key) ?? 0, until));
      account.limits = limits;
    }
  }

  async request(method: Method, path: string, options: RequestOptions): Promise<unknown> {
    const r = route(method, path);
    const { signal } = options;
    try {
      for (;;) {
        signal.throwIfAborted();
        const limits = this.#account.limits;
        const wait = limits.wait(r);
        if (wait > 0) {
          await delay(Math.min(wait, 2_147_483_647), undefined, { signal });
          continue;
        }
        const busy = limits.busy(r);
        if (busy) {
          await once(busy.signal, "abort", { signal });
          continue;
        }
        const turn = new AbortController();
        limits.active.set(r, turn);
        try {
          const reply = await submit(r.interaction ? undefined : this.#token, method, path, options,
            () => limits === this.#account.limits && !limits.busy(r) && limits.wait(r) <= 0);
          if (!reply) continue;
          const limited = this.#account.limits.observe(r, reply);
          const { status } = reply;
          if (status === 429 && options.throwRateLimited) throw new DiscordError(false, 429, retryAfterMs(reply));
          if (status === 429 && limited) continue;
          if (status >= 200 && status < 300) return reply.data;
          throw new DiscordError(status < 400 || status === 408 || status >= 500, status);
        } finally {
          limits.active.delete(r);
          turn.abort();
        }
      }
    } catch (error) {
      throw error instanceof DiscordError ? error : new DiscordError();
    }
  }

  async gateway(options: GatewayOptions): Promise<DiscordGateway> {
    const info = await this.request("GET", "/gateway/bot", options) as {
      url: string; shards: number; session_start_limit: { remaining: number; max_concurrency: number };
    } | undefined;
    if (!info || info.url !== "wss://gateway.discord.gg" || info.shards !== 1 ||
      !(info.session_start_limit?.remaining > 0) || !(info.session_start_limit.max_concurrency > 0)) {
      throw new DiscordError();
    }
    options.fence();
    options.signal.throwIfAborted();
    // Guilds, guild/direct messages and their reactions; optional Message Content.
    const intents = 1 | (1 << 9) | (1 << 10) | (1 << 12) | (1 << 13) | (options.content ? 1 << 15 : 0);
    const control = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(new URL("./gateway.mjs", import.meta.url), {
      workerData: { intents, token: this.#token, gatewayInformation: info, control },
    });
    return manage(worker, control, options);
  }
}

export type DiscordDispatch = { t: string; s: number; d: unknown; sessionId: string };
type GatewayOptions = Authority & {
  content: boolean;
  dispatch(event: DiscordDispatch): void;
  closed(code: number): void;
  failed(): void;
};
export type DiscordGateway = {
  stop(): Promise<void>;
  presence(state: "online" | "working" | "idle"): void;
};

// ponytail: Gateway recovery is runtime-local; accepted records
// survive restart, but offline event coverage is not guaranteed.
function manage(worker: Worker, control: Int32Array, options: GatewayOptions): DiscordGateway {
  let stopped: Promise<void> | undefined;
  let ready = false;
  let nextPresence = 0;
  let deferred: NodeJS.Timeout | undefined;
  function stop() {
    Atomics.store(control, 0, 1);
    clearTimeout(deferred);
    options.signal.removeEventListener("abort", stop);
    return stopped ??= worker.terminate().then(() => {});
  }
  function fail() {
    if (stopped) return;
    void stop();
    options.failed();
  }
  options.signal.addEventListener("abort", stop, { once: true });
  worker.on("error", fail);
  worker.on("exit", fail);
  worker.on("messageerror", fail);
  worker.on("message", message => {
    Atomics.sub(control, 1, 1);
    if (stopped) return;
    try {
      if (Atomics.load(control, 0) || message.failed) return fail();
      options.fence();
      if (options.signal.aborted) return;
      if (message.authorize) {
        worker.postMessage({ authorize: true });
      } else if (typeof message.code === "number") {
        clearTimeout(deferred);
        ready = false;
        options.closed(message.code);
      } else {
        const { event, sessionId } = message;
        if (!event || !Number.isSafeInteger(event.s) || typeof event.t !== "string" ||
          typeof sessionId !== "string" || !sessionId) return fail();
        if (event.t === "READY" || event.t === "RESUMED") ready = true;
        options.dispatch({ t: event.t, s: event.s, d: event.d, sessionId });
      }
    } catch { fail(); }
  });
  return {
    stop,
    presence(state) {
      if (stopped || !ready) return;
      // Coalesce rapid lifecycle changes within Discord’s five updates per 20 seconds.
      clearTimeout(deferred);
      const wait = nextPresence - Date.now();
      if (wait > 0) {
        deferred = setTimeout(() => this.presence(state), wait);
        return;
      }
      nextPresence = Date.now() + 4_100;
      try {
        options.fence();
        worker.postMessage({ presence: {
          status: state === "idle" ? "idle" : "online", since: null, afk: false,
          activities: state === "working" ? [{ type: 0, name: "Working in Pi" }] : [],
        } });
      } catch { fail(); }
    },
  };
}
