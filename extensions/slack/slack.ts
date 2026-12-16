import { createHash } from "node:crypto";
import https from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { LogLevel, SocketModeClient } from "@slack/socket-mode";

export type SlackAuthority = { signal: AbortSignal; fence(): void };
type Body = Record<string, unknown>;
type Options = SlackAuthority & {
  body?: Body;
  prepared?: { bytes: Buffer; contentType: string };
  beforeSubmit?(): Promise<void>;
  onScopes?(scopes: string[]): void;
};
export type SlackEnvelope = { type: string; envelope_id: string; body: Body; ack(): Promise<void> };
export type SlackSocket = { stop(): Promise<void> };
type SocketOptions = SlackAuthority & {
  appId: string;
  dispatch(event: SlackEnvelope): void | Promise<void>;
  failed(): void;
};

export class SlackError extends Error {
  readonly uncertain: boolean;
  readonly code?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
  constructor(uncertain = false, code?: string, status?: number, retryAfterMs?: number) {
    super(uncertain ? "Slack request outcome unknown." : code ? `Slack rejected the request (${code}).` : "Slack request failed.");
    this.uncertain = uncertain;
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function oauthScopes(header: string | string[] | undefined) {
  if (typeof header !== "string" || header.length > 4096) return [];
  const scopes = header.split(",").map(scope => scope.trim());
  return scopes.every(scope => scope.length <= 128 && /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)*$/.test(scope)) ? scopes : [];
}

function prepare(method: string, { body = {}, prepared }: Options) {
  if (!/^[a-zA-Z]+(?:\.[a-zA-Z]+)+$/.test(method)) throw new SlackError();
  const path = "/api/" + method;
  const get = method.endsWith(".info") || method.endsWith(".list");
  if (get || method === "files.getUploadURLExternal") {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) if (value !== undefined) form.set(key, String(value));
    if (get) return { path: path + "?" + form, read: true };
    return { path, bytes: Buffer.from(form.toString()), contentType: "application/x-www-form-urlencoded" };
  }
  return { path, read: method === "auth.test" || method === "apps.connections.open",
    bytes: prepared ? Buffer.from(prepared.bytes) : Buffer.from(JSON.stringify(body)),
    contentType: prepared?.contentType ?? "application/json; charset=utf-8" };
}

// A definitive rate rejection is surfaced to the caller, not automatically replayed.
// Share its cooldown across clients for this workspace/app (or provisioning manager).
const cooldowns = new Map<string, number>();
function submit(token: string, key: string, request: ReturnType<typeof prepare>, options: Options): Promise<Body | undefined> {
  const { path, bytes, contentType, read } = request;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]);
  return new Promise((resolve, reject) => {
    let sent = false;
    const fail = () => reject(new SlackError(sent && !read));
    const req = https.request({ hostname: "slack.com", path, method: bytes ? "POST" : "GET", agent: false, signal,
      headers: { Authorization: "Bearer " + token,
        ...(bytes ? { "Content-Type": contentType, "Content-Length": bytes.length } : {}) },
    }, res => {
      const status = res.statusCode ?? 0;
      res.on("error", fail);
      function limited() {
        const seconds = Number(res.headers["retry-after"]);
        const ms = Number.isSafeInteger(seconds) && seconds > 0 && seconds < 1e9 ? seconds * 1000 : 1000;
        cooldowns.set(key, Math.max(cooldowns.get(key) ?? 0, Date.now() + ms));
        reject(new SlackError(false, "ratelimited", status, ms));
        req.destroy();
      }
      if (status === 429) return limited();
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", chunk => {
        if ((size += chunk.length) > 2 * 1024 * 1024) {
          fail();
          req.destroy();
        } else chunks.push(chunk);
      });
      res.once("end", () => {
        if (!res.complete) return fail();
        if (status !== 200) return reject(new SlackError(!read && (status < 400 || status === 408 || status >= 500), undefined, status));
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          if (data?.ok === true) {
            options.onScopes?.(oauthScopes(res.headers["x-oauth-scopes"]));
            return resolve(data);
          }
          if (data?.ok !== false || typeof data.error !== "string" || !/^[a-z][a-z0-9_]{0,79}$/.test(data.error)) return fail();
          if (data.error === "ratelimited" || data.error === "rate_limited") return limited();
          // Slack explicitly allows partial success for internal_error and fatal_error.
          const ambiguous = ["internal_error", "fatal_error", "request_timeout", "service_unavailable"].includes(data.error);
          reject(new SlackError(!read && ambiguous, data.error, status));
        } catch { fail(); }
      });
    });
    req.on("error", fail);
    // As with Discord, do not flush even the headers until TLS and the final
    // synchronous authority check. Never queue a write behind a pooled socket.
    req.once("socket", socket => socket.once("secureConnect", () => {
      try {
        if ((cooldowns.get(key) ?? 0) > Date.now()) {
          resolve(undefined);
          req.destroy();
          return;
        }
        options.fence();
        signal.throwIfAborted();
        if (req.destroyed) throw new SlackError();
        sent = true;
        req.end(bytes);
      } catch {
        fail();
        req.destroy();
      }
    }));
  });
}

