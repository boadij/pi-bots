import {
  digest, nonempty, object, onlyKeys, sha256, submittedContext, timestamp, validChoiceRows, validFileArtifact,
  type FileArtifact, type ProviderRecord, type ProviderReply, type RecordBase,
} from "../core/model.ts";

export type SlackIdentity = { teamId: string; appId: string; botId: string; userId: string };
export type SlackAccount = SlackIdentity & { name: string };
export type SlackGrant = { channelId: string; mode: "addressed" | "all" };
export type SlackPolicy = {
  operatorId: string;
  senderIds: string[];
  channels: SlackGrant[];
  writesEnabled: boolean;
  uploadsEnabled: boolean;
  activityEnabled: boolean; // Legacy field retained verbatim for registration and move compatibility.
};
export type SlackConfig = SlackPolicy & SlackIdentity & {
  assignmentId: string;
  credentialGeneration: string;
  policyRevision: string;
};
export type SlackBinding = { active: boolean; config: SlackConfig };
export type SlackTarget = Pick<SlackIdentity, "teamId" | "appId"> & { channelId: string; threadTs?: string };
export type SlackMessageTarget = SlackTarget & { ts: string };
export type SlackFileTarget = SlackTarget & { fileId: string };
export type SlackAttachment = { id: string; name: string; size: number } & (
  | { status: "available"; artifact: FileArtifact }
  | { status: "unavailable"; reason: "size" | "budget" | "download" | "invalid" }
);
export type SlackSource = {
  provider: "slack";
  id: string;
  assignmentId: string;
  policyRevision: string;
  target: SlackMessageTarget;
  senderId: string;
  senderBot: boolean;
} & (
  | { kind: "message"; eventId: string; addressed: boolean; attachments?: SlackAttachment[]; reference?: never }
  | { kind: "reaction"; eventId: string; emoji: string; transition: "add" | "remove"; reference: { digest: string } }
  | { kind: "interaction"; actionTs: string; actionId: string; reference: { digest: string } }
);
export type SlackRecord = RecordBase & { source: SlackSource; feedback?: { status: "pending" | "applied" | "failed" } };
export type SlackReply = {
  provider: "slack";
  id: string;
  assignmentId: string;
  target: SlackTarget;
  bodyDigest: string;
  bodyStored: true;
  attachment?: { artifact: FileArtifact };
  fileId?: string;
  buttons?: string[][];
  startedAt: string;
} & (
  | { status: "publishing" | "failed" }
  | { status: "uncertain"; reviewedAt?: string }
  | { status: "published"; result: SlackMessageTarget | SlackFileTarget; publishedAt: string }
);

export const isSlackTeamId = (v: unknown): v is string => nonempty(v) && /^T[A-Z0-9]{1,63}$/.test(v);
export const isSlackAppId = (v: unknown): v is string => nonempty(v) && /^A[A-Z0-9]{1,63}$/.test(v);
export const isSlackBotId = (v: unknown): v is string => nonempty(v) && /^B[A-Z0-9]{1,63}$/.test(v);
export const isSlackUserId = (v: unknown): v is string => nonempty(v) && /^[UW][A-Z0-9]{1,63}$/.test(v) && v !== "USLACKBOT";
export const isSlackChannelId = (v: unknown): v is string => nonempty(v) && /^[CDG][A-Z0-9]{1,63}$/.test(v);
export const isSlackFileId = (v: unknown): v is string => nonempty(v) && /^F[A-Z0-9]{1,63}$/.test(v);
export const isSlackTs = (v: unknown): v is string => nonempty(v) && /^[1-9]\d{9}\.\d{6}$/.test(v);
export const isSlackEventId = (v: unknown): v is string => nonempty(v) && /^Ev[A-Z0-9]{1,63}$/.test(v);

export function slackAccountKey({ teamId, appId }: Pick<SlackIdentity, "teamId" | "appId">) {
  if (!isSlackTeamId(teamId) || !isSlackAppId(appId)) throw new Error("Invalid Slack account key");
  return teamId + "-" + appId;
}

