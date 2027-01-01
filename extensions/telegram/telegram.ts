import { isDeepStrictEqual } from "node:util";
import timers from "node:timers/promises";
import {
  isMessageTarget, matchesTelegramStandaloneRoute, validTelegramDestination, type TelegramDestination,
  addedTelegramReactions, matchesTelegramReplyThread, telegramEventId, validTelegramFile, type TelegramFile, type TelegramIncoming, type TelegramTarget,
  type TelegramContext, type TelegramPeer, type TelegramObservation, type TelegramTopic, type TelegramReactionInput,
  type TelegramEmoji, type TelegramOrigin, type TelegramExternalReference, validExternalReference, type TelegramReferenceContext, type TelegramQuote, type TelegramMembershipEvent,
  type TelegramCallbackCandidate, type TelegramKeyboardMarkup, validTelegramCallbackId, validTelegramKeyboardMarkup,
  type TelegramGroupDetails, type TelegramChat, type TelegramProfile,
} from "./model.ts";
import { digest, onlyKeys, safeFileName, timestamp } from "../core/model.ts";

export type TelegramIdentity = Pick<TelegramProfile, "name" | "username" | "usernames"> & {
  botId: string;
  canJoinGroups: boolean;
  canReadAllGroupMessages: boolean;
  canManageBots: boolean;
  hasTopicsEnabled?: boolean;
  allowsUsersToCreateTopics?: boolean;
  hasTopicSidebar?: boolean;
};

type ErrorKind = "invalid_request" | "cancelled" | "credential" | "conflict" | "rate_limited" |
  "private_chat" | "topic_unavailable" | "rejected" | "unavailable" | "invalid_response" | "held";
export class TelegramError extends Error {
  readonly kind: ErrorKind;
  readonly definitive: boolean;
  readonly retryAfter?: number;

  constructor(kind: ErrorKind, definitive = false, retryAfter?: number) {
    super({
      invalid_request: "Invalid Telegram request", cancelled: "Telegram operation cancelled",
      credential: "Telegram credential rejected", conflict: "Telegram receiver or webhook conflict",
      rate_limited: "Telegram rate limit reached", rejected: "Telegram rejected the request",
      private_chat: "Telegram private chat unavailable", topic_unavailable: "Telegram private topic unavailable",
      unavailable: "Telegram API unavailable", invalid_response: "Unverified Telegram API response",
      held: "Telegram update held: required handling did not complete",
    }[kind]);
    this.name = "TelegramError";
    this.kind = kind;
    this.definitive = definitive;
    this.retryAfter = retryAfter;
  }
}

const MAX_ID = 2 ** 52 - 1;
export const inboundLimit = 20_000_000;
export const documentLimit = 50_000_000;
export const photoLimit = 10_000_000;
const MAX_RESPONSE = 8 * 1024 * 1024;
const MAX_ACK_AGE = 60_000;
const tokenPattern = /^([1-9]\d*):[A-Za-z0-9_-]+$/;
const usernamePattern = /^[A-Za-z0-9_]{1,32}$/;
const qualifiedSuffix = /^:[\p{L}\p{N}_-]/u;

type ObjectValue = Record<string, unknown>;
function invalid(): never { throw new TelegramError("invalid_response"); }
function object(v: unknown): ObjectValue {
  if (!v || typeof v !== "object" || Array.isArray(v)) invalid();
  return v as ObjectValue;
}
function array(v: unknown): unknown[] { return Array.isArray(v) ? v : invalid(); }
function integer(v: unknown, min = 1, max = MAX_ID): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : invalid();
}
// In Unicode mode a valid surrogate pair is a single code point and does not match.
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
function string(v: unknown): string { return typeof v === "string" && !unpairedSurrogate.test(v) ? v : invalid(); }
function boolean(v: unknown): boolean { return typeof v === "boolean" ? v : invalid(); }
function username(v: unknown): string {
  const name = string(v);
  return usernamePattern.test(name) ? name : invalid();
}
// Descriptive fields are optional; bound them without rejecting otherwise valid content.
function description(v: unknown): string | undefined {
  return typeof v === "string" && !unpairedSurrogate.test(v) && v.length <= 512 ? v : undefined;
}
function peer(v: ObjectValue, title?: unknown): TelegramPeer {
  const name = description(title ?? [description(v.first_name), description(v.last_name)].filter(Boolean).join(" ")) || undefined;
  const username = typeof v.username === "string" && usernamePattern.test(v.username) ? v.username : undefined;
  return { name, username };
}
function groupChat(v: ObjectValue, chatId: string): TelegramChat {
  if (String(integer(v.id, -MAX_ID, -1)) !== chatId || (v.type !== "group" && v.type !== "supergroup") ||
    (v.is_direct_messages !== undefined && boolean(v.is_direct_messages))) invalid();
  const isForum = v.is_forum === undefined ? undefined : boolean(v.is_forum);
  if (isForum && v.type !== "supergroup") invalid();
  return { ...peer(v, v.title), type: v.type, isForum: v.type === "supergroup" ? isForum : undefined };
}
function user(v: unknown) {
  const value = object(v);
  string(value.first_name);
  return { id: String(integer(value.id)), bot: boolean(value.is_bot), peer: peer(value) };
}
function locator(v: unknown, dateMin = 1) {
  const m = object(v);
  const chat = object(m.chat);
  const chatType = chat.type;
  if (chatType !== "private" && chatType !== "group" && chatType !== "supergroup" && chatType !== "channel") invalid();
  const chatId = integer(chat.id, -MAX_ID);
  if (chatId === 0 || (chatId > 0) !== (chatType === "private")) invalid();
  const topicId = m.message_thread_id === undefined ? undefined : integer(m.message_thread_id);
  if (topicId !== undefined && chatType !== "private" && chatType !== "supergroup") invalid();
  if (m.is_topic_message !== undefined && boolean(m.is_topic_message) && topicId === undefined) invalid();
  return { chatId: String(chatId), chatType: chatType as "private" | "group" | "supergroup" | "channel",
    messageId: integer(m.message_id, 0), topicId,
    triggeredAt: new Date(integer(m.date, dateMin, 8_640_000_000_000) * 1000).toISOString() };
}
function decimal(v: string, signed = false): boolean {
  return (signed ? /^-?[1-9]\d*$/ : /^[1-9]\d*$/).test(v) && Math.abs(Number(v)) <= MAX_ID;
}

async function readResponseBytes(response: Response, limit: number,
  consume: (chunk: Uint8Array, offset: number) => void, signal?: AbortSignal): Promise<number | undefined> {
  if (!response.body) invalid();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    let size = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return size;
      if (size + value.byteLength > limit) return undefined;
      consume(value, size);
      size += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function responseJson(response: Response): Promise<unknown> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  const size = await readResponseBytes(response, MAX_RESPONSE, chunk => { body += decoder.decode(chunk, { stream: true }); });
  if (size === undefined) invalid();
  return JSON.parse(body + decoder.decode()) as unknown;
}

export type TelegramAcquisition = { bytes: Buffer } |
  { reason: "too_large" | "protected" | "unavailable" | "transfer_failed"; retryAfter?: number };

async function download(response: Response, expected: number | undefined, signal: AbortSignal): Promise<TelegramAcquisition> {
  if (!response.body) invalid();
  const length = response.headers.get("content-length");
  if (length !== null) {
    const declared = /^\d+$/.test(length) ? Number(length) : NaN;
    if (declared > inboundLimit || Number.isNaN(declared) || (expected !== undefined && expected !== declared)) {
      void response.body.cancel().catch(() => undefined);
      if (declared > inboundLimit) return { reason: "too_large" };
      invalid();
    }
    expected = declared;
  }
  const bytes = Buffer.alloc(expected ?? inboundLimit);
  const size = await readResponseBytes(response, inboundLimit, (chunk, offset) => bytes.set(chunk, offset), signal);
  if (size === undefined) return { reason: "too_large" };
  if (expected !== undefined && size !== expected) invalid();
  return { bytes: bytes.subarray(0, size) };
}

type Method = "deleteForumTopic" | "createForumTopic" | "editForumTopic" | "answerCallbackQuery" | "sendChatAction" | "getFile" | "sendPhoto" | "getMe" | "getWebhookInfo" | "getUpdates" | "setMySettings" | "getManagedBotToken" |
  "sendRichMessage" | "sendDocument" | "editMessageReplyMarkup" | "setMessageReaction" | "getChat" | "getChatMemberCount" | "getChatMember" | "getChatAdministrators" | "getMyDescription" | "getMyShortDescription" | "getUserProfilePhotos" | "setMyProfilePhoto";
