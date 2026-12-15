import {
  digest, nonempty, object, onlyKeys, sha256, timestamp, validFileArtifact, validChoiceRows, submittedContext,
  type FileArtifact, type ProviderState, type RecordBase,
} from "../core/model.ts";

export type DiscordGrant = { channelId: string; guildId?: string; mode: "addressed" | "all" };
export type DiscordPolicy = {
  operatorId: string;
  senderIds: string[];
  channels: DiscordGrant[];
  writesEnabled: boolean;
  uploadsEnabled: boolean;
  activityEnabled: boolean;
};
export type DiscordConfig = DiscordPolicy & {
  botId: string;
  applicationId: string;
  assignmentId: string;
  credentialGeneration: string;
  policyRevision: string;
};
export type DiscordBinding = { active: boolean; config: DiscordConfig };
export type DiscordTarget = { botId: string; channelId: string; messageId?: string };
export type DiscordMessageTarget = DiscordTarget & { messageId: string };
export type DiscordAttachment = { id: string; name: string; size: number } & (
  | { status: "available"; artifact: FileArtifact }
  | { status: "unavailable"; reason: "size" | "budget" | "download" | "invalid" }
);
export type DiscordReference = {
  kind: "reply" | "forward" | "target";
  messageId: string;
  channelId: string;
  guildId?: string;
  senderId?: string;
  digest?: string;
  attachments?: DiscordAttachment[];
};
type DiscordOrigin = {
  provider: "discord";
  id: string;
  assignmentId: string;
  policyRevision: string;
  target: DiscordMessageTarget;
  guildId?: string;
  publicParentId?: string;
  senderId: string;
  senderBot: boolean;
  reference?: DiscordReference;
};
export type DiscordSource = DiscordOrigin & (
  | { kind: "message"; addressed: boolean; attachments?: DiscordAttachment[] }
  | { kind: "reaction"; sessionDigest: string; sequence: number; emoji: string; transition: "add" | "remove" }
  | { kind: "interaction"; interactionId: string; applicationId: string; customId: string }
);
export type DiscordRecord = RecordBase & { source: DiscordSource; feedback?: { status: "pending" | "applied" | "failed" } };
export type DiscordReply = {
  provider: "discord";
  id: string;
  assignmentId: string;
  target: DiscordTarget;
  bodyDigest: string;
  bodyStored: true;
  attachment?: { artifact: FileArtifact };
  buttons?: string[][];
  startedAt: string;
} & (
  | { status: "publishing" | "failed" }
  | { status: "uncertain"; reviewedAt?: string }
  | { status: "published"; result: DiscordMessageTarget; publishedAt: string }
);

export function isDiscordSnowflake(value: unknown): value is string {
  return nonempty(value) && /^[1-9]\d{0,19}$/.test(value) && (value.length < 20 || value <= "18446744073709551615");
}

export function isDiscordPolicy(value: unknown): value is DiscordPolicy {
  return object(value) && onlyKeys(value, "operatorId", "senderIds", "channels", "writesEnabled", "uploadsEnabled", "activityEnabled") &&
    isDiscordSnowflake(value.operatorId) && Array.isArray(value.senderIds) && value.senderIds.every(isDiscordSnowflake) &&
    new Set(value.senderIds).size === value.senderIds.length && Array.isArray(value.channels) &&
    value.channels.every(c => object(c) && onlyKeys(c, "channelId", "guildId", "mode") && isDiscordSnowflake(c.channelId) &&
      (c.guildId === undefined || isDiscordSnowflake(c.guildId)) && (c.mode === "addressed" || c.mode === "all")) &&
    new Set(value.channels.map(c => c.channelId)).size === value.channels.length &&
    typeof value.writesEnabled === "boolean" && typeof value.uploadsEnabled === "boolean" && typeof value.activityEnabled === "boolean";
}

