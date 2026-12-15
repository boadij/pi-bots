import { matchesBotOwner } from "../core/bot-ownership.ts";
import { ConfigError, object } from "../core/model.ts";
import type { SessionRuntime } from "../core/session.ts";
import { DiscordAccounts, type DiscordVerify } from "./accounts.ts";
import { DiscordClient, DiscordError } from "./discord.ts";
import { isDiscordSnowflake } from "./model.ts";
import type { DiscordControls, DiscordLifecycle, Participant } from "./settings.ts";

export const discordVerify: DiscordVerify = async (token, current, signal = new AbortController().signal) => {
  const client = new DiscordClient(token);
  const fence = () => { if (!current()) throw new DiscordError(); };
  const user = await client.request("GET", "/users/@me", { signal, fence });
  if (!object(user) || !isDiscordSnowflake(user.id) || user.bot !== true) throw new DiscordError();
  client.identify(user.id);
  const application = await client.request("GET", "/applications/@me", { signal, fence });
  return { user, application };
};

export function discordControls(b: SessionRuntime, signal: AbortSignal, lifecycle: DiscordLifecycle): DiscordControls {
  const accounts = new DiscordAccounts(b.coordinator.agentDir());
  const check = (current: () => boolean) => {
    if (!current() || !b.coordinator.bound(b) || b.blocked || signal.aborted) throw new DiscordError();
  };
  return {
    ...lifecycle,
    verify: () => discordVerify,
    get: (s, path) => accounts.connect(s, (token, current) => new DiscordClient(token, s.botId)
      .request("GET", path, { signal, fence: () => check(current) }), signal),
    avatar: (s, avatar) => accounts.connect(s, async (token, current) => {
      const fence = () => {
        check(current);
        const config = b.state?.discord?.config;
        if (!config || config.botId !== s.botId || config.credentialGeneration !== s.generation || config.policyRevision !== s.configuration.revision ||
            !matchesBotOwner(s.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: config.assignmentId })) throw new DiscordError();
      };
      try {
        await new DiscordClient(token, s.botId).request("PATCH", "/users/@me", { signal, fence, body: { avatar } });
      } catch (error) {
        throw new ConfigError(error instanceof DiscordError && error.uncertain ? "Check the Discord profile before retrying; the avatar may have changed." :
          "Avatar update failed. Check bot credentials and permissions.");
      }
    }, signal),
    challenge: (s, code) => accounts.connect(s, async (token, current) => {
      const fence = () => {
        check(current);
        const binding = b.state?.discord;
        if (s.lock || (s.reservation && (!binding || binding.active || binding.config.botId !== s.botId ||
            !matchesBotOwner(s.reservation, { sessionId: b.id, sessionFile: b.file, assignmentId: binding.config.assignmentId })))) {
          throw new ConfigError("Pause the Discord bot before pairing.");
        }
      };
      fence();
      let markReady!: (ok: boolean) => void;
      let complete!: (user?: Participant) => void;
      const ready = new Promise<boolean>(resolve => { markReady = resolve; });
      const result = new Promise<Participant | undefined>(resolve => { complete = resolve; });
      const fail = () => { markReady(false); complete(); };
      let verified = false;
      const gateway = await new DiscordClient(token, s.botId).gateway({
        signal, fence, content: false, failed: fail, closed: fail,
        dispatch({ t, d }) {
          if (!object(d)) return;
          if (t === "READY") {
            verified = object(d.user) && d.user.bot === true && d.user.id === s.botId && object(d.application) && d.application.id === s.applicationId;
            if (!verified) fail();
            else markReady(true);
          } else if (verified && t === "MESSAGE_CREATE" && d.type === 0 && !d.guild_id && !d.webhook_id && d.content === code &&
              isDiscordSnowflake(d.channel_id) && object(d.author) && !d.author.bot && !d.author.system && isDiscordSnowflake(d.author.id) &&
              d.author.id !== s.botId && typeof d.author.username === "string") {
            complete({ id: d.author.id, name: d.author.username, dmId: d.channel_id });
          }
        },
      });
      const starting = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      starting.addEventListener("abort", fail, { once: true });
      try {
        if (starting.aborted || !await ready) throw new ConfigError("Could not establish Discord pairing. Check Gateway access and retry.");
        fence();
      } catch (error) {
        await gateway.stop();
        throw error;
      } finally { starting.removeEventListener("abort", fail); }
      return {
        close: () => gateway.stop(),
        async receive(cancel: AbortSignal) {
          cancel.throwIfAborted();
          cancel.addEventListener("abort", fail, { once: true });
          try {
            const user = await result;
            cancel.throwIfAborted();
            fence();
            if (!user) throw new ConfigError("Discord pairing interrupted. Try again.");
            return user;
          } finally { cancel.removeEventListener("abort", fail); }
        },
      };
    }, signal),
  };
}
