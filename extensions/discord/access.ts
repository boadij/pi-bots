import { object } from "../core/model.ts";
import { isDiscordSnowflake, type DiscordConfig, type DiscordGrant } from "./model.ts";

type Get = (path: string) => Promise<unknown>;
export type DiscordConversation = {
  channelId: string;
  guildId?: string;
  type: 0 | 1 | 4 | 5 | 10 | 11 | 12 | 15 | 16;
  name?: string;
  parentId?: string;
  recipientId?: string;
  archived?: boolean;
  locked?: boolean;
};
export type DiscordAccess = DiscordGrant & {
  recipientId?: string;
  publicParentId?: string;
  canSend: boolean;
  canReadHistory: boolean;
  canAttach: boolean;
  canReact: boolean;
};

// Guild list responses may omit guild_id. Never infer it from a local grant.
export function discordConversation(raw: unknown, listedGuild?: string): DiscordConversation | undefined {
  if (!object(raw) || !isDiscordSnowflake(raw.id)) return;
  const { id: channelId, type, name, parent_id: parentId } = raw;
  if (type === 1) {
    if (listedGuild !== undefined || raw.guild_id !== undefined || parentId != null ||
      !Array.isArray(raw.recipients) || raw.recipients.length !== 1) return;
    const recipient = raw.recipients[0];
    if (!object(recipient) || !isDiscordSnowflake(recipient.id)) return;
    return { channelId, type, recipientId: recipient.id };
  }
  const guildId = raw.guild_id === undefined ? listedGuild : raw.guild_id;
  if (!isDiscordSnowflake(guildId) || (listedGuild !== undefined && guildId !== listedGuild) ||
    typeof name !== "string" || !name || (parentId != null && (!isDiscordSnowflake(parentId) || parentId === channelId))) return;
  if (type === 10 || type === 11 || type === 12) {
    const meta = raw.thread_metadata;
    if (!parentId || !object(meta) || typeof meta.archived !== "boolean" || typeof meta.locked !== "boolean") return;
    return { channelId, guildId, type, name, parentId, archived: meta.archived, locked: meta.locked };
  }
  if (type === 0 || type === 5 || type === 15 || type === 16 || (type === 4 && parentId == null)) {
    return { channelId, guildId, type, name, ...(parentId && { parentId }) };
  }
}

// Each call uses fresh, bot-authenticated GETs. Caller fences lifecycle and checks actor and write policy.
export async function discordAccess(get: Get, config: Pick<DiscordConfig, "botId" | "channels">,
  channelId: string): Promise<DiscordAccess | undefined> {
  const { botId, channels } = config;
  if (!isDiscordSnowflake(channelId) || !isDiscordSnowflake(botId)) return;
  const raw = await get("/channels/" + channelId);
  const channel = discordConversation(raw);
  if (!channel || channel.channelId !== channelId || channel.type === 4) return;
  const { guildId, type, recipientId, parentId } = channel;
  const publicParentId = type === 10 || type === 11 ? parentId : undefined;
  const grant = channels.find(c => c.channelId === channelId) ?? channels.find(c => c.channelId === publicParentId);
  if (!grant || grant.guildId !== guildId) return;
  const mode = grant.mode;
  if (!guildId) {
    if (!recipientId || recipientId === botId) return;
    return { channelId, recipientId, mode, canSend: true, canReadHistory: true, canAttach: true, canReact: true };
  }
  const thread = type === 10 || type === 11 || type === 12;
  if (thread) {
    const parent = discordConversation(await get("/channels/" + parentId));
    if (!parent || parent.channelId !== parentId || parent.guildId !== guildId ||
      !(type === 10 ? parent.type === 5 : parent.type === 0 || (type === 11 && (parent.type === 15 || parent.type === 16)))) return;
    if (type === 12) {
      const member = await get("/channels/" + channelId + "/thread-members/" + botId);
      if (!object(member) || member.id !== channelId || member.user_id !== botId) return;
    }
  }
  // Discord resolves role/member overwrites (parent overwrites for threads), but does not
  // apply implicit masking to bots. Never substitute guild-wide or interaction permissions.
  const result = await get("/channels/" + channelId + "/permissions/member/" + botId);
  if (!object(result) || typeof result.permissions !== "string" || !/^[1-9]\d*$/.test(result.permissions)) return;
  const bits = BigInt(result.permissions);
  const has = (bit: bigint) => (bits & (1n << bit)) !== 0n;
  if (!has(10n)) return; // VIEW_CHANNEL
  const messages = type !== 15 && type !== 16; // Forum/media parents hold threads, not messages.
  const canReadHistory = messages && has(16n);
  const canSend = messages && (thread ? has(38n) && (!channel.locked || (!channel.archived && has(34n))) : has(11n));
  return { channelId, guildId, mode, ...(publicParentId && { publicParentId }), canReadHistory, canSend,
    canAttach: canSend && has(15n), canReact: canReadHistory && !channel.archived && has(6n) };
}