export type TelegramUpload = { bytes: Buffer; fileName: string; presentation: "document" | "photo" };
export function validateTelegramUpload(body: string, { bytes, presentation, fileName }: TelegramUpload): string {
  if (body.length > 1024 || unpairedSurrogate.test(body) || !bytes.length || safeFileName(fileName) !== fileName) {
    throw new TelegramError("invalid_request", true);
  }
  if (presentation === "document" && bytes.length <= documentLimit) return "application/octet-stream";
  if (presentation === "photo" && bytes.length <= photoLimit) {
    if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
    if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  }
  throw new TelegramError("invalid_request", true);
}
export type TelegramPublication = "rich" | "document";
export function selectTelegramPublication(body: string): TelegramPublication {
  if (!body.trim() || unpairedSurrogate.test(body) || Buffer.byteLength(body) > 262_144) throw new TelegramError("invalid_request", true);
  return [...body].length <= 32_768 ? "rich" : "document";
}
const updateKinds = ["message", "managed_bot", "message_reaction", "my_chat_member", "callback_query"] as const;
export type TelegramUpdateKind = typeof updateKinds[number];
function isUpdateKind(kind: string): kind is TelegramUpdateKind { return updateKinds.some(k => k === kind); }

export const telegramTopicColors = [7322096, 16766590, 13338331, 9367192, 16749490, 16478047] as const;

function checkTopic(chatId: string, name: string): void {
  if (typeof chatId !== "string" || !decimal(chatId) || typeof name !== "string" || !name.trim() || [...name].length > 128 || unpairedSurrogate.test(name)) {
    throw new TelegramError("invalid_request", true);
  }
}

export class TelegramClient {
  readonly #token: string;
  readonly #botId: string;
  readonly #fetch: typeof fetch;
  readonly #fence?: () => boolean;

  readonly #observedIdentity?: (identity: TelegramIdentity, signal?: AbortSignal) => Promise<void>;

  constructor(token: string, fetcher: typeof fetch = fetch, fence?: () => boolean,
    observedIdentity?: (identity: TelegramIdentity, signal?: AbortSignal) => Promise<void>) {
    this.#observedIdentity = observedIdentity;
    const id = tokenPattern.exec(token)?.[1];
    if (!id || !decimal(id)) throw new TelegramError("invalid_request", true);
    this.#token = token;
    this.#botId = id;
    this.#fetch = fetcher;
    this.#fence = fence;
  }