export function isSlackAccountKey(value: unknown): value is string {
  if (!nonempty(value)) return false;
  const [teamId, appId, extra] = value.split("-");
  return extra === undefined && isSlackTeamId(teamId) && isSlackAppId(appId);
}

export function isSlackIdentity(value: unknown): value is SlackIdentity {
  return object(value) && onlyKeys(value, "teamId", "appId", "botId", "userId") && isSlackTeamId(value.teamId) &&
    isSlackAppId(value.appId) && isSlackBotId(value.botId) && isSlackUserId(value.userId);
}

export function isSlackAccount(value: unknown): value is SlackAccount {
  if (!object(value)) return false;
  const { name, ...identity } = value;
  return isSlackIdentity(identity) && nonempty(name) && !!name.trim() && !/[\p{Cc}\p{Cs}]/u.test(name);
}

// A D grant must be verified natively as the operator's one-to-one IM before saving and at runtime.
// C/G grants require native channel membership; a prefix alone cannot exclude an MPIM or shared channel.
export function isSlackPolicy(value: unknown): value is SlackPolicy {
  return object(value) && onlyKeys(value, "operatorId", "senderIds", "channels", "writesEnabled", "uploadsEnabled", "activityEnabled") &&
    isSlackUserId(value.operatorId) && Array.isArray(value.senderIds) && value.senderIds.every(isSlackUserId) &&
    new Set(value.senderIds).size === value.senderIds.length && Array.isArray(value.channels) &&
    value.channels.every(c => object(c) && onlyKeys(c, "channelId", "mode") && isSlackChannelId(c.channelId) &&
      (c.mode === "addressed" || (c.mode === "all" && !c.channelId.startsWith("D")))) &&
    new Set(value.channels.map(c => c.channelId)).size === value.channels.length &&
    typeof value.writesEnabled === "boolean" && typeof value.uploadsEnabled === "boolean" && typeof value.activityEnabled === "boolean";
}