export class SlackClient {
  readonly #token: string;
  readonly #identity: string;
  constructor(token: string, identity?: string) {
    this.#token = token;
    this.#identity = identity ?? createHash("sha256").update(token).digest("hex");
  }

  async request(method: string, options: Options): Promise<Body> {
    try {
      const request = prepare(method, options);
      const key = this.#identity + ":" + method;
      for (;;) {
        options.signal.throwIfAborted();
        const wait = (cooldowns.get(key) ?? 0) - Date.now();
        if (wait > 0) {
          await delay(Math.min(wait, 2_147_483_647), undefined, { signal: options.signal });
          continue;
        }
        cooldowns.delete(key);
        // Reverify after every cooldown, including a new limit observed during TLS.
        // submit still fences local authority synchronously before flushing bytes.
        if (options.beforeSubmit) await options.beforeSubmit();
        const result = await submit(this.#token, key, request, options);
        if (result) return result;
      }
    } catch (error) {
      throw error instanceof SlackError ? error : new SlackError();
    }
  }

  async socket(options: SocketOptions): Promise<SlackSocket> {
    if (!this.#token || !options.appId) throw new SlackError();
    const controller = new AbortController();
    const signal = controller.signal;
    function fence() {
      options.fence();
      options.signal.throwIfAborted();
      signal.throwIfAborted();
    }
    const silent = () => {};
    const client = new SocketModeClient({ appToken: this.#token, autoReconnectEnabled: false,
      logger: { debug: silent, info: silent, warn: silent, error: silent, setLevel: silent, setName: silent, getLevel: () => LogLevel.ERROR },
      clientOptions: { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, fetch: async () => {
        const { url } = await this.request("apps.connections.open", { signal, fence });
        if (typeof url !== "string") throw new SlackError();
        const u = new URL(url);
        if (u.protocol !== "wss:" || !["wss-primary.slack.com", "wss-backup.slack.com", "wss.slack.com"].includes(u.hostname) ||
          u.username || u.password || u.port || u.hash) throw new SlackError();
        fence();
        return Response.json({ ok: true, url: u.href });
      } },
    });
    let hello = false;
    let ready = false;
    let pending = 0;
    let stopped: Promise<void> | undefined;
    function stop() {
      options.signal.removeEventListener("abort", stop);
      controller.abort();
      return stopped ??= client.disconnect();
    }
    function fail() {
      if (signal.aborted) return;
      void stop();
      if (ready) options.failed();
    }
    client.on("error", fail);
    client.on("disconnected", fail);
    client.on("ws_message", (data, binary) => {
      if (signal.aborted || hello) return;
      try {
        const message = JSON.parse(data);
        if (binary || message.type !== "hello" || message.connection_info?.app_id !== options.appId) return fail();
        hello = true;
      } catch { fail(); }
    });
    client.on("slack_event", async ({ type, envelope_id, body, ack }: SlackEnvelope) => {
      if (signal.aborted) return;
      ++pending;
      let active = true;
      try {
        fence();
        if (!ready || pending > 64 || typeof type !== "string" || type.length > 64 || typeof envelope_id !== "string" || !envelope_id ||
          envelope_id.length > 128 || !body || typeof body !== "object" || Buffer.byteLength(JSON.stringify(body)) > 512 * 1024) return fail();
        await options.dispatch({ type, envelope_id, body, async ack() {
          if (!active || signal.aborted) throw new SlackError();
          active = false;
          try { fence(); await ack(); } catch { throw new SlackError(); }
        } });
      } catch { fail(); }
      finally { active = false; --pending; }
    });
    const timeout = setTimeout(fail, 35_000);
    try {
      fence();
      options.signal.addEventListener("abort", stop, { once: true });
      await client.start();
      fence();
      if (!hello) throw new SlackError();
      ready = true;
      return { stop };
    } catch {
      await stop();
      throw new SlackError();
    } finally { clearTimeout(timeout); }
  }
}