function generation(value: unknown): value is string {
  return nonempty(value) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

export function isDiscordConfig(value: unknown): value is DiscordConfig {
  if (!object(value)) return false;
  const { botId, applicationId, assignmentId, credentialGeneration, policyRevision, ...policy } = value;
  return isDiscordSnowflake(botId) && isDiscordSnowflake(applicationId) && generation(assignmentId) &&
    generation(credentialGeneration) && generation(policyRevision) && isDiscordPolicy(policy) && policy.operatorId !== botId;
}

export function validateDiscordBinding(binding: unknown): asserts binding is DiscordBinding | undefined {
  if (binding === undefined) return;
  if (!object(binding) || !onlyKeys(binding, "active", "config") || typeof binding.active !== "boolean" || !isDiscordConfig(binding.config)) {
    throw new Error("Invalid Discord binding");
  }
}

export function discordReference(target: DiscordTarget) {
  return "discord:" + target.botId + ":" + target.channelId + (target.messageId === undefined ? "" : ":" + target.messageId);
}

export function discordEventId(source: DiscordSource) {
  const prefix = "discord:" + source.target.botId + ":" + source.kind + ":";
  if (source.kind === "message") return prefix + source.target.messageId;
  if (source.kind === "interaction") return prefix + source.interactionId;
  return prefix + digest(JSON.stringify([source.sessionDigest, source.sequence, source.target.channelId,
    source.target.messageId, source.senderId, source.emoji, source.transition]));
}

export function discordButtonId(reply: DiscordReply, row: number, column: number) {
  return digest(JSON.stringify([reply.assignmentId, reply.id, discordReference(reply.target), reply.bodyDigest, row, column]));
}

export function validDiscordButtons(value: unknown): value is string[][] {
  return validChoiceRows(value, 5, 25, 80) && value.every(row => row.length <= 5);
}

function validTarget(target: unknown): target is DiscordTarget {
  return object(target) && onlyKeys(target, "botId", "channelId", "messageId") && isDiscordSnowflake(target.botId) &&
    isDiscordSnowflake(target.channelId) && (target.messageId === undefined || isDiscordSnowflake(target.messageId));
}

export function validDiscordReply(reply: unknown, id: string): reply is DiscordReply {
  if (!object(reply) || reply.provider !== "discord" || !id.trim() || reply.id !== id || !generation(reply.assignmentId) ||
    !validTarget(reply.target) || !sha256(reply.bodyDigest) || reply.bodyStored !== true || !timestamp(reply.startedAt) ||
    (reply.attachment !== undefined && (!object(reply.attachment) || !onlyKeys(reply.attachment, "artifact") ||
      !validFileArtifact(reply.attachment.artifact))) || (reply.buttons !== undefined && !validDiscordButtons(reply.buttons))) return false;
  const keys = ["provider", "id", "assignmentId", "target", "bodyDigest", "bodyStored", "attachment", "buttons", "startedAt", "status"];
  if (reply.status === "published") return onlyKeys(reply, ...keys, "result", "publishedAt") && timestamp(reply.publishedAt) &&
    validTarget(reply.result) && !!reply.result.messageId && reply.target.botId === reply.result.botId &&
    reply.target.channelId === reply.result.channelId && reply.result.messageId !== reply.target.messageId;
  if (reply.status === "uncertain") return onlyKeys(reply, ...keys, "reviewedAt") &&
    (reply.reviewedAt === undefined || timestamp(reply.reviewedAt));
  return (reply.status === "publishing" || reply.status === "failed") && onlyKeys(reply, ...keys);
}

function validAttachment(a: unknown): a is DiscordAttachment {
  if (!object(a) || !isDiscordSnowflake(a.id) || !nonempty(a.name) || typeof a.size !== "number" ||
    !Number.isSafeInteger(a.size) || a.size < 0) return false;
  const keys = ["id", "name", "size", "status"];
  if (a.status === "available") return onlyKeys(a, ...keys, "artifact") && validFileArtifact(a.artifact) && a.artifact.size === a.size;
  return a.status === "unavailable" && onlyKeys(a, ...keys, "reason") &&
    ["size", "budget", "download", "invalid"].some(reason => reason === a.reason);
}

function validAttachments(value: unknown) {
  return Array.isArray(value) && value.length > 0 && value.every(validAttachment) && new Set(value.map(a => a.id)).size === value.length;
}

export function discordFiles(source: DiscordSource) {
  const own = source.kind === "message" ? source.attachments : undefined;
  return [...own ?? [], ...source.reference?.attachments ?? []].flatMap(a => a.status === "available" ? [a.artifact] : []);
}

function validReference(ref: unknown): ref is DiscordReference {
  return object(ref) && onlyKeys(ref, "kind", "messageId", "channelId", "guildId", "senderId", "digest", "attachments") &&
    (ref.attachments === undefined || (sha256(ref.digest) && validAttachments(ref.attachments))) &&
    (ref.kind === "reply" || ref.kind === "forward" || ref.kind === "target") &&
    isDiscordSnowflake(ref.messageId) && isDiscordSnowflake(ref.channelId) &&
    (ref.guildId === undefined || isDiscordSnowflake(ref.guildId)) && (ref.senderId === undefined || isDiscordSnowflake(ref.senderId)) &&
    (ref.digest === undefined || sha256(ref.digest));
}

export function validDiscordSource(v: unknown, id: string): v is DiscordSource {
  if (!object(v) || v.provider !== "discord" || v.id !== id || !generation(v.assignmentId) || !generation(v.policyRevision) ||
    !validTarget(v.target) || !v.target.messageId || !isDiscordSnowflake(v.senderId) || v.senderId === v.target.botId ||
    typeof v.senderBot !== "boolean" || (v.guildId !== undefined && !isDiscordSnowflake(v.guildId)) ||
    (v.publicParentId !== undefined && (!v.guildId || !isDiscordSnowflake(v.publicParentId) || v.publicParentId === v.target.channelId)) ||
    (v.reference !== undefined && !validReference(v.reference))) return false;
  const keys = ["provider", "id", "assignmentId", "policyRevision", "target", "guildId", "publicParentId", "senderId", "senderBot", "reference", "kind"];
  if (v.kind === "message") {
    if (!onlyKeys(v, ...keys, "addressed", "attachments") || typeof v.addressed !== "boolean" || v.reference?.kind === "target" ||
      (v.reference?.kind === "reply" && (v.reference.channelId !== v.target.channelId || v.reference.guildId !== v.guildId)) ||
      v.reference?.messageId === v.target.messageId || (v.attachments !== undefined && !validAttachments(v.attachments))) return false;
  } else {
    if (v.senderBot || v.reference?.kind !== "target" || !v.reference.digest || v.reference.messageId !== v.target.messageId ||
      v.reference.channelId !== v.target.channelId || v.reference.guildId !== v.guildId) return false;
    if (v.kind === "reaction") {
      if (!onlyKeys(v, ...keys, "sessionDigest", "sequence", "emoji", "transition") || !sha256(v.sessionDigest) ||
        typeof v.sequence !== "number" || !Number.isSafeInteger(v.sequence) || v.sequence < 0 || !nonempty(v.emoji) ||
        (v.transition !== "add" && v.transition !== "remove")) return false;
    } else if (v.kind !== "interaction" || !onlyKeys(v, ...keys, "interactionId", "applicationId", "customId") ||
      !isDiscordSnowflake(v.interactionId) || !isDiscordSnowflake(v.applicationId) || !sha256(v.customId)) return false;
  }
  return discordEventId(v as DiscordSource) === id;
}

export function matchesDiscordDelivery(source: DiscordSource, config: DiscordConfig) {
  if (source.target.botId !== config.botId || source.assignmentId !== config.assignmentId ||
    (source.kind === "interaction" && source.applicationId !== config.applicationId) ||
    (!source.senderBot && source.senderId !== config.operatorId && !config.senderIds.includes(source.senderId))) return false;
  const channel = config.channels.find(c => c.channelId === source.target.channelId) ??
    config.channels.find(c => c.channelId === source.publicParentId);
  return !!channel && channel.guildId === source.guildId && (source.kind !== "message" ||
    channel.mode === "all" || (!source.senderBot && (!source.guildId || source.addressed)));
}

export function discordPublication(state: ProviderState, target: DiscordMessageTarget, assignmentId: string) {
  return Object.values(state.replies).find((reply): reply is DiscordReply & { status: "published" } =>
    reply.provider === "discord" && reply.status === "published" && reply.assignmentId === assignmentId &&
    discordReference(reply.result) === discordReference(target));
}

function discordOriginal(state: ProviderState, target: DiscordMessageTarget, assignmentId: string) {
  const record = state.messages?.["discord:" + target.botId + ":message:" + target.messageId];
  return record?.source?.provider === "discord" && record.source.kind === "message" && record.source.assignmentId === assignmentId &&
    record.source.target.channelId === target.channelId ? record : undefined;
}

export function resolveDiscordDestination(state: ProviderState, destination: string): DiscordTarget | undefined {
  const config = state.discord?.config;
  if (!config) return;
  const [provider, botId, channelId, messageId] = destination.split(":");
  const target = { botId, channelId, ...(messageId && { messageId }) };
  if (provider !== "discord" || botId !== config.botId || !validTarget(target) || discordReference(target) !== destination) return;
  const explicit = config.channels.some(c => c.channelId === channelId);
  if (!messageId) return explicit ? target : undefined;
  const original = discordOriginal(state, { ...target, messageId }, config.assignmentId);
  if (original?.source.provider === "discord" && original.status !== "discarded" && matchesDiscordDelivery(original.source, config)) return target;
  if (discordPublication(state, { ...target, messageId }, config.assignmentId) && (explicit ||
    Object.values(state.messages).some(({ source }) => source.provider === "discord" && source.target.channelId === channelId &&
      matchesDiscordDelivery(source, config)))) return target;
}

export function authorizedDiscordIntent(state: ProviderState, reply: DiscordReply) {
  const config = state.discord?.config;
  return state.discord?.active && config?.writesEnabled && config.assignmentId === reply.assignmentId &&
    (!reply.attachment || config.uploadsEnabled) && !!resolveDiscordDestination(state, discordReference(reply.target));
}

export function validateDiscordRecord(record: Record<string, unknown>, source: DiscordSource, state: ProviderState) {
  const feedback = record.feedback;
  if (!onlyKeys(record, "messageId", "deliveryId", "artifactPath", "fileName", "contentDigest", "status", "receivedAt",
    "dispatchedAt", "deliveredAt", "envelopeDigest", "source", "feedback") ||
    (feedback !== undefined && (source.kind !== "message" || record.status !== "delivered" || !object(feedback) ||
      !onlyKeys(feedback, "status") || !["pending", "applied", "failed"].some(status => status === feedback.status)))) {
    throw new Error("Invalid Discord record");
  }
  if (source.kind === "message") return;
  const publication = discordPublication(state, source.target, source.assignmentId);
  const original = discordOriginal(state, source.target, source.assignmentId);
  if (!source.reference?.digest || source.reference.digest !== (publication?.bodyDigest ?? original?.contentDigest)) {
    throw new Error("Invalid Discord target");
  }
  if (source.kind === "interaction" && !publication?.buttons?.some((row, i) => row.some((label, j) =>
    discordButtonId(publication, i, j) === source.customId && digest(label) === record.contentDigest))) {
    throw new Error("Invalid Discord choice");
  }
}

export function discordEnvelope(source: DiscordSource, deliveryId: string, body: string, path: string, referenceBody?: string,
  filePath?: (ref: FileArtifact) => string, referencePath?: string) {
  if (source.reference?.digest !== (referenceBody === undefined ? undefined : digest(referenceBody))) {
    throw new Error("Discord referenced content is unavailable");
  }
  const context = referenceBody === undefined ? [] : source.reference?.kind === "target" && source.reference.senderId === source.target.botId
    ? submittedContext(referenceBody, source.reference.digest!, referencePath)
    : ["Referenced context: " + JSON.stringify({ path: referencePath, body: referenceBody })];
  const url = "https://discord.com/channels/" + (source.guildId ?? "@me") + "/" + source.target.channelId + "/" + source.target.messageId;
  return ["Discord " + source.kind + (source.senderBot ? " (passive peer context)" : ""),
    "Delivery: " + deliveryId, "Reply: " + discordReference(source.target), "Message: " + url,
    "Source: " + JSON.stringify(source), "Artifact: " + JSON.stringify(path),
    ...discordFiles(source).map(ref => "Attachment: " + JSON.stringify({ ...ref, path: filePath?.(ref) })),
    ...context,
    "", body].join("\n");
}