  async #call(method: Method, params: ObjectValue | FormData, signal?: AbortSignal,
    deadline = AbortSignal.timeout(method === "getUpdates" ? 40_000 : 25_000)): Promise<unknown> {
    if (signal?.aborted) throw new TelegramError("cancelled", true);
    if (this.#fence && !this.#fence()) throw new TelegramError("conflict", true);
    const multipart = params instanceof FormData;
    let response: Response;
    try {
      response = await this.#fetch("https://api.telegram.org/bot" + this.#token + "/" + method, {
        method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: multipart ? undefined : { "content-type": "application/json" },
        body: multipart ? params : JSON.stringify(params),
      });
    } catch {
      throw new TelegramError(signal?.aborted ? "cancelled" : "unavailable");
    }
    let data: ObjectValue;
    try {
      if (response.redirected) invalid();
      data = object(await responseJson(response));
    } catch {
      if (response.status === 401 || response.status === 409 || response.status === 429) {
        throw new TelegramError(response.status === 401 ? "credential" : response.status === 409 ? "conflict" : "rate_limited");
      }
      throw new TelegramError(signal?.aborted ? "cancelled" : "invalid_response");
    }
    if (data.ok === true && response.ok && Object.hasOwn(data, "result") && !Object.hasOwn(data, "error_code")) return data.result;
    const code = data.ok === false && Number.isInteger(data.error_code) ? Number(data.error_code) : undefined;
    const definitive = code !== undefined && [400, 401, 403, 404, 409, 429].includes(code) &&
      (response.ok || response.status === code);
    if (response.status === 401 || code === 401) throw new TelegramError("credential", definitive);
    if (response.status === 409 || code === 409) throw new TelegramError("conflict", definitive);
    if (response.status === 429 || code === 429) {
      const parameters = data.parameters;
      const retryAfter = parameters && typeof parameters === "object" && "retry_after" in parameters ? parameters.retry_after : undefined;
      throw new TelegramError("rate_limited", definitive,
        typeof retryAfter === "number" && Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
    }
    // Repeating the exact markup after an interrupted edit is safe.
    if (method === "editMessageReplyMarkup" && definitive && code === 400 && typeof data.description === "string" &&
      /^Bad Request: message is not modified(?::|$)/.test(data.description)) return undefined;
    if (method === "createForumTopic" && definitive && (code === 403 ||
      (code === 400 && data.description === "Bad Request: chat not found"))) throw new TelegramError("private_chat", true);
    // Observed routing failures (tdlib/telegram-bot-api#905), not proof of deletion.
    if (definitive && code === 400 && !Object.hasOwn(data, "result")) {
      if (method === "editForumTopic" && data.description === "Bad Request: TOPIC_ID_INVALID") {
        throw new TelegramError("topic_unavailable", true);
      }
      if ((method === "sendRichMessage" || method === "sendDocument" || method === "sendPhoto") &&
        data.description === "Bad Request: message thread not found") {
        const standalonePrivate = multipart ?
          Number(params.get("chat_id")) > 0 && params.has("message_thread_id") && !params.has("reply_parameters") :
          Number(params.chat_id) > 0 && params.message_thread_id !== undefined && params.reply_parameters === undefined;
        if (standalonePrivate) throw new TelegramError("topic_unavailable", true);
      }
    }
    if (definitive) throw new TelegramError("rejected", true);
    if (response.status >= 500 || (code !== undefined && code >= 500)) throw new TelegramError("unavailable");
    return invalid();
  }

  async acquire(file: TelegramFile, protectedContent: boolean, signal?: AbortSignal, canDownload?: () => boolean): Promise<TelegramAcquisition | undefined> {
    if (signal?.aborted) throw new TelegramError("cancelled", true);
    if (protectedContent) return { reason: "protected" };
    if (file.declaredSize !== undefined && file.declaredSize > inboundLimit) return { reason: "too_large" };
    const deadline = AbortSignal.timeout(60_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const result = object(await this.#call("getFile", { file_id: file.fileId }, signal, deadline));
      combined.throwIfAborted();
      fileString(result.file_id);
      if (result.file_unique_id !== file.fileUniqueId) invalid();
      const size = result.file_size === undefined ? file.declaredSize : integer(result.file_size, 0, Number.MAX_SAFE_INTEGER);
      if (size !== undefined && size > inboundLimit) return { reason: "too_large" };
      if (file.declaredSize !== undefined && file.declaredSize !== size) invalid();
      if (!result.file_path) return { reason: "unavailable" };
      const segments = string(result.file_path).split("/");
      if (segments.some(s => !s.trim() || s === "." || s === ".." || /[\p{Cc}\\?#%:]/u.test(s))) invalid();
      if (this.#fence && !this.#fence()) throw new TelegramError("conflict", true);
      if (canDownload && !canDownload()) return;
      const response = await this.#fetch("https://api.telegram.org/file/bot" + this.#token + "/" +
        segments.map(encodeURIComponent).join("/"), { redirect: "error", signal: combined });
      if (response.redirected || response.status !== 200 || combined.aborted) {
        void response.body?.cancel().catch(() => undefined);
        combined.throwIfAborted();
        if (response.redirected) invalid();
        if (response.status === 401) throw new TelegramError("credential");
        if (response.status === 409) throw new TelegramError("conflict");
        if (response.status === 429) {
          const retry = Number(response.headers.get("retry-after"));
          return { reason: "transfer_failed", retryAfter: Number.isSafeInteger(retry) && retry > 0 ? retry : 60 };
        }
        if ([400, 403, 404, 410].includes(response.status)) return { reason: "unavailable" };
        invalid();
      }
      return await download(response, size, combined);
    } catch (error) {
      if (signal?.aborted) throw new TelegramError("cancelled");
      if (error instanceof TelegramError) {
        if (error.kind === "credential" || error.kind === "conflict") throw error;
        if (error.kind === "rejected") return { reason: "unavailable" };
        if (error.kind === "rate_limited") return { reason: "transfer_failed", retryAfter: error.retryAfter ?? 60 };
      }
      return { reason: "transfer_failed" };
    }
  }

  async getMe(signal?: AbortSignal): Promise<TelegramIdentity> {
    const me = object(await this.#call("getMe", {}, signal));
    const actor = user(me);
    if (!actor.bot || actor.id !== this.#botId) throw new TelegramError("credential");
    const primary = username(me.username);
    const aliases = me.active_usernames === undefined ? [] : array(me.active_usernames).map(username);
    const identity = { botId: actor.id, name: actor.peer.name, username: primary, usernames: [...new Set([primary, ...aliases].map(n => n.toLowerCase()))],
      canJoinGroups: boolean(me.can_join_groups), canReadAllGroupMessages: boolean(me.can_read_all_group_messages),
      ...(me.has_topics_enabled === undefined ? {} : { hasTopicsEnabled: boolean(me.has_topics_enabled) }),
      ...(me.allows_users_to_create_topics === undefined ? {} : { allowsUsersToCreateTopics: boolean(me.allows_users_to_create_topics) }),
      ...(me.has_topic_sidebar === undefined ? {} : { hasTopicSidebar: boolean(me.has_topic_sidebar) }),
      canManageBots: me.can_manage_bots === undefined ? false : boolean(me.can_manage_bots) };
    await this.#observedIdentity?.(identity, signal);
    return identity;
  }

  async hasProfilePhoto(signal?: AbortSignal): Promise<boolean> {
    const result = object(await this.#call("getUserProfilePhotos", { user_id: Number(this.#botId), limit: 1 }, signal, AbortSignal.timeout(5_000)));
    const count = integer(result.total_count, 0);
    const photos = array(result.photos);
    if ((count === 0 && photos.length !== 0) || (count > 0 && photos.length === 0)) invalid();
    return count > 0;
  }

  async setProfilePhoto(bytes: Buffer, signal?: AbortSignal): Promise<void> {
    if (!bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) || bytes.length > photoLimit) throw new TelegramError("invalid_request", true);
    const form = new FormData();
    form.set("photo", JSON.stringify({ type: "static", photo: "attach://avatar" }));
    form.set("avatar", new Blob([Uint8Array.from(bytes)], { type: "image/jpeg" }), "avatar.jpg");
    if (await this.#call("setMyProfilePhoto", form, signal, AbortSignal.timeout(10_000)) !== true) invalid();
  }

  async getProfileDescriptions(signal?: AbortSignal): Promise<Pick<TelegramProfile, "description" | "shortDescription"> & { retryAfter?: number }> {
    const result: Pick<TelegramProfile, "description" | "shortDescription"> & { retryAfter?: number } = {};
    for (const [method, key, field] of [
      ["getMyDescription", "description", "description"],
      ["getMyShortDescription", "shortDescription", "short_description"],
    ] as const) {
      if (signal?.aborted) break;
      try {
        const value = description(object(await this.#call(method, {}, signal, AbortSignal.timeout(5_000)))[field]);
        // An empty string explicitly clears a description; malformed or failed reads do not.
        if (value !== undefined) result[key] = value;
      } catch (error) {
        if (error instanceof TelegramError) {
          if (error.kind === "rate_limited") { result.retryAfter = error.retryAfter ?? 60; break; }
          if (["credential", "conflict", "cancelled"].includes(error.kind)) break;
        }
      }
    }
    return result;
  }

  async getGroupChat(chatId: string, signal?: AbortSignal): Promise<TelegramChat> {
    if (!decimal(chatId, true) || !chatId.startsWith("-")) throw new TelegramError("invalid_request", true);
    return groupChat(object(await this.#call("getChat", { chat_id: Number(chatId) }, signal)), chatId);
  }

  async getGroupDetails(chatId: string, signal?: AbortSignal): Promise<{ chat?: TelegramChat; details: TelegramGroupDetails; retryAfter?: number }> {
    if (!decimal(chatId, true) || !chatId.startsWith("-")) throw new TelegramError("invalid_request", true);
    const params = { chat_id: Number(chatId) };
    const details: TelegramGroupDetails = {};
    let chat: TelegramChat | undefined;
    let retryAfter: number | undefined;
    // Optional read failures do not affect admission. Stop this refresh on a provider cooldown.
    const read = async (method: Method, extra: ObjectValue = {}) => {
      if (retryAfter !== undefined || signal?.aborted) return;
      try { return await this.#call(method, { ...params, ...extra }, signal); }
      catch (error) {
        if (error instanceof TelegramError && error.kind === "rate_limited") retryAfter = error.retryAfter ?? 60;
        return;
      }
    };
    const info = await read("getChat");
    if (info !== undefined) {
      const v = object(info);
      chat = groupChat(v, chatId);
      details.description = v.description === undefined ? null : description(v.description);
    }
    const count = await read("getChatMemberCount");
    if (count !== undefined) details.memberCount = integer(count, 0);
    const self = await read("getChatMember", { user_id: Number(this.#botId) });
    if (self !== undefined) {
      const v = object(self);
      const actor = user(v.user);
      const status = string(v.status);
      if (!actor.bot || actor.id !== this.#botId || !["creator", "administrator", "member", "restricted", "left", "kicked"].includes(status)) invalid();
      details.selfStatus = status;
    }
    const admins = await read("getChatAdministrators", { return_bots: true });
    if (admins !== undefined) details.administratorIds = [...new Set(array(admins).map(entry => {
      const v = object(entry);
      if (v.status !== "creator" && v.status !== "administrator") invalid();
      return user(v.user).id;
    }))];
    return { chat, details, retryAfter };
  }

  async getWebhookInfo(signal?: AbortSignal): Promise<{ active: boolean }> {
    const info = object(await this.#call("getWebhookInfo", {}, signal));
    return { active: string(info.url) !== "" };
  }

  async getUpdates(allowedUpdates: readonly TelegramUpdateKind[], offset?: number, signal?: AbortSignal) {
    if (!allowedUpdates.length || allowedUpdates.some(kind => !isUpdateKind(kind)) ||
      (offset !== undefined && (!Number.isSafeInteger(offset) || offset <= 0))) throw new TelegramError("invalid_request", true);
    const batch = array(await this.#call("getUpdates", {
      allowed_updates: allowedUpdates, limit: 20, offset, timeout: offset === undefined ? 30 : 0,
    }, signal));
    if (batch.length > 20) invalid();
    let previous = (offset ?? 1) - 1;
    return batch.map(raw => {
      const value = object(raw);
      const updateId = integer(value.update_id, previous + 1, Number.MAX_SAFE_INTEGER - 1);
      previous = updateId;
      return { updateId, value };
    });
  }

  async setMySettings(settings: { can_manage_bots?: boolean; can_read_all_group_messages?: boolean; can_communicate_with_bots?: boolean }, signal?: AbortSignal): Promise<void> {
    const { can_manage_bots, can_read_all_group_messages, can_communicate_with_bots } = settings;
    if (await this.#call("setMySettings", { can_manage_bots, can_read_all_group_messages, can_communicate_with_bots }, signal) !== true) invalid();
  }

  async setThreadedMode(enabled: boolean, signal?: AbortSignal): Promise<void> {
    if (await this.#call("setMySettings", { has_topics_enabled: enabled }, signal) !== true) invalid();
  }

  async setPrivateTopicSettings(fresh: boolean, signal?: AbortSignal, current?: TelegramIdentity): Promise<void> {
    if (await this.#call("setMySettings", { has_topics_enabled: current?.hasTopicsEnabled ? undefined : true,
      has_topic_sidebar: current?.hasTopicSidebar ? undefined : true,
      allows_users_to_create_topics: fresh ? false : undefined, callback_query_mode: "default" }, signal) !== true) invalid();
  }

  async createForumTopic(chatId: string, name: string, iconColor: number, signal?: AbortSignal): Promise<number> {
    checkTopic(chatId, name);
    if (!telegramTopicColors.some(color => color === iconColor)) throw new TelegramError("invalid_request", true);
    const topic = object(await this.#call("createForumTopic", { chat_id: Number(chatId), name, icon_color: iconColor }, signal));
    if (topic.name !== name || topic.icon_color !== iconColor) invalid();
    return integer(topic.message_thread_id, 2);
  }

  async deleteForumTopic(chatId: string, topicId: number, signal?: AbortSignal): Promise<void> {
    if (!/^[1-9]\d*$/.test(chatId) || Number(chatId) >= 2 ** 52 || !Number.isSafeInteger(topicId) || topicId <= 1)
      throw new TelegramError("invalid_request", true);
    if (await this.#call("deleteForumTopic", { chat_id: Number(chatId), message_thread_id: topicId }, signal) !== true) invalid();
  }

  async editForumTopic(chatId: string, topicId: number, name: string, signal?: AbortSignal): Promise<void> {
    checkTopic(chatId, name);
    if (!Number.isSafeInteger(topicId) || topicId <= 1) throw new TelegramError("invalid_request", true);
    if (await this.#call("editForumTopic", { chat_id: Number(chatId), message_thread_id: topicId, name }, signal) !== true) invalid();
  }

  async getManagedBotToken(botId: string, signal?: AbortSignal): Promise<string> {
    if (!decimal(botId)) throw new TelegramError("invalid_request", true);
    const token = string(await this.#call("getManagedBotToken", { user_id: Number(botId) }, signal));
    if (tokenPattern.exec(token)?.[1] !== botId) invalid();
    return token;
  }

  #checkTarget(target: TelegramTarget): void {
    if (!validTelegramDestination(target) || !isMessageTarget(target) || target.botId !== this.#botId) {
      throw new TelegramError("invalid_request", true);
    }
  }

  async typing({ botId, chatId, topicId }: { botId: string; chatId: string; topicId?: number }, signal: AbortSignal): Promise<void> {
    if (botId !== this.#botId || typeof chatId !== "string" || !decimal(chatId) ||
      (topicId !== undefined && (!Number.isSafeInteger(topicId) || topicId <= 1))) throw new TelegramError("invalid_request", true);
    if (await this.#call("sendChatAction", { chat_id: Number(chatId), message_thread_id: topicId, action: "typing" }, signal, AbortSignal.timeout(3_000)) !== true) invalid();
  }

  async answerCallbackQuery(queryId: string, signal?: AbortSignal): Promise<void> {
    if (!validTelegramCallbackId(queryId)) throw new TelegramError("invalid_request", true);
    if (await this.#call("answerCallbackQuery", { callback_query_id: queryId, cache_time: 0 }, signal, AbortSignal.timeout(3_000)) !== true) invalid();
  }

  async react(target: TelegramTarget, signal?: AbortSignal): Promise<void> {
    this.#checkTarget(target);
    if (await this.#call("setMessageReaction", { chat_id: Number(target.chatId), message_id: target.messageId,
      reaction: [{ type: "emoji", emoji: "👀" }] }, signal) !== true) invalid();
  }

  async editKeyboard(target: TelegramTarget, markup: TelegramKeyboardMarkup, signal?: AbortSignal): Promise<void> {
    this.#checkTarget(target);
    if (!validTelegramKeyboardMarkup(markup, true)) throw new TelegramError("invalid_request", true);
    const result = await this.#call("editMessageReplyMarkup", { chat_id: Number(target.chatId), message_id: target.messageId,
      reply_markup: markup }, signal);
    if (result === undefined) return; // Definitive not-modified response.
    const message = object(result);
    const location = locator(message);
    const author = user(message.from);
    if (!author.bot || author.id !== target.botId || location.chatId !== target.chatId || location.messageId !== target.messageId ||
      (location.chatType === "private" && target.topicId !== undefined && message.is_topic_message !== true) ||
      location.topicId !== target.topicId || !isDeepStrictEqual(message.reply_markup, markup)) invalid();
  }

  async publish(target: TelegramDestination, body: string, mode: TelegramPublication | TelegramUpload,
    signal?: AbortSignal, general = false, markup?: TelegramKeyboardMarkup, privateTopicId?: number): Promise<TelegramTarget> {
    if (markup !== undefined && !validTelegramKeyboardMarkup(markup)) throw new TelegramError("invalid_request", true);
    if (!validTelegramDestination(target) || target.botId !== this.#botId || (typeof mode === "string" && selectTelegramPublication(body) !== mode) ||
      (general && (!isMessageTarget(target) || !target.chatId.startsWith("-")))) throw new TelegramError("invalid_request", true);
    const anchored = isMessageTarget(target);
    const privateTopic = privateTopicId !== undefined;
    if (privateTopic ? target.chatId.startsWith("-") || privateTopicId <= 1 || target.topicId !== privateTopicId :
      !anchored && !target.chatId.startsWith("-") && target.topicId !== undefined) throw new TelegramError("invalid_request", true);
    // Only standalone group destinations encode General as logical topic 1.
    const threadId = (anchored ? general : target.topicId === 1) ? undefined : target.topicId;
    const reply = anchored ? { message_id: target.messageId, allow_sending_without_reply: false } : undefined;
    let sent: unknown;
    if (mode === "rich") {
      sent = await this.#call("sendRichMessage", { chat_id: Number(target.chatId), message_thread_id: threadId,
        reply_parameters: reply, reply_markup: markup, rich_message: { markdown: body } }, signal);
    } else {
      const form = new FormData();
      form.set("chat_id", target.chatId);
      if (markup) form.set("reply_markup", JSON.stringify(markup));
      if (threadId !== undefined) form.set("message_thread_id", String(threadId));
      if (reply) form.set("reply_parameters", JSON.stringify(reply));
      if (mode === "document") {
        form.set("document", new Blob([body], { type: "text/markdown;charset=utf-8" }), anchored ? "reply.md" : "message.md");
        sent = await this.#call("sendDocument", form, signal);
      } else {
        const type = validateTelegramUpload(body, mode);
        if (body) form.set("caption", body);
        if (mode.presentation === "document") form.set("disable_content_type_detection", "true");
        form.set(mode.presentation, new Blob([Uint8Array.from(mode.bytes)], { type }), mode.fileName);
        sent = await this.#call(mode.presentation === "document" ? "sendDocument" : "sendPhoto", form, signal, AbortSignal.timeout(90_000));
      }
    }
    const message = object(sent);
    if (markup && (message.from === undefined || !isDeepStrictEqual(message.reply_markup, markup))) invalid();
    const location = locator(message);
    const chat = object(message.chat);
    const sender = message.from === undefined ? undefined : user(message.from);
    if (!location.messageId || location.messageId === target.messageId || location.chatType === "channel" || location.chatId !== target.chatId ||
      (sender && (!sender.bot || sender.id !== target.botId)) || (chat.is_direct_messages !== undefined && boolean(chat.is_direct_messages)) ||
      ["sender_chat", "ephemeral_message_id", "receiver_user", "receiver_chat", "guest_query_id", "guest_bot_caller_user",
        "guest_bot_caller_chat", "business_connection_id", "sender_business_bot", "direct_messages_topic", "external_reply"].some(k => k in message)) invalid();
    const result = { botId: target.botId, chatId: location.chatId,
      ...(location.topicId === undefined ? {} : { topicId: location.topicId }), messageId: location.messageId };
    if (privateTopic && (!sender || message.is_topic_message !== true || location.topicId !== target.topicId ||
      !isDeepStrictEqual(message.reply_markup, markup))) invalid();
    if (anchored) {
      const anchor = object(message.reply_to_message);
      const original = locator(anchor, privateTopic ? 1 : 0);
      if (!matchesTelegramReplyThread(target, location.topicId, general) ||
        (general && (message.is_topic_message === true || anchor.is_topic_message === true)) ||
        (message.is_topic_message === true) !== (anchor.is_topic_message === true) ||
        original.chatId !== target.chatId || original.chatType !== location.chatType ||
        original.topicId !== target.topicId || original.messageId !== target.messageId) invalid();
    } else if (privateTopic) {
      // Private topics need neither a supergroup forum flag nor a synthetic root reply.
      if (message.reply_to_message !== undefined) invalid();
    } else {
      const forum = chat.is_forum !== undefined && boolean(chat.is_forum);
      if (!matchesTelegramStandaloneRoute(target, result) || forum !== (target.topicId !== undefined) ||
        (forum && location.chatType !== "supergroup") || (message.is_topic_message === true) !== (location.topicId !== undefined) ||
        (threadId !== undefined && result.messageId <= threadId)) invalid();
      // Telegram can serialize an implicit reply to the named topic's root.
      if (message.reply_to_message !== undefined) {
        const root = object(message.reply_to_message);
        const original = locator(root);
        if (!threadId || original.messageId !== threadId ||
          original.chatId !== result.chatId || original.chatType !== location.chatType || object(root.chat).is_forum !== true ||
          original.topicId !== threadId || root.is_topic_message !== true) invalid();
      }
    }
    if (mode === "rich") array(object(message.rich_message).blocks);
    else if (typeof mode !== "string") {
      if ((message.caption === undefined ? "" : string(message.caption)) !== body ||
        "text" in message || "rich_message" in message || otherMedia.some(key => key in message)) invalid();
      const media = primaryFile(message);
      if (media?.kind !== mode.presentation || (media.kind === "document" &&
        media.declaredSize !== undefined && media.declaredSize !== mode.bytes.length)) invalid();
    } else {
      const document = object(message.document);
      if (!string(document.file_id).trim() || !string(document.file_unique_id).trim() ||
        (document.file_size !== undefined && integer(document.file_size) !== Buffer.byteLength(body))) invalid();
    }
    return result;
  }
}

type Entity = { type: string; offset: number; length: number };
export type TelegramRequest = Omit<TelegramIncoming, "attachment"> & { attachment?: TelegramFile; protectedContent?: true };
export type TelegramMessage = {
  attachment?: TelegramFile;
  protectedContent?: true;
  chatId: string;
  chatType: "private" | "group" | "supergroup";
  topicId?: number;
  isTopicMessage?: true;
  conversationTopic?: string;
  messageId: number;
  senderId: string;
  senderBot?: true;
  triggeredAt: string;
  text?: string;
  entities: readonly Entity[];
  rich?: ObjectValue;
  forwardedFrom?: TelegramOrigin;
  replyBotId?: string;
  reference?: TelegramReferenceContext;
  referenceBody?: string;
  context?: TelegramContext;
  topic?: TelegramTopic;
};
export type TelegramUpdate =
  | { kind: "callback"; updateId: number; queryId: string; observedAt: string; candidate?: TelegramCallbackCandidate }
  | { updateId: number; kind: "message"; message: TelegramMessage }
  | { updateId: number; kind: "managed_bot"; creatorId: string; botId: string }
  | ({ kind: "membership" } & TelegramMembershipEvent)
  | ({ kind: "reaction" } & TelegramReactionInput)
  | { updateId: number; kind: "unsupported"; message: TelegramMessage }
  | { updateId: number; kind: "migration"; fromChatId: string; toChatId: string; triggeredAt: string; context?: TelegramContext }
  | { updateId: number; kind: "topic"; observation: TelegramObservation }
  | { updateId: number; kind: "ignored" };

// Fail closed if Telegram adds new content fields alongside text. Only metadata
// understood not to replace the content or substitute an actor is allowlisted.
const primaryMedia = ["document", "photo", "audio", "voice", "video", "video_note", "animation", "sticker"] as const;
const otherMedia = ["paid_media", "live_photo", "contact", "dice", "game", "poll", "venue", "location", "story", "checklist", "widget"];
const mediaFields = [...primaryMedia, "caption", "caption_entities", "media_group_id", "has_media_spoiler", "show_caption_above_media"];
// Telegram still emits these projections alongside forward_origin. Never use them as provenance.
const redundantForwardFields = ["forward_date", "forward_from", "forward_from_chat", "forward_from_message_id", "forward_signature", "forward_sender_name"];
function hasForwardMetadata(message: ObjectValue): boolean {
  return "forward_origin" in message || redundantForwardFields.some(key => key in message);
}
const ordinaryFields = new Set([
  "message_id", "message_thread_id", "date", "from", "chat", "is_topic_message", "sender_boost_count", "sender_tag",
  "reply_to_message", "external_reply", "forward_origin", "quote", "link_preview_options", "has_protected_content", "effect_id",
  "text", "entities", "rich_message", "reply_markup",
]);
function fileString(value: unknown): string {
  const result = description(value);
  return result?.trim() ? result : invalid();
}
function primaryFile(message: ObjectValue): TelegramFile | undefined {
  // Animation has a second Document projection for backwards compatibility.
  const kinds = primaryMedia.filter(k => k in message && !(k === "document" && "animation" in message));
  if (!kinds.length) return;
  if (kinds.length !== 1) invalid();
  const kind = kinds[0];
  let best: TelegramFile | undefined;
  let bestArea = 0;
  for (const raw of kind === "photo" ? array(message.photo) : [message[kind]]) {
    const value = object(raw);
    const file = { kind, fileId: value.file_id, fileUniqueId: value.file_unique_id,
      ...(value.file_size === undefined ? {} : { declaredSize: value.file_size }),
      ...(value.file_name === undefined ? {} : { originalName: value.file_name }),
      ...(value.mime_type === undefined ? {} : { mimeType: value.mime_type }) };
    if (!validTelegramFile(file)) invalid();
    if (kind === "video_note") integer(value.length);
    if (kind === "animation" || kind === "sticker" || kind === "video") {
      integer(value.width);
      integer(value.height);
    }
    if (kind !== "photo") return file;
    const area = integer(value.width) * integer(value.height);
    if (!Number.isSafeInteger(area)) invalid();
    const size = file.declaredSize ?? 0;
    const bestSize = best?.declaredSize ?? 0;
    const fits = size <= inboundLimit;
    if (!best || (fits !== (bestSize <= inboundLimit) ? fits : area > bestArea || (area === bestArea && size > bestSize))) {
      best = file;
      bestArea = area;
    }
  }
  return best ?? invalid();
}
function splitsSurrogate(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xDC00 && code <= 0xDFFF;
}
function entity(v: unknown, text: string): Entity {
  const e = object(v);
  const offset = integer(e.offset, 0, text.length - 1);
  const length = integer(e.length, 1, text.length - offset);
  if (splitsSurrogate(text, offset) || splitsSurrogate(text, offset + length)) invalid();
  return { ...e, type: string(e.type), offset, length };
}

// Only traverse schema-defined visible text, not arbitrary objects such as a
// button, URL, sender, or attachment. Keep the *whole* rich JSON for the body.
class UnsupportedRich extends Error {}
function richRuns(rich: ObjectValue): { text: string; entities: Entity[] }[] {
  if (rich.is_rtl !== undefined) boolean(rich.is_rtl);
  const runs: { text: string; entities: Entity[] }[] = [];
  function readRun(value: unknown, addresses = true): void {
    const run = { text: "", entities: [] as Entity[] };
    function append(v: unknown, depth: number, allowAddress: boolean): void {
      if (depth > 64) invalid();
      if (typeof v === "string") { run.text += string(v); return; }
      if (Array.isArray(v)) { for (const piece of v) append(piece, depth + 1, allowAddress); return; }
      const part = object(v);
      const type = string(part.type);
      if (type === "mathematical_expression") { run.text += string(part.expression); return; }
      if (type === "anchor") { string(part.name); return; }
      if (![
        "bold", "italic", "underline", "strikethrough", "spoiler", "subscript", "superscript", "marked", "code",
        "custom_emoji", "url", "email_address", "phone_number", "bank_card_number", "ton_address", "mention",
        "hashtag", "cashtag", "bot_command", "date_time", "text_mention", "anchor_link", "reference", "reference_link",
      ].includes(type)) throw new UnsupportedRich();
      const offset = run.text.length;
      append(part.text, depth + 1, allowAddress && ["bold", "italic", "underline", "strikethrough", "spoiler", "marked"].includes(type));
      const label = run.text.slice(offset);
      const semantic = type === "mention" ? "@" + string(part.username).replace(/^@/, "") :
        type === "bot_command" ? "/" + string(part.bot_command).replace(/^\//, "") : undefined;
      if (allowAddress && semantic && label.toLowerCase() === semantic.toLowerCase()) {
        run.entities.push({ type, offset, length: label.length });
      }
    }
    append(value, 0, addresses);
    runs.push(run);
  }
  function blocks(values: unknown, depth: number): void {
    if (depth > 32) invalid();
    for (const v of array(values)) {
      const block = object(v);
      switch (string(block.type)) {
        case "paragraph": case "heading": case "footer": case "pullquote": readRun(block.text); break;
        case "pre": readRun(block.text, false); break;
        case "details": readRun(block.summary); blocks(block.blocks, depth + 1); break;
        case "blockquote": case "expandable_blockquote": blocks(block.blocks, depth + 1); break;
        case "list": for (const item of array(block.items)) blocks(object(item).blocks, depth + 1); break;
        case "table":
          for (const row of array(block.cells)) for (const cell of array(row)) {
            const { text } = object(cell);
            if (text !== undefined) readRun(text);
          }
          if (block.caption !== undefined) readRun(block.caption);
          break;
        case "divider": break;
        case "anchor": string(block.name); break;
        case "mathematical_expression": string(block.expression); break;
        default: throw new UnsupportedRich();
      }
      if (block.credit !== undefined) readRun(block.credit);
    }
  }
  blocks(rich.blocks, 0);
  return runs;
}

function reactionTypes(value: unknown): TelegramEmoji[] {
  return array(value).flatMap((raw): TelegramEmoji[] => {
    const reaction = object(raw);
    if (reaction.type === "emoji") {
      const emoji = string(reaction.emoji);
      if (!emoji || emoji.length > 128 || /\p{Cc}/u.test(emoji)) invalid();
      return [{ type: "emoji", emoji }];
    }
    if (reaction.type === "custom_emoji") {
      const custom_emoji_id = string(reaction.custom_emoji_id);
      if (!/^[0-9]{1,64}$/.test(custom_emoji_id)) invalid();
      return [{ type: "custom_emoji", custom_emoji_id }];
    }
    // Paid and unrecognized reaction types do not trigger requests.
    return [];
  });
}

function selectedQuote(value: unknown): TelegramQuote | undefined {
  if (value === undefined) return;
  const quote = object(value);
  const text = string(quote.text);
  const position = integer(quote.position, 0);
  const entities = quote.entities === undefined ? undefined : array(quote.entities).map(v => entity(v, text));
  const richTexts = quote.rich_texts === undefined ? undefined : array(quote.rich_texts);
  // Rich quote text uses the same native rich-text representation as a paragraph.
  if (richTexts) {
    try { richRuns({ blocks: [{ type: "paragraph", text: richTexts }] }); }
    catch (error) { if (!(error instanceof UnsupportedRich)) throw error; }
  }
  return { text, position, entities, richTexts, isManual: quote.is_manual === undefined ? undefined : boolean(quote.is_manual) };
}

function unsupportedPayload(m: ObjectValue, chat: ObjectValue, attachment?: TelegramFile, forwardedFrom?: TelegramOrigin): boolean {
  return Object.keys(m).some(k => !ordinaryFields.has(k) && !(attachment && mediaFields.includes(k)) &&
    !(forwardedFrom && redundantForwardFields.includes(k))) ||
    (attachment ? m.text !== undefined || m.rich_message !== undefined ||
      (m.caption_entities !== undefined && m.caption === undefined) ||
      (m.media_group_id !== undefined && !description(m.media_group_id)?.trim()) ||
      [m.has_media_spoiler, m.show_caption_above_media, m.has_protected_content, chat.has_protected_content]
        .some(v => v !== undefined && typeof v !== "boolean") : m.text === undefined && m.rich_message === undefined);
}

function messageOrigin(value: unknown): TelegramOrigin {
  const origin = object(value);
  const date = new Date(integer(origin.date, 1, 253402300799) * 1000).toISOString();
  const kind = origin.type;
  if (kind === "user") {
    const { id, bot, peer: details } = user(origin.sender_user);
    return { kind, date, user: { id, bot, ...details } };
  }
  if (kind === "hidden_user") return { kind, date, name: fileString(origin.sender_user_name) };
  if (kind !== "chat" && kind !== "channel") invalid();
  const native = object(kind === "channel" ? origin.chat : origin.sender_chat);
  if (native.type !== "channel" && (kind === "channel" || (native.type !== "group" && native.type !== "supergroup"))) invalid();
  const chat = { id: String(integer(native.id, -MAX_ID, -1)), ...peer(native, native.title) };
  const signature = origin.author_signature === undefined ? undefined : description(origin.author_signature) ?? invalid();
  return kind === "channel" ? { kind, date, chat, signature, messageId: integer(origin.message_id) } : { kind, date, chat, signature };
}

// Invalid optional context must not replace the current message or establish a local reply.
function optionalContext<T>(decode: () => T): T | undefined {
  try { return decode(); }
  catch (error) { if (!(error instanceof TelegramError)) throw error; }
}
function externalReference(value: unknown, quote: unknown): TelegramExternalReference {
  const info = object(value);
  const reference: TelegramExternalReference = { origin: "external", original: messageOrigin(info.origin) };
  if (info.chat !== undefined) {
    const chat = object(info.chat);
    reference.chat = { id: String(integer(chat.id, -MAX_ID, -1)), type: string(chat.type), ...peer(chat, chat.title) };
  }
  if (info.message_id !== undefined) reference.messageId = integer(info.message_id);
  const selected = optionalContext(() => selectedQuote(quote));
  if (!selected?.entities?.some(entity => !entity.type)) reference.quote = selected;
  const file = optionalContext(() => primaryFile(info));
  if (file) {
    const { fileId: _id, fileUniqueId: _unique, ...media } = file;
    reference.media = media;
  } else if (Object.keys(info).some(key => !["origin", "chat", "message_id", "link_preview_options", "has_media_spoiler"].includes(key))) {
    reference.media = "unsupported";
  }
  return validExternalReference(reference) ? reference : invalid();
}

function supportedForwardedParent(reply: ObjectValue): boolean {
  const forwardedFrom = messageOrigin(reply.forward_origin);
  return !unsupportedPayload(reply, object(reply.chat), primaryFile(reply), forwardedFrom) &&
    (reply.rich_message === undefined || referencedContent(reply) !== undefined);
}

function referencedContent(reply: ObjectValue): { format: "text" | "rich"; body: string } | undefined {
  if (reply.rich_message !== undefined) {
    const rich = object(reply.rich_message);
    try { richRuns(rich); }
    catch (error) { if (error instanceof UnsupportedRich) return; throw error; }
    return { format: "rich", body: JSON.stringify(rich) };
  }
  if (reply.text !== undefined) return { format: "text", body: string(reply.text) };
}

// A usable query ID still needs a neutral answer when the origin or actor is ineligible.
function callbackCandidate(query: ObjectValue): TelegramCallbackCandidate | undefined {
  try {
    if (!onlyKeys(query, "id", "from", "message", "chat_instance", "data")) return;
    const sender = user(query.from);
    const data = string(query.data);
    const message = object(query.message);
    const { chatType, chatId, topicId, messageId } = locator(message);
    const chat = object(message.chat);
    const author = user(message.from);
    if (sender.bot || !author.bot || !messageId || chatType === "channel" || (chatType === "private" && sender.id !== chatId) ||
      !data || Buffer.byteLength(data) > 64 || !validTelegramKeyboardMarkup(message.reply_markup, true) ||
      (chat.is_direct_messages !== undefined && boolean(chat.is_direct_messages)) || "external_reply" in message || "forward_origin" in message ||
      Object.keys(message).some(k => !ordinaryFields.has(k) && !["document", "photo", "caption", "caption_entities", "edit_date"].includes(k))) return;
    if (message.edit_date !== undefined) integer(message.edit_date);
    const isForum = chat.is_forum === undefined ? undefined : boolean(chat.is_forum);
    if (chatType === "group" && isForum) return;
    return { target: { botId: author.id, chatId, messageId, ...(topicId === undefined ? {} : { topicId }) },
      senderId: sender.id, data, markup: message.reply_markup, isTopicMessage: message.is_topic_message === true,
      context: { sender: sender.peer, chat: { ...peer(chat, chat.title), type: chatType, isForum: chatType === "group" ? undefined : isForum } } };
  } catch (error) {
    if (!(error instanceof TelegramError) || error.kind !== "invalid_response") throw error;
    return;
  }
}

/** Re-parse staged native evidence with the original callback observation time. */
export function decodeTelegramUpdate(raw: unknown, observedAt?: string): TelegramUpdate {
  if (observedAt !== undefined && !timestamp(observedAt)) invalid();
  const value = object(raw);
  const updateId = integer(value.update_id, 1, Number.MAX_SAFE_INTEGER - 1);
  return decodeUpdate({ updateId, value: structuredClone(value) }, updateKinds, observedAt);
}

function decodeUpdate({ updateId, value }: { updateId: number; value: ObjectValue },
  allowed: readonly TelegramUpdateKind[], observedAt?: string): TelegramUpdate {
  const fields = Object.keys(value).filter(k => k !== "update_id");
  if (fields.length !== 1) invalid();
  const kind = fields[0];
  const ignored = { updateId, kind: "ignored" } as const;
  if (!isUpdateKind(kind) || !allowed.includes(kind)) {
    object(value[kind]);
    return ignored;
  }
  if (kind === "callback_query") {
    const query = object(value.callback_query);
    if (!validTelegramCallbackId(query.id)) invalid();
    return { kind: "callback", updateId, queryId: query.id, observedAt: observedAt ?? new Date().toISOString(), candidate: callbackCandidate(query) };
  }
  if (kind === "my_chat_member") {
    const event = object(value.my_chat_member);
    const chat = object(event.chat);
    const chatType = chat.type;
    if (chatType !== "group" && chatType !== "supergroup") return ignored;
    const chatId = String(integer(chat.id, -MAX_ID, -1));
    const actor = user(event.from);
    const member = (raw: unknown) => {
      const entry = object(raw);
      const subject = user(entry.user);
      if (!subject.bot) invalid();
      const status = entry.status;
      const present = status === "creator" || status === "administrator" || status === "member" ? true :
        status === "restricted" ? boolean(entry.is_member) : status === "left" || status === "kicked" ? false : invalid();
      return { botId: subject.id, present };
    };
    const previous = member(event.old_chat_member);
    const next = member(event.new_chat_member);
    if (previous.botId !== next.botId) invalid();
    if (previous.present === next.present) return ignored;
    return { updateId, kind: "membership", botId: next.botId, chatId, actorId: actor.bot ? undefined : actor.id,
      triggeredAt: new Date(integer(event.date, 1, 8_640_000_000_000) * 1000).toISOString(), present: next.present,
      context: { sender: actor.bot ? undefined : actor.peer, chat: { ...peer(chat, chat.title), type: chatType,
        isForum: chatType === "supergroup" && typeof chat.is_forum === "boolean" ? chat.is_forum : undefined } } };
  }
  if (kind === "message_reaction") {
    const event = object(value.message_reaction);
    const location = locator(event);
    if (!location.messageId || location.chatType === "channel" || event.actor_chat !== undefined || event.user === undefined) return ignored;
    const sender = user(event.user);
    if (sender.bot || (location.chatType === "private" && location.chatId !== sender.id)) return ignored;
    const old = reactionTypes(event.old_reaction);
    const next = reactionTypes(event.new_reaction);
    if (!addedTelegramReactions(old, next).length) return ignored;
    const chat = object(event.chat);
    const context: TelegramContext = { sender: sender.peer, chat: { ...peer(chat, chat.title), type: location.chatType,
      isForum: typeof chat.is_forum === "boolean" && location.chatType !== "group" ? chat.is_forum : undefined } };
    return { kind: "reaction", updateId, chatId: location.chatId, messageId: location.messageId,
      senderId: sender.id, triggeredAt: location.triggeredAt, old, next, context };
  }
  if (kind === "managed_bot") {
    const event = object(value.managed_bot);
    const creator = user(event.user);
    const bot = user(event.bot);
    if (!bot.bot || creator.bot || bot.id === creator.id) invalid();
    return { updateId, kind, creatorId: creator.id, botId: bot.id };
  }
  const m = object(value.message);
  const location = locator(m);
  const { chatType } = location;
  if (location.messageId === 0 || chatType === "channel" ||
    ["is_automatic_forward", "via_bot", "guest_query_id", "business_connection_id"].some(k => k in m)) return ignored;
  const chat = object(m.chat);
  const context: TelegramContext = { chat: { ...peer(chat, chat.title), type: chatType,
    isForum: typeof chat.is_forum === "boolean" && chatType !== "group" ? chat.is_forum : undefined } };
  // Migration is a platform service event, not an instruction from its actor.
  if (Object.hasOwn(m, "migrate_to_chat_id") || Object.hasOwn(m, "migrate_from_chat_id")) {
    const to = Object.hasOwn(m, "migrate_to_chat_id");
    if (to === Object.hasOwn(m, "migrate_from_chat_id") || location.topicId !== undefined ||
        chatType !== (to ? "group" : "supergroup") ||
        Object.keys(m).some(k => !["message_id", "date", "from", "chat", "sender_chat",
          "migrate_to_chat_id", "migrate_from_chat_id"].includes(k))) return ignored;
    const other = m[to ? "migrate_to_chat_id" : "migrate_from_chat_id"];
    if (typeof other !== "number" || !Number.isSafeInteger(other) || other < -MAX_ID || other >= 0 ||
        String(other) === location.chatId) return ignored;
    return { updateId, kind: "migration", fromChatId: to ? location.chatId : String(other),
      toChatId: to ? String(other) : location.chatId, triggeredAt: location.triggeredAt,
      context: to ? undefined : context };
  }
  function topicObservation(message: ObjectValue, id: number, topicId: number | undefined): TelegramTopic | undefined {
    if (topicId === undefined || id <= 0) return;
    if (chatType === "private" && (topicId <= 1 || m.is_topic_message !== true || message.is_topic_message !== true)) return;
    if (chatType === "supergroup" && (chat.is_forum !== true || m.is_topic_message !== true || message.is_topic_message !== true)) return;
    const event = message.forum_topic_created ?? message.forum_topic_edited;
    const name = event === undefined ? undefined : description(object(event).name);
    if (message.forum_topic_closed !== undefined) object(message.forum_topic_closed);
    if (message.forum_topic_reopened !== undefined) object(message.forum_topic_reopened);
    const state = message.forum_topic_closed !== undefined ? "closed" : message.forum_topic_reopened !== undefined ? "open" :
      message.forum_topic_created !== undefined ? "open" : undefined;
    return name || state ? { id: topicId, name, messageId: id, state } : undefined;
  }
  // Native service events are observations, not requests. A topic can be
  // renamed by an anonymous admin; only its already-authorized chat matters.
  if (m.forum_topic_created !== undefined || m.forum_topic_edited !== undefined ||
      m.forum_topic_closed !== undefined || m.forum_topic_reopened !== undefined ||
      m.general_forum_topic_hidden !== undefined || m.general_forum_topic_unhidden !== undefined) {
    if (hasForwardMetadata(m)) return ignored;
    const from = chatType === "private" && m.from !== undefined ? object(m.from) : undefined;
    // Incomplete edit provenance can suspend automation, never establish an operator edit.
    const actor = from && (m.forum_topic_edited === undefined || from.is_bot !== undefined) ? user(from) : undefined;
    if (chatType === "private" && (m.sender_chat !== undefined || chat.is_direct_messages === true ||
      (actor && !actor.bot && actor.id !== location.chatId))) return ignored;
    if (m.general_forum_topic_hidden !== undefined) object(m.general_forum_topic_hidden);
    if (m.general_forum_topic_unhidden !== undefined) object(m.general_forum_topic_unhidden);
    const generalState = m.general_forum_topic_hidden !== undefined ? "hidden" as const :
      m.general_forum_topic_unhidden !== undefined ? "visible" as const : undefined;
    const topic = generalState && chatType === "supergroup" && chat.is_forum === true
      ? { id: 1, messageId: location.messageId, state: generalState } : topicObservation(m, location.messageId, location.topicId);
    return topic && m.text === undefined && m.rich_message === undefined && m.caption === undefined
      ? { updateId, kind: "topic", observation: { chatId: location.chatId, ...(actor ? { senderId: actor.id, senderBot: actor.bot } : {}), triggeredAt: location.triggeredAt, context, topic } }
      : ignored;
  }
  const sender = m.from === undefined ? undefined : user(m.from);
  if (!sender || m.sender_chat !== undefined || chat.is_direct_messages === true || (chatType === "private" && (sender.bot || location.chatId !== sender.id))) return ignored;
  const forwardedFrom = optionalContext(() => m.forward_origin === undefined ? undefined : messageOrigin(m.forward_origin));
  if (!forwardedFrom && hasForwardMetadata(m)) return ignored;
  context.sender = sender.peer;
  // Service messages without a request-shaped payload are ordinary activity.
  const media = primaryMedia.some(k => k in m) || otherMedia.some(k => k in m);
  if (m.text === undefined && m.rich_message === undefined && m.caption === undefined && !media) return ignored;
  let attachment: TelegramFile | undefined;
  try { attachment = primaryFile(m); }
  catch (error) { if (!(error instanceof TelegramError)) throw error; }
  let unsupported = unsupportedPayload(m, chat, attachment, forwardedFrom);
  const text = m.text === undefined ? undefined : string(m.text);
  if (m.entities !== undefined && text === undefined) invalid();
  const entities = m.entities === undefined || text === undefined ? [] : array(m.entities).map(v => entity(v, text));
  const rich = m.rich_message === undefined ? undefined : object(m.rich_message);
  let usableRich = rich;
  if (rich) {
    try { richRuns(rich); } catch (error) {
      if (!(error instanceof UnsupportedRich)) throw error;
      unsupported = true;
      usableRich = undefined;
    }
  }
  let replyBotId: string | undefined;
  let reference: TelegramReferenceContext | undefined;
  let referenceBody: string | undefined;
  let topic: TelegramTopic | undefined;
  if ("external_reply" in m) {
    reference = optionalContext(() => externalReference(m.external_reply, m.quote));
    if (!reference) return ignored;
  } else if (m.reply_to_message !== undefined) {
    const reply = object(m.reply_to_message);
    const original = locator(reply, 0);
    const author = reply.from === undefined ? undefined : user(reply.from);
    if (original.messageId > 0 && original.messageId < location.messageId && original.chatId === location.chatId &&
      original.chatType === chatType && original.topicId === location.topicId &&
      (chatType !== "private" || m.is_topic_message !== true || reply.is_topic_message === true) &&
      !["business_connection_id", "guest_query_id"].some(k => k in reply) &&
      (!hasForwardMetadata(reply) || (author && (chatType !== "private" || author.bot || author.id === location.chatId) &&
        optionalContext(() => supportedForwardedParent(reply))))) {
      if (author?.bot && !Object.hasOwn(reply, "sender_chat")) replyBotId = author.id;
      topic = topicObservation(reply, original.messageId, original.topicId);
      const content = referencedContent(reply);
      referenceBody = content?.body;
      const hasMedia = primaryMedia.some(k => k in reply);
      // Do not supply the author evidence needed to resolve a protected parent to local bytes.
      const protectedMedia = hasMedia && (reply.has_protected_content || object(reply.chat).has_protected_content || chat.has_protected_content);
      reference = { messageId: original.messageId, origin: "telegram",
        author: author && !protectedMedia && !Object.hasOwn(reply, "sender_chat") ? { ...author.peer, id: author.id, bot: author.bot } : undefined,
        content: content ? { format: content.format, digest: digest(content.body) } : undefined,
        ...(hasMedia ? { attachment: "unavailable" as const } : {}),
        quote: selectedQuote(m.quote) };
    }
  }
  const caption = m.caption === undefined ? undefined : string(m.caption);
  const captionEntities = m.caption_entities === undefined || caption === undefined ? [] : array(m.caption_entities).map(v => entity(v, caption));
  // Never address or pair from a parallel text projection of a rich message.
  const message: TelegramMessage = { ...location, chatType, senderId: sender.id, ...(sender.bot ? { senderBot: true as const } : {}),
    context, topic, replyBotId, reference, referenceBody,
    ...(chatType === "private" && m.is_topic_message === true ? { isTopicMessage: true as const } : {}),
    ...(forwardedFrom ? { forwardedFrom } : {}),
    ...(attachment ? { attachment } : {}),
    ...(attachment && (m.has_protected_content || chat.has_protected_content) ? { protectedContent: true as const } : {}),
    text: rich ? undefined : text ?? caption, entities: rich ? [] : text === undefined ? captionEntities : entities, rich: usableRich };
  // General may have a generic reply thread. Only the native topic flag
  // identifies a forum thread; locator rejects flagged messages without an ID.
  if (message.isTopicMessage && location.topicId !== undefined && location.topicId > 1) {
    message.conversationTopic = String(location.topicId);
  } else if (chatType === "supergroup" && chat.is_forum === true) {
    if (m.is_topic_message === true && location.topicId !== undefined) {
      message.conversationTopic = String(location.topicId);
      message.topic ??= { id: location.topicId, messageId: location.messageId };
    } else message.conversationTopic = "1";
  }
  return unsupported ? { updateId, kind: "unsupported", message } : { updateId, kind, message };
}

export function authoredTelegramControl(message: TelegramMessage): boolean {
  return !message.forwardedFrom && !message.attachment;
}

/** Recognize retired consent commands without treating them as agent input. Authorization is separate. */
export function telegramLegacyConversationControl(identity: TelegramIdentity, message: TelegramMessage): boolean | undefined {
  const { text, entities } = message;
  if (!authoredTelegramControl(message) || message.chatType === "private" || message.senderBot || message.senderId === identity.botId || message.rich || !text || entities.length !== 1) return;
  const command = entities[0];
  if (command.type !== "bot_command" || command.offset !== 0 || command.length !== text.length) return;
  const match = /^\/(allow|revoke)_conversation@([A-Za-z0-9_]+)$/.exec(text);
  if (match && identity.usernames.includes(match[2].toLowerCase())) return match[1] === "allow";
}

export function telegramMessageSource(identity: TelegramIdentity, message: TelegramMessage) {
  if (message.senderId === identity.botId || (message.senderBot && message.chatType === "private")) return;
  const { chatId, topicId, messageId, senderId, triggeredAt, rich, text } = message;
  let addressing: TelegramIncoming["addressing"] | undefined;
  if (message.chatType === "private") addressing = { kind: "private" };
  else if (message.replyBotId === identity.botId) addressing = { kind: "reply" };
  else if (!message.forwardedFrom) {
    const runs = rich ? richRuns(rich) : [{ text: text ?? "", entities: message.entities }];
    for (const run of runs) {
      for (const { type, offset, length } of run.entities) {
        const end = offset + length;
        const literal = run.text.slice(offset, end);
        const match = type === "mention" ? /^@([A-Za-z0-9_]+)$/.exec(literal) :
          type === "bot_command" ? /^\/[A-Za-z0-9_]+@([A-Za-z0-9_]+)$/.exec(literal) : null;
        const name = match?.[1]?.toLowerCase();
        const after = run.text.slice(end);
        if (name && identity.usernames.includes(name) && !qualifiedSuffix.test(after) && !/^[A-Za-z0-9_]/.test(after)) {
          addressing = { kind: "username", username: name };
          break;
        }
      }
      if (addressing) break;
    }
  }
  addressing ??= { kind: "unaddressed" };
  const target = { botId: identity.botId, chatId, topicId, messageId };
  return { target, senderId, ...(message.senderBot ? { senderBot: true as const } : {}), triggeredAt, addressing,
    ...(message.forwardedFrom ? { forwardedFrom: message.forwardedFrom } : {}),
    ...(message.conversationTopic ? { conversationTopic: message.conversationTopic } : {}) };
}
export function normalizeTelegramMessage(identity: TelegramIdentity, message: TelegramMessage): TelegramRequest | undefined {
  const body = message.rich ? JSON.stringify(message.rich) : message.text ?? "";
  const source = telegramMessageSource(identity, message);
  if ((!body.trim() && !message.attachment) || !source) return;
  return { provider: "telegram", id: telegramEventId(source.target), ...source, body,
    context: message.context ? { ...message.context, botUsername: identity.username } : undefined,
    reference: message.reference, referenceBody: message.referenceBody,
    ...(message.attachment ? { attachment: message.attachment } : {}),
    ...(message.attachment && message.protectedContent ? { protectedContent: true as const } : {}),
    format: message.rich ? "rich" : "text", ...(message.rich ? {} : { entities: message.entities }) };
}

export type TelegramPollOptions = {
  signal: AbortSignal;
  /** Throw if account, credential or lifecycle generation is no longer current. */
  fence(): void | Promise<void>;
  /** Resolve only after durable handling or an intentional skip. Reject to hold the update. */
  handle(update: TelegramUpdate, raw: unknown): void | Promise<void>;
  onContact?(): void;
  onError?(error: TelegramError): void;
  allowedUpdates?: readonly TelegramUpdateKind[];
  /** A just-moved bot may briefly overlap the revoked receiver's last poll. */
  retryInitialConflict?: boolean;
  /** Stop after the handled update, acknowledging only the processed prefix. */
  shouldStop?(): boolean;
};

export async function waitTelegramRetry(signal: AbortSignal, failures: number, error?: TelegramError): Promise<void> {
  const retry = error?.retryAfter;
  const wait = retry === undefined ? Math.min(30_000, 500 * 2 ** Math.min(failures, 6)) : retry * 1000;
  // Node's timers clamp huge delays to 1ms; honor server cooldown in chunks.
  for (let remaining = wait; remaining > 0 && !signal.aborted; remaining -= 60_000) {
    await timers.setTimeout(Math.min(remaining, 60_000), undefined, { signal }).catch(() => undefined);
  }
}

export async function pollTelegram(client: TelegramClient, options: TelegramPollOptions): Promise<void> {
  const { signal, fence, handle, onContact, onError, shouldStop, allowedUpdates = ["message"] } = options;
  let prefix: { id: number; wall: number; monotonic: number } | undefined;
  let hold = false;
  let failures = 0;
  let contacted = false;
  const conflictUntil = options.retryInitialConflict ? performance.now() + 40_000 : 0;
  const backoff = (error?: TelegramError) => waitTelegramRetry(signal, error?.retryAfter === undefined ? failures++ : failures, error);
  while (!signal.aborted) {
    await fence();
    if (signal.aborted) return;
    const stale = prefix && (Date.now() - prefix.wall >= MAX_ACK_AGE || Date.now() < prefix.wall ||
      performance.now() - prefix.monotonic >= MAX_ACK_AGE);
    const offset = prefix && !stale ? prefix.id + 1 : undefined;
    const completed = shouldStop?.() === true;
    if (completed && offset === undefined) return;
    prefix = undefined;
    let batch: Awaited<ReturnType<TelegramClient["getUpdates"]>>;
    const wall = Date.now();
    const monotonic = performance.now();
    try {
      batch = await client.getUpdates(allowedUpdates, offset, signal);
    } catch (error) {
      if (signal.aborted) return;
      const failure = error instanceof TelegramError ? error : new TelegramError("unavailable");
      await fence();
      if (failure.kind === "conflict" && !contacted && !completed && performance.now() < conflictUntil) {
        await waitTelegramRetry(signal, Math.min(failures++, 3));
        continue;
      }
      onError?.(failure);
      if (completed) return;
      if (["credential", "conflict", "invalid_request", "rejected"].includes(failure.kind)) throw failure;
      hold = false;
      await backoff(failure);
      continue;
    }
    if (signal.aborted) return;
    await fence();
    if (signal.aborted) return;
    contacted = true;
    onContact?.();
    if (completed) return;
    // ACK a processed prefix promptly even on a hold. Back off before retrying
    // its blocked suffix, including when that suffix came back in the ACK response.
    if (hold) await backoff();
    hold = false;
    for (const raw of batch) {
      if (signal.aborted) return;
      await fence();
      if (signal.aborted) return;
      let cooldown: TelegramError | undefined;
      try {
        const update = decodeUpdate(raw, allowedUpdates);
        if (update.kind === "callback") {
          // Clear the spinner before admission (which may wait for publication registration).
          try { await client.answerCallbackQuery(update.queryId, signal); }
          catch (error) {
            if (!(error instanceof TelegramError) || error.kind === "credential" || error.kind === "conflict") throw error;
            if (error.kind === "rate_limited") {
              cooldown = error;
              onError?.(error);
            }
          }
          if (signal.aborted) return;
          await fence();
          if (signal.aborted) return;
        }
        await handle(update, raw.value);
      } catch (error) {
        if (signal.aborted) return;
        const failure = error instanceof TelegramError ? error : new TelegramError("held");
        onError?.(failure);
        if (failure.kind === "credential" || failure.kind === "conflict") throw failure;
        hold = true;
        break;
      } finally {
        // Even a held update must not cause another answer or offset ACK during cooldown.
        if (cooldown) await backoff(cooldown);
      }
      prefix = { id: raw.updateId, wall, monotonic };
      if (shouldStop?.()) break;
    }
    if (!hold) failures = 0;
    if (hold && !prefix) { await backoff(); hold = false; }
  }
}
