import { digest, hash, nonempty, object, validFileArtifact } from "../core/model.ts";
import {
  discordButtonId, isDiscordSnowflake, validDiscordButtons,
  type DiscordMessageTarget, type DiscordReference, type DiscordReply,
} from "./model.ts";

export type DiscordIncomingFile = { id: string; name: string; size: number; url?: string };
export type DiscordMessage = {
  target: DiscordMessageTarget;
  guildId?: string;
  senderId: string;
  senderBot: boolean;
  addressed: boolean;
  body: string;
  attachments: DiscordIncomingFile[];
  reference?: DiscordReference;
  referenceBody?: string;
  referenceAttachments?: DiscordIncomingFile[];
};

// Signed CDN URLs are acquisition inputs only, never persisted metadata. Invalid
// sources still have a native identity for a terminal unavailable outcome.
function attachments(raw: unknown, channelId: string) {
  if (!Array.isArray(raw)) return;
  const files: DiscordIncomingFile[] = [];
  const ids = new Set<string>();
  for (const a of raw) {
    if (!object(a) || !isDiscordSnowflake(a.id) || ids.has(a.id) || !nonempty(a.filename) ||
      typeof a.size !== "number" || !Number.isSafeInteger(a.size) || a.size < 0) return;
    ids.add(a.id);
    const file: DiscordIncomingFile = { id: a.id, name: a.filename, size: a.size };
    const prefix = "https://cdn.discordapp.com/attachments/" + channelId + "/" + a.id + "/";
    if (nonempty(a.url) && a.url.startsWith(prefix) && !/[\s\\#\p{Cc}]/u.test(a.url)) {
      const path = a.url.slice(prefix.length).split("?")[0];
      if (path && !path.includes("/") && !/%2f|%5c/i.test(path) &&
        new URL(a.url).pathname.startsWith(new URL(prefix).pathname)) file.url = a.url;
    }
    files.push(file);
  }
  return files;
}

function user(value: unknown): value is { id: string; bot?: boolean } {
  return object(value) && isDiscordSnowflake(value.id) && (value.bot === undefined || typeof value.bot === "boolean");
}

function text(value: unknown): value is string {
  return typeof value === "string" && !/\p{Cs}/u.test(value);
}

// MESSAGE_CREATE only. Neither inherited mentions nor an unpinged reply
// establish a Message Content exception in a restricted guild.
export function normalizeDiscordMessage(raw: unknown, botId: string, messageContent: boolean): DiscordMessage | undefined {
  if (!isDiscordSnowflake(botId) || !object(raw) || (raw.type !== 0 && raw.type !== 19) || raw.webhook_id !== undefined ||
    !isDiscordSnowflake(raw.id) || !isDiscordSnowflake(raw.channel_id) || !user(raw.author) || raw.author.id === botId ||
    (raw.guild_id !== undefined && !isDiscordSnowflake(raw.guild_id)) || !Array.isArray(raw.mentions) ||
    !raw.mentions.every(user) || !text(raw.content)) return;
  const mentioned = raw.mentions.some(m => m.id === botId);
  if (raw.guild_id && !messageContent && !mentioned) return;
  const files = attachments(raw.attachments, raw.channel_id);
  if (!files) return;
  const result: DiscordMessage = {
    target: { botId, channelId: raw.channel_id, messageId: raw.id }, guildId: raw.guild_id,
    senderId: raw.author.id, senderBot: raw.author.bot === true, addressed: !raw.guild_id || mentioned,
    body: raw.content, attachments: files,
  };
  const ref = raw.message_reference;
  const snapshots = raw.message_snapshots;
  if (ref === undefined) {
    if (raw.type === 0 && snapshots === undefined && raw.referenced_message === undefined && (raw.content || files.length)) return result;
    return;
  }
  if (!object(ref) || !isDiscordSnowflake(ref.message_id) || ref.message_id === raw.id || !isDiscordSnowflake(ref.channel_id) ||
    (ref.guild_id !== undefined && !isDiscordSnowflake(ref.guild_id))) return;
  const reference: DiscordReference = {
    kind: ref.type === 1 ? "forward" : "reply", messageId: ref.message_id, channelId: ref.channel_id, guildId: ref.guild_id,
  };
  result.reference = reference;
  let context: unknown;
  if (ref.type === 1) {
    // Discord currently supports one snapshot. Never silently take the first of several.
    if (raw.type !== 0 || raw.referenced_message != null || !Array.isArray(snapshots) || snapshots.length !== 1 || !object(snapshots[0])) return;
    context = snapshots[0].message;
  } else {
    if ((ref.type !== undefined && ref.type !== 0) || raw.type !== 19 || snapshots !== undefined ||
      ref.channel_id !== raw.channel_id || (ref.guild_id !== undefined && ref.guild_id !== raw.guild_id) || (!raw.content && !files.length)) return;
    reference.guildId = raw.guild_id;
    context = raw.referenced_message;
    if (context == null) return result;
    if (!object(context) || !isDiscordSnowflake(context.id) || !isDiscordSnowflake(context.channel_id) || !user(context.author)) return;
    reference.senderId = context.author.id;
    if (context.author.id === botId && context.webhook_id === undefined) result.addressed = true;
  }
  if (!object(context) || !text(context.content) || (context.id !== undefined && context.id !== reference.messageId) ||
    (context.channel_id !== undefined && context.channel_id !== reference.channelId) ||
    (context.guild_id !== undefined && context.guild_id !== reference.guildId)) return;
  const contextual = attachments(context.attachments, ref.channel_id);
  if (!contextual) return;
  if (context.content || contextual.length || messageContent || !raw.guild_id || reference.senderId === botId) {
    result.referenceBody = context.content;
    reference.digest = digest(context.content);
    if (contextual.length) result.referenceAttachments = contextual;
  }
  if (raw.content || files.length || context.content || contextual.length) return result;
}

const requestLimit = 25 * 1024 * 1024;

// Encode once. The bytes measured here are the bytes to submit, even after a rate-limit wait.
export function prepareDiscordMessage(intent: DiscordReply, body: string, attachmentBytes?: Buffer, attachmentLimit = 20 * 1024 * 1024) {
  const { target, buttons, attachment } = intent;
  if (!isDiscordSnowflake(target.channelId) || !isDiscordSnowflake(target.botId) ||
    (target.messageId !== undefined && !isDiscordSnowflake(target.messageId))) throw new Error("Invalid Discord destination");
  if (intent.status !== "publishing" || !nonempty(intent.id) || !nonempty(intent.assignmentId) ||
    (!body.trim() && !attachment) || /\p{Cs}/u.test(body) || digest(body) !== intent.bodyDigest) {
    throw new Error("Expected exact Discord publication intent and valid Unicode body or file");
  }
  if (buttons !== undefined && !validDiscordButtons(buttons)) throw new Error("Invalid Discord button rows or labels");
  const files: { name: string; bytes: Buffer; type: string }[] = [];
  if (attachment) {
    const { artifact } = attachment;
    if (!attachmentBytes || !validFileArtifact(artifact) || artifact.size !== attachmentBytes.length || hash(attachmentBytes) !== artifact.digest) {
      throw new Error("Discord attachment does not match the authorized file");
    }
    files.push({ name: artifact.fileName, bytes: attachmentBytes, type: "application/octet-stream" });
  } else if (attachmentBytes !== undefined) throw new Error("Unexpected Discord attachment");
  const markdown = body.length > 2000;
  if (markdown) {
    const name = files[0]?.name === "response.md" ? "response-body.md" : "response.md";
    files.push({ name, bytes: Buffer.from(body), type: "text/markdown; charset=utf-8" });
  }
  if (!Number.isSafeInteger(attachmentLimit) || attachmentLimit <= 0 || files.some(file => file.bytes.length > attachmentLimit)) {
    throw new Error("File or generated Markdown exceeds Discord's attachment limit");
  }
  const nonce = digest(JSON.stringify([intent.assignmentId, intent.id])).slice(0, 25);
  const json = JSON.stringify({
    content: markdown ? "Complete response attached as Markdown." : body,
    allowed_mentions: { parse: [], replied_user: false }, nonce, enforce_nonce: true,
    message_reference: target.messageId === undefined ? undefined : {
      type: 0, message_id: target.messageId, channel_id: target.channelId, fail_if_not_exists: true,
    },
    components: buttons?.map((row, i) => ({ type: 1, components: row.map((label, j) => ({
      type: 2, style: 2, label, custom_id: discordButtonId(intent, i, j),
    })) })),
    attachments: files.length ? files.map(({ name }, id) => ({ id, filename: name })) : undefined,
  });
  if (!files.length) return { bytes: Buffer.from(json), contentType: "application/json", nonce };
  const boundary = "pi-" + digest(json);
  if (files.some(file => file.bytes.includes(boundary))) throw new Error("Discord multipart boundary conflicts with attachment data");
  const contentType = "multipart/form-data; boundary=" + boundary;
  const part = "--" + boundary + '\r\nContent-Disposition: form-data; name="';
  const parts: (string | Buffer)[] = [part + 'payload_json"\r\nContent-Type: application/json\r\n\r\n', json, "\r\n"];
  files.forEach(({ name, bytes, type }, i) => {
    parts.push(part + `files[${i}]"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`, bytes, "\r\n");
  });
  parts.push("--" + boundary + "--\r\n");
  const chunks = parts.map(part => typeof part === "string" ? Buffer.from(part) : part);
  if (chunks.reduce((size, chunk) => size + chunk.length, 0) > requestLimit) throw new Error("Encoded Discord message exceeds the 25 MiB request limit");
  return { bytes: Buffer.concat(chunks), contentType, nonce };
}