function generation(value: unknown) {
  return nonempty(value) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

export function isSlackConfig(value: unknown): value is SlackConfig {
  if (!object(value)) return false;
  const { teamId, appId, botId, userId, assignmentId, credentialGeneration, policyRevision, ...policy } = value;
  return isSlackIdentity({ teamId, appId, botId, userId }) && generation(assignmentId) && generation(credentialGeneration) &&
    generation(policyRevision) && isSlackPolicy(policy) && policy.operatorId !== userId && !policy.senderIds.some(id => id === userId);
}

export function validateSlackBinding(binding: unknown): asserts binding is SlackBinding | undefined {
  if (binding !== undefined && (!object(binding) || !onlyKeys(binding, "active", "config") ||
    typeof binding.active !== "boolean" || !isSlackConfig(binding.config))) throw new Error("Invalid Slack binding");
}

export function slackReference(target: SlackTarget) {
  return ["slack", target.teamId, target.appId, target.channelId, ...(target.threadTs === undefined ? [] : [target.threadTs])].join(":");
}

export function slackReplyTarget({ teamId, appId, channelId, ts, threadTs }: SlackMessageTarget): SlackTarget {
  return { teamId, appId, channelId, threadTs: threadTs ?? ts };
}

export function validSlackTarget(v: unknown): v is SlackTarget {
  return object(v) && onlyKeys(v, "teamId", "appId", "channelId", "threadTs") && isSlackTeamId(v.teamId) &&
    isSlackAppId(v.appId) && isSlackChannelId(v.channelId) && (v.threadTs === undefined || isSlackTs(v.threadTs));
}

export function validSlackMessageTarget(v: unknown): v is SlackMessageTarget {
  if (!object(v)) return false;
  const { ts, ...target } = v;
  return isSlackTs(ts) && validSlackTarget(target) && (!target.threadTs || target.threadTs < ts);
}

export function parseSlackReference(value: string): SlackTarget | undefined {
  const [, teamId, appId, channelId, threadTs] = value.split(":");
  const target = { teamId, appId, channelId, ...(threadTs && { threadTs }) };
  if (validSlackTarget(target) && slackReference(target) === value) return target;
}

export function slackEventId(source: { target: SlackMessageTarget } & (
  | { kind: "message" | "reaction"; eventId: string }
  | { kind: "interaction"; actionTs: string; actionId: string; senderId: string }
)) {
  const prefix = "slack:" + slackAccountKey(source.target) + ":";
  return source.kind === "interaction" ? prefix + "interaction:" + digest(JSON.stringify([slackReference(source.target),
    source.target.ts, source.senderId, source.actionId, source.actionTs])) : prefix + source.eventId;
}

export function slackButtonId(reply: SlackReply, row: number, column: number) {
  return digest(JSON.stringify([reply.assignmentId, reply.id, slackReference(reply.target), reply.bodyDigest, row, column]));
}

export function validSlackButtons(value: unknown): value is string[][] {
  return validChoiceRows(value, 5, 25, 75);
}

export function validSlackReply(reply: unknown, id: string): reply is SlackReply {
  if (!object(reply) || reply.provider !== "slack" || !id.trim() || reply.id !== id || !generation(reply.assignmentId) ||
    !validSlackTarget(reply.target) || !sha256(reply.bodyDigest) || reply.bodyStored !== true || !timestamp(reply.startedAt) ||
    (reply.attachment !== undefined && (!object(reply.attachment) || !onlyKeys(reply.attachment, "artifact") ||
      !validFileArtifact(reply.attachment.artifact))) ||
    (reply.fileId !== undefined && (reply.attachment === undefined || !isSlackFileId(reply.fileId))) ||
    (reply.buttons !== undefined && (reply.attachment !== undefined || !validSlackButtons(reply.buttons)))) return false;
  const keys = ["provider", "id", "assignmentId", "target", "bodyDigest", "bodyStored", "attachment", "fileId", "buttons", "startedAt", "status"];
  if (reply.status === "published") {
    if (!onlyKeys(reply, ...keys, "result", "publishedAt") || !timestamp(reply.publishedAt) || !object(reply.result)) return false;
    if (reply.attachment === undefined) return validSlackMessageTarget(reply.result) && slackReference(reply.target) === slackReference(reply.result);
    const { fileId, ...target } = reply.result;
    return reply.fileId !== undefined && fileId === reply.fileId && validSlackTarget(target) && slackReference(reply.target) === slackReference(target);
  }
  if (reply.status === "uncertain") return onlyKeys(reply, ...keys, "reviewedAt") &&
    (reply.reviewedAt === undefined || timestamp(reply.reviewedAt));
  return (reply.status === "publishing" || reply.status === "failed") && onlyKeys(reply, ...keys);
}

// Pass the event actor, never the author of an interaction's originating publication.
// A user ID alone is not proof of humanity: bot users also have U IDs.
export function classifySlackSender(event: unknown, account: SlackIdentity, user?: unknown) {
  if (!object(event) || event.user === account.userId || event.app_id === account.appId ||
    (event.subtype !== undefined && event.subtype !== "bot_message" && event.subtype !== "file_share" && event.subtype !== "thread_broadcast") ||
    (event.team !== undefined && event.team !== account.teamId)) return;
  const profile = event.bot_profile;
  if (profile !== undefined && (!object(profile) || !isSlackBotId(profile.id) || profile.app_id === account.appId ||
    (profile.team_id !== undefined && profile.team_id !== account.teamId) ||
    (event.bot_id !== undefined && event.bot_id !== profile.id))) return;
  const botId = event.bot_id === undefined ? profile?.id : event.bot_id;
  if (botId !== undefined) {
    if (isSlackBotId(botId) && botId !== account.botId) return { senderId: botId, senderBot: true };
    return;
  }
  if (event.app_id !== undefined || event.subtype === "bot_message" || !isSlackUserId(event.user) || !object(user) ||
    user.id !== event.user || user.team_id !== account.teamId || user.deleted !== false || user.is_bot !== false ||
    user.is_app_user !== false || user.is_workflow_bot || (object(user.profile) && (user.profile.bot_id || user.profile.api_app_id))) return;
  return { senderId: event.user, senderBot: false };
}

function validAttachment(a: unknown): a is SlackAttachment {
  if (!object(a) || !isSlackFileId(a.id) || !nonempty(a.name) || typeof a.size !== "number" ||
    !Number.isSafeInteger(a.size) || a.size < 0) return false;
  const keys = ["id", "name", "size", "status"];
  if (a.status === "available") return onlyKeys(a, ...keys, "artifact") && validFileArtifact(a.artifact) && a.artifact.size === a.size;
  return a.status === "unavailable" && onlyKeys(a, ...keys, "reason") &&
    ["size", "budget", "download", "invalid"].some(reason => reason === a.reason);
}

export function slackFiles(source: SlackSource) {
  return source.kind === "message" ? source.attachments?.flatMap(a => a.status === "available" ? [a.artifact] : []) ?? [] : [];
}

export function validSlackSource(v: unknown, id: string): v is SlackSource {
  if (!object(v) || v.provider !== "slack" || v.id !== id || !generation(v.assignmentId) || !generation(v.policyRevision) ||
    !validSlackMessageTarget(v.target) || typeof v.senderBot !== "boolean" ||
    (v.senderBot ? !isSlackBotId(v.senderId) || v.target.channelId.startsWith("D") : !isSlackUserId(v.senderId))) return false;
  const keys = ["provider", "id", "assignmentId", "policyRevision", "target", "senderId", "senderBot", "kind"];
  if (v.kind === "message") {
    if (!onlyKeys(v, ...keys, "eventId", "addressed", "attachments") || !isSlackEventId(v.eventId) || typeof v.addressed !== "boolean" ||
      (v.attachments !== undefined && (!Array.isArray(v.attachments) || !v.attachments.length || !v.attachments.every(validAttachment) ||
        new Set(v.attachments.map(a => a.id)).size !== v.attachments.length))) return false;
  } else {
    if (v.senderBot || !object(v.reference) || !onlyKeys(v.reference, "digest") || !sha256(v.reference.digest)) return false;
    if (v.kind === "reaction") {
      if (!onlyKeys(v, ...keys, "eventId", "reference", "emoji", "transition") || !isSlackEventId(v.eventId) ||
        !nonempty(v.emoji) || (v.transition !== "add" && v.transition !== "remove")) return false;
    } else if (v.kind !== "interaction" || !onlyKeys(v, ...keys, "reference", "actionTs", "actionId") ||
      !isSlackTs(v.actionTs) || !sha256(v.actionId)) return false;
  }
  return slackEventId(v as SlackSource) === id;
}

// Admission additionally checks the captured policy revision. Re-evaluate accepted history under current grants.
export function matchesSlackDelivery(source: SlackSource, config: SlackConfig) {
  const { teamId, appId, channelId } = source.target;
  const grant = config.channels.find(c => c.channelId === channelId);
  if (!grant || teamId !== config.teamId || appId !== config.appId || source.assignmentId !== config.assignmentId ||
    source.senderId === config.botId || source.senderId === config.userId) return false;
  if (channelId.startsWith("D")) return !source.senderBot && source.senderId === config.operatorId;
  if (source.senderBot) return source.kind === "message" && grant.mode === "all";
  return (source.senderId === config.operatorId || config.senderIds.includes(source.senderId)) &&
    (source.kind !== "message" || source.addressed || grant.mode === "all");
}

// Read only validated inbox history. The binding is optional after disconnect.
type SlackHistory = {
  slack?: SlackBinding;
  messages: Record<string, SlackRecord | ProviderRecord>;
  replies: Record<string, SlackReply | ProviderReply>;
};

export function slackPublication(state: SlackHistory, target: SlackMessageTarget, assignmentId: string) {
  return Object.values(state.replies).find((reply): reply is SlackReply & { status: "published"; result: SlackMessageTarget } =>
    reply.provider === "slack" && reply.status === "published" && reply.assignmentId === assignmentId &&
    "ts" in reply.result && reply.result.ts === target.ts && slackReference(reply.result) === slackReference(target));
}

export function resolveSlackDestination(state: SlackHistory, destination: string): SlackTarget | undefined {
  const config = state.slack?.config, target = parseSlackReference(destination);
  if (!config || !target || target.teamId !== config.teamId || target.appId !== config.appId ||
    !config.channels.some(c => c.channelId === target.channelId)) return;
  if (!target.threadTs || Object.values(state.messages).some(({ source, status }) => source.provider === "slack" &&
    status !== "discarded" && source.kind === "message" && matchesSlackDelivery(source, config) &&
    slackReference(slackReplyTarget(source.target)) === destination) || Object.values(state.replies).some(reply =>
    reply.provider === "slack" && reply.status === "published" && reply.assignmentId === config.assignmentId &&
    "ts" in reply.result && slackReference(slackReplyTarget(reply.result)) === destination)) return target;
}

export function authorizedSlackIntent(state: SlackHistory, reply: SlackReply) {
  const config = state.slack?.config;
  return !!state.slack?.active && !!config?.writesEnabled && config.assignmentId === reply.assignmentId &&
    (!(reply.attachment || reply.fileId) || config.uploadsEnabled) && !!resolveSlackDestination(state, slackReference(reply.target));
}

export function validateSlackRecord(record: Record<string, unknown>, source: SlackSource, state: SlackHistory) {
  const feedback = record.feedback;
  if (!onlyKeys(record, "messageId", "deliveryId", "artifactPath", "fileName", "contentDigest", "status", "receivedAt",
    "dispatchedAt", "deliveredAt", "envelopeDigest", "source", "feedback") ||
    (feedback !== undefined && (source.kind !== "message" || record.status !== "delivered" || !object(feedback) ||
      !onlyKeys(feedback, "status") || !["pending", "applied", "failed"].some(status => status === feedback.status)))) {
    throw new Error("Invalid Slack record");
  }
  if (source.kind === "message") return;
  const publication = slackPublication(state, source.target, source.assignmentId);
  if (source.kind === "interaction") {
    if (publication?.bodyDigest !== source.reference.digest || !publication.buttons?.some((row, i) => row.some((label, j) =>
      slackButtonId(publication, i, j) === source.actionId && digest(label) === record.contentDigest))) throw new Error("Invalid Slack choice");
  } else if (publication?.bodyDigest !== source.reference.digest && !Object.values(state.messages).some(({ source: original, contentDigest }) =>
    original.provider === "slack" && original.kind === "message" && !original.senderBot && original.assignmentId === source.assignmentId &&
    original.target.ts === source.target.ts && slackReference(original.target) === slackReference(source.target) &&
    contentDigest === source.reference.digest)) throw new Error("Invalid Slack reaction target");
}

export function slackEnvelope(source: SlackSource, deliveryId: string, body: string, path: string, referenceBody?: string,
  filePath?: (ref: FileArtifact) => string, referencePath?: string) {
  if (source.reference?.digest !== (referenceBody === undefined ? undefined : digest(referenceBody))) {
    throw new Error("Slack referenced content is unavailable");
  }
  const context = referenceBody === undefined ? [] : source.kind === "interaction"
    ? submittedContext(referenceBody, source.reference.digest, referencePath)
    : ["Referenced context: " + JSON.stringify({ path: referencePath, body: referenceBody })];
  return ["Slack " + source.kind + (source.senderBot ? " (passive peer context)" : ""),
    "Delivery: " + deliveryId, "Reply: " + slackReference(slackReplyTarget(source.target)),
    "Source: " + JSON.stringify(source), "Artifact: " + JSON.stringify(path),
    ...slackFiles(source).map(ref => "Attachment: " + JSON.stringify({ ...ref, path: filePath?.(ref) })),
    ...context, "", body].join("\n");
}
