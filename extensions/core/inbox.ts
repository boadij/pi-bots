import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { link, lstat, mkdir, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { closeSync, lstatSync, openSync, readSync, renameSync, statSync, watch, type FSWatcher } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { sameAssignment, type BotOwner } from "./bot-ownership.ts";
import {
  type RecordBase, type ProviderRecord, type ProviderReply, type ProviderState, type GitHubState, type TelegramState,
  type FileArtifact, fileArtifact, validFileArtifact, safeFileName,
  type SlackState, type SlackStage, hasGitHub, isGitHubRecord, hasSlack, isSlackRecord,
  type DiscordState, hasDiscord, isDiscordRecord, isTelegramRecord, digest, hash, object, nonempty, timestamp, onlyKeys, sha256, samePersistedValue,
} from "./model.ts";
import { validFileName, semanticStem, errorCode, readRegular, sameFile, atomicWrite, directoriesReady, publishImmutable, readVerified, allocateName, readArtifact } from "./artifacts.ts";
import {
  type TelegramCallbackInput, resolveTelegramCallback, isTelegramInteraction,
  type TelegramTopic, type TelegramReactionInput, type TelegramReferenceContext, type TelegramIncoming,
  migrateLegacyTelegramReception, telegramReactionEventId, addedTelegramReactions,
  telegramEnvelope, telegramReference, validTelegramSource, validTelegramReply, validateTelegramIncoming, validateTelegramDuplicate,
  matchesTelegramReception, observeTelegram, telegramFencedAssignment, knownTelegramMessage, resolveTelegramDestination, validateTelegramBinding,
  telegramHistoryValidation, telegramFiles, validTelegramFile, resolveTelegramReferenceAttachment, type TelegramSource,
} from "../telegram/model.ts";
import {
  authorizedDiscordIntent, discordEnvelope, discordFiles, matchesDiscordDelivery, validDiscordReply,
  validateDiscordBinding, validateDiscordRecord, validDiscordSource, type DiscordSource,
} from "../discord/model.ts";
import {
  authorizedSlackIntent, slackEnvelope, slackFiles, matchesSlackDelivery, validSlackReply, slackEventId,
  validateSlackBinding, validateSlackRecord, validSlackSource, type SlackSource, slackReference, type SlackConfig, classifySlackSender,
  slackAccountKey, isSlackFileId, isSlackEventId, isSlackTs, validSlackMessageTarget, isSlackUserId, isSlackBotId, isSlackAppId,
} from "../slack/model.ts";
import type { TelegramRequest, TelegramAcquisition } from "../telegram/telegram.ts";
import {
  githubEnvelope, type GlobalSettings, type IncomingMessage, type GitHubRecord, type GitHubReply, sameThread, reactionReply,
  githubEligibleReplies, githubProvenance, matchesReception, validAccountLogin, validateHandle, validTarget, validSource, validateGitHubBinding, validateGitHubAdoption, validateGitHubMoveMarker, validateGitHubReply,
  validateGitHubRecord, githubAttachmentReferences, githubAttachmentBytes, type GitHubAttachment,
} from "../github/model.ts";
import { githubContextHistory, GitHubContextIndex, type GitHubContextGroup } from "../github/context.ts";

type GitHubAcquisition = {
  items: readonly (GitHubAttachment | { url: string; status: "available"; bytes: Uint8Array; fileName: string })[];
  omitted: number;
};
export type GitHubAttachmentAcquisitions = ReadonlyMap<string, GitHubAcquisition>;

type Admission = { source: ProviderRecord["source"]; body: string; stem: string };

function validSlackActor(actor: unknown, config: SlackConfig) {
  if (!object(actor) || !onlyKeys(actor, "user", "team", "bot_id", "app_id", "subtype", "bot_profile") ||
    (actor.user !== undefined && !isSlackUserId(actor.user)) || (actor.team !== undefined && actor.team !== config.teamId) ||
    (actor.bot_id !== undefined && !isSlackBotId(actor.bot_id)) || (actor.app_id !== undefined && !isSlackAppId(actor.app_id)) ||
    (actor.subtype !== undefined && actor.subtype !== "bot_message" && actor.subtype !== "file_share" && actor.subtype !== "thread_broadcast")) return false;
  const profile = actor.bot_profile;
  if (profile !== undefined && (!object(profile) || !onlyKeys(profile, "id", "app_id", "team_id") || !isSlackBotId(profile.id) ||
    (profile.app_id !== undefined && !isSlackAppId(profile.app_id)) || (profile.team_id !== undefined && profile.team_id !== config.teamId))) return false;
  return true;
}

function validSlackStage(v: unknown, id: string, config: SlackConfig): v is SlackStage {
  if (!object(v) || v.id !== id || v.assignmentId !== config.assignmentId || v.policyRevision !== config.policyRevision ||
    v.credentialGeneration !== config.credentialGeneration || !validSlackMessageTarget(v.target) || v.target.teamId !== config.teamId ||
    v.target.appId !== config.appId || !object(v.actor) || !validSlackActor(v.actor, config)) return false;
  const target = v.target;
  const grant = config.channels.find(c => c.channelId === target.channelId);
  if (!grant) return false;
  const actor = v.actor;
  if (actor.bot_id || actor.bot_profile) {
    if (v.kind !== "message" || grant.mode !== "all" || !classifySlackSender(actor, config)?.senderBot) return false;
  } else if (actor.app_id || actor.subtype === "bot_message" || !isSlackUserId(actor.user) || (actor.user !== config.operatorId &&
    (grant.channelId.startsWith("D") || !config.senderIds.includes(actor.user)))) return false;
  const keys = ["id", "assignmentId", "policyRevision", "credentialGeneration", "target", "actor", "kind"];
  if (v.kind === "message") {
    if (!onlyKeys(v, ...keys, "eventId", "addressed", "body", "fileIds") ||
      typeof v.addressed !== "boolean" || (!v.addressed && grant.mode !== "all" && !grant.channelId.startsWith("D")) ||
      typeof v.body !== "string" || /\p{Cs}/u.test(v.body) || Buffer.byteLength(v.body) > 160_000 || (!v.body && !v.fileIds) ||
      (v.fileIds !== undefined && (!Array.isArray(v.fileIds) || !v.fileIds.length || v.fileIds.length > 100 ||
        !v.fileIds.every(isSlackFileId) || new Set(v.fileIds).size !== v.fileIds.length))) return false;
  } else {
    if (!onlyKeys(actor, "user") || !isSlackUserId(actor.user)) return false;
    if (v.kind === "reaction") {
      if (!onlyKeys(v, ...keys, "eventId", "emoji", "transition") || !nonempty(v.emoji) ||
        v.emoji.length > 256 || /[\p{Cc}\p{Cs}]/u.test(v.emoji) || (v.transition !== "add" && v.transition !== "remove")) return false;
    } else return v.kind === "interaction" && onlyKeys(v, ...keys, "actionId", "actionTs") && nonempty(v.actionId) && sha256(v.actionId) && isSlackTs(v.actionTs) &&
      slackEventId({ target, kind: v.kind, actionId: v.actionId, actionTs: v.actionTs, senderId: actor.user }) === id;
  }
  return isSlackEventId(v.eventId) && slackEventId({ target, kind: v.kind, eventId: v.eventId }) === id;
}

function matchesStage(stage: SlackStage, source: SlackSource, body: string) {
  const bot = stage.actor.bot_id ?? stage.actor.bot_profile?.id;
  if (source.senderBot !== !!bot || source.senderId !== (bot ?? stage.actor.user) || !samePersistedValue(stage.target, source.target)) return false;
  if (source.kind === "message") return stage.kind === "message" && source.addressed === stage.addressed && body === stage.body &&
    samePersistedValue(stage.fileIds ?? [], source.attachments?.map(a => a.id) ?? []);
  if (source.kind === "reaction") return stage.kind === "reaction" && stage.emoji === source.emoji && stage.transition === source.transition;
  return stage.kind === "interaction" && stage.actionId === source.actionId && stage.actionTs === source.actionTs;
}

export function sameReplyRequest(a: ProviderReply, b: ProviderReply): boolean {
  if (a.id !== b.id || a.bodyDigest !== b.bodyDigest) return false;
  if (a.provider === "slack") return b.provider === "slack" && a.assignmentId === b.assignmentId &&
    samePersistedValue(a.target, b.target) &&
    isDeepStrictEqual(a.attachment, b.attachment) && isDeepStrictEqual(a.buttons, b.buttons);
  if (a.provider === "discord") return b.provider === "discord" && a.assignmentId === b.assignmentId &&
    samePersistedValue(a.target, b.target) && isDeepStrictEqual(a.attachment, b.attachment) && isDeepStrictEqual(a.buttons, b.buttons);
  if (a.provider === "telegram") return b.provider === "telegram" && a.assignmentId === b.assignmentId &&
    telegramReference(a.target) === telegramReference(b.target) &&
    isDeepStrictEqual(a.attachment, b.attachment) && isDeepStrictEqual(a.keyboard, b.keyboard);
  return b.provider === "github" && a.accountId === b.accountId && a.handle === b.handle &&
    isDeepStrictEqual(a.githubProvenance, b.githubProvenance) &&
    a.repository.id === b.repository.id && sameThread(a.thread, b.thread) && a.destinationId === b.destinationId;
}

function validateGlobalSettings(settings: unknown): asserts settings is GlobalSettings {
  if (!object(settings) || !onlyKeys(settings, "defaultAccount", "defaultHandle") ||
    (settings.defaultAccount !== undefined && !validAccountLogin(settings.defaultAccount))) {
    throw new Error("Invalid Pi Bots global settings");
  }
  try { if (settings.defaultHandle !== undefined) validateHandle(settings.defaultHandle); }
  catch { throw new Error("Invalid Pi Bots global settings"); }
}

export async function readGlobalSettings(agentDir: string): Promise<GlobalSettings> {
  const directory = resolve(agentDir, "pi-bots");
  if (!await directoriesReady(false, [directory])) return {};
  let bytes: Buffer;
  try { ({ bytes } = await readRegular(join(directory, "settings.json"))); }
  catch (error) {
    if (errorCode(error, "ENOENT")) return {};
    throw error;
  }
  let settings: unknown;
  try { settings = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Malformed Pi Bots global settings"); }
  validateGlobalSettings(settings);
  return settings;
}

export async function saveGlobalSettings(agentDir: string, settings: GlobalSettings, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  validateGlobalSettings(settings);
  const directory = resolve(agentDir, "pi-bots");
  await directoriesReady(true, [directory]);
  // Never replace malformed or unreadable preferences, including symlinks.
  await readGlobalSettings(agentDir);
  await atomicWrite(join(directory, "settings.json"), JSON.stringify(settings), (temp, path) => {
    // The command can be cancelled during validation or staging. Do not start the rename if stale.
    signal?.throwIfAborted();
    return rename(temp, path);
  });
}

// Mutations are serialized by the session coordinator.
export type SessionWriterInfo = { nonce: string; pid: number };
export class UnsupportedInboxVersion extends Error {
  constructor() { super("Unsupported inbox version. Use /bot to start fresh in this session; existing data was not modified."); }
}
export class SessionWriterBusy extends Error {
  readonly observed: SessionWriterInfo;
  constructor(observed: SessionWriterInfo) {
    super("Another Pi Bots runtime owns this session. Stop it before recovering ownership.");
    this.observed = observed;
  }
}
export type SessionWriter = {
  readonly proof: SessionWriterInfo;
  enableProof(live?: () => boolean): SessionWriterInfo;
  fence(): boolean;
  close(): Promise<void>;
};

/** ENOENT on the initial lookup only. An existing damaged or dangling entry isn't a fresh path. */
export function sessionTranscript(file: string, id: string): "saved" | "missing" | "invalid" {
  try {
    if (!lstatSync(file).isFile()) return "invalid";
  } catch (error) {
    if (!errorCode(error, "ENOENT")) return "invalid";
    // A dangling parent also reports ENOENT. Pi can create missing directories,
    // but only below a real, accessible directory.
    for (let parent = dirname(file); ; parent = dirname(parent)) {
      try { lstatSync(parent); }
      catch (cause) {
        if (errorCode(cause, "ENOENT") && dirname(parent) !== parent) continue;
        return "invalid";
      }
      try { return statSync(parent).isDirectory() ? "missing" : "invalid"; }
      catch { return "invalid"; }
    }
  }
  try {
    const fd = openSync(file, "r");
    try {
      const bytes = Buffer.allocUnsafe(16384);
      const data = bytes.subarray(0, readSync(fd, bytes));
      const end = data.indexOf(10);
      if (end < 0) return "invalid";
      const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, end)));
      return header?.type === "session" && header.id === id ? "saved" : "invalid";
    } finally { closeSync(fd); }
  } catch { return "invalid"; }
}

export class Inbox {
  private readonly directories: string[];
  private readonly statePath: string;
  private readonly artifacts: string;
  private readonly attachments: string;
  private readonly files: string;
  private readonly reservations: string;
  private readonly sessionId: string;
  private readonly sessionFile: string | undefined;

  constructor(agentDir: string, sessionId: string, sessionFile: string | undefined) {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("Invalid Pi session ID");
    if (sessionFile !== undefined && (!isAbsolute(sessionFile) || sessionFile.includes("\0"))) {
      throw new Error("Invalid Pi session file");
    }
    this.sessionId = sessionId;
    this.sessionFile = sessionFile;
    const bot = resolve(agentDir, "pi-bots");
    const sessions = join(bot, "sessions");
    const session = join(sessions, sessionId);
    this.directories = [bot, sessions, session];
    this.statePath = join(session, "state.json");
    this.artifacts = join(session, "artifacts");
    this.attachments = join(session, "attachments");
    this.files = join(bot, "files");
    this.reservations = join(bot, "file-reservations");
  }

  private get writerPath(): string { return join(this.directories.at(-1)!, "writer.lock"); }

  /** Bind a short operation to the exact observed marker, not to its PID. */
  async writerFence(proof: SessionWriterInfo): Promise<() => boolean> {
    if (!isDeepStrictEqual(await this.writerInfo(), proof)) throw new Error("Session writer changed");
    const marker = join(this.writerPath, proof.nonce);
    const stat = await lstat(marker, { bigint: true });
    return () => {
      try { return lstatSync(this.writerPath).isDirectory() && sameFile(stat, lstatSync(marker, { bigint: true })); }
      catch { return false; }
    };
  }

  /** A stopped owner's lock can survive PID reuse. Never grant activity from the marker alone. */
  async challengeWriter(proof: SessionWriterInfo, signal: AbortSignal): Promise<() => boolean> {
    const current = await this.writerFence(proof);
    const request = join(this.directories.at(-1)!, "probe-" + proof.nonce + "-" + randomUUID());
    const answer = request + ".answered";
    signal.throwIfAborted();
    await writeFile(request, "", { flag: "wx", mode: 0o600 });
    try {
      const deadline = performance.now() + 3000;
      while (!signal.aborted && performance.now() < deadline) {
        try {
          if ((await lstat(answer)).isFile()) {
            return () => !signal.aborted && performance.now() < deadline && current();
          }
        } catch (error) { if (!errorCode(error, "ENOENT")) throw error; }
        await delay(25, undefined, { signal });
      }
      throw new Error("Session writer did not answer");
    } finally {
      await rm(request, { force: true });
      await rm(answer, { force: true });
    }
  }

  async writerInfo(): Promise<SessionWriterInfo | undefined> {
    if (!await this.directoriesReady(false)) return undefined;
    try {
      if (!(await lstat(this.writerPath)).isDirectory()) throw new Error("Invalid session writer lock");
    } catch (error) {
      if (errorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    const names = await readdir(this.writerPath);
    // An empty directory after interrupted release is not authority. If the
    // platform cannot atomically replace it, repair only with all runtimes stopped.
    if (!names.length) return undefined;
    const nonce = names[0];
    if (names.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nonce)) {
      throw new Error("Invalid session writer lock");
    }
    const { bytes } = await readRegular(join(this.writerPath, nonce));
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!object(value) || !onlyKeys(value, "nonce", "pid") || value.nonce !== nonce ||
        typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) throw new Error("Invalid session writer lock");
    return { nonce, pid: value.pid };
  }

  /** Advisory selector status only; never use it to authorize a move or recovery. */
  static async botAvailability(agentDir: string, provider: "telegram" | "discord" | "slack", botId: string,
    owner: BotOwner | undefined, reservation: () => BotOwner | undefined, held: boolean): Promise<"Available" | "In use" | "Unknown"> {
    try {
      if (!owner) return reservation() ? "Unknown" : held ? "In use" : "Available";
      const inbox = new Inbox(agentDir, owner.sessionId, owner.sessionFile);
      if (!await inbox.directoriesReady(false)) return "Unknown";
      const directory = inbox.directories.at(-1)!;
      const before = await lstat(directory, { bigint: true });
      const stateFile = await lstat(inbox.statePath, { bigint: true });
      // The transcript is conversation history, not liveness evidence: Pi may
      // not have created it yet, and a message-free session may never create
      // one. Assignment and writer state decide availability instead.
      const state = await inbox.readState(false);
      const config = state?.[provider]?.config;
      if (!state || !config || config.assignmentId !== owner.assignmentId ||
          (provider === "telegram" && !state.telegram?.activatedAt) ||
          ("appId" in config ? slackAccountKey(config) : config.botId) !== botId) return "Unknown";
      // Either identity may still be unstrengthened; two recorded paths must agree.
      if (owner.sessionFile !== undefined && state.sessionFile !== undefined &&
          state.sessionFile !== owner.sessionFile) return "Unknown";
      const writer = await inbox.writerInfo();
      let status: "Available" | "In use" = "Available";
      if (writer) {
        if (writer.pid > 0x7fffffff) return "Unknown";
        try { process.kill(writer.pid, 0); status = "In use"; }
        catch (error) { if (!errorCode(error, "ESRCH")) return "Unknown"; }
      } else {
        // writerInfo also returns undefined for an interrupted (empty) lock.
        try { await lstat(inbox.writerPath); return "Unknown"; }
        catch (error) { if (!errorCode(error, "ENOENT")) return "Unknown"; }
      }
      if (!isDeepStrictEqual(writer, await inbox.writerInfo())) return "Unknown";
      const updatedState = await lstat(inbox.statePath, { bigint: true });
      const after = await lstat(directory, { bigint: true });
      // State commits and lock installation/removal change the session directory.
      if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
          !sameFile(stateFile, updatedState) || stateFile.ctimeNs !== updatedState.ctimeNs ||
          !sameAssignment(owner, reservation())) return "Unknown";
      return status;
    } catch { return "Unknown"; }
  }

  private async releaseWriter(nonce: string): Promise<void> {
    // Only the successful removal of this exact marker permits cleanup.
    // A replacement owner has a different marker, so its nonempty directory
    // cannot be removed even if acquisition races with the final rmdir.
    try { await unlink(join(this.writerPath, nonce)); }
    catch (error) { if (errorCode(error, "ENOENT")) return; throw error; }
    try { await rmdir(this.writerPath); }
    catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].some(code => errorCode(error, code))) throw error;
    }
  }

  /** Acquire before session recovery or communication mutation. */
  async claimWriter(): Promise<SessionWriter> {
    await this.directoriesReady(true);
    const nonce = randomUUID();
    const temporary = this.writerPath + "." + nonce;
    await mkdir(temporary, { mode: 0o700 });
    try {
      await writeFile(join(temporary, nonce), JSON.stringify({ nonce, pid: process.pid }), { flag: "wx", mode: 0o600 });
      try { await rename(temporary, this.writerPath); }
      catch (error) {
        const observed = await this.writerInfo();
        if (observed) throw new SessionWriterBusy(observed);
        throw error;
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
    const marker = join(this.writerPath, nonce);
    const stat = await lstat(marker, { bigint: true });
    let closed = false;
    const fence = () => {
      try { return !closed && lstatSync(this.writerPath).isDirectory() && sameFile(stat, lstatSync(marker, { bigint: true })); }
      catch { return false; }
    };
    const proof = { nonce, pid: process.pid };
    let responder: FSWatcher | undefined;
    const enableProof = (live = () => true) => {
      if (!fence()) throw new Error("Session writer changed");
      if (!responder) {
        const root = this.directories.at(-1)!;
        const prefix = "probe-" + nonce + "-";
        responder = watch(root, { persistent: false }, (_, name) => {
          if (!name?.startsWith(prefix) || !/^[0-9a-f-]{36}$/.test(name.slice(prefix.length)) || !fence()) return;
          const request = join(root, name);
          try { if (live()) renameSync(request, request + ".answered"); }
          catch { /* Duplicate notification or withdrawn challenge. No answer grants no authority. */ }
        });
        responder.on("error", () => { responder?.close(); responder = undefined; });
      }
      return proof;
    };
    return { proof, enableProof, fence, close: async () => {
      responder?.close();
      const owned = fence();
      closed = true;
      if (owned) await this.releaseWriter(nonce);
    } };
  }

  /** Only after explicit confirmation that the observed owner has stopped. */
  async recoverWriter(observed: SessionWriterInfo): Promise<void> {
    const actual = await this.writerInfo();
    if (!actual || !samePersistedValue(actual, observed)) throw new Error("Session writer changed; inspect it again");
    await this.releaseWriter(observed.nonce);
  }

  private artifactPath(messageId: string): string {
    return join(this.artifacts, digest(messageId) + ".md");
  }

  exposedFilePath(ref: FileArtifact): string {
    if (!validFileArtifact(ref)) throw new Error("Invalid file artifact");
    return join(this.attachments, ref.digest, ref.fileName);
  }

  private fileDirectories(ref: FileArtifact): string[] {
    return [...this.directories, this.attachments, join(this.attachments, ref.digest)];
  }

  async storeFile(bytes: Buffer, fileName: string): Promise<FileArtifact> {
    const ref = fileArtifact(bytes, fileName);
    await this.directoriesReady(true, this.fileDirectories(ref));
    await publishImmutable(this.exposedFilePath(ref), bytes);
    await this.readFileArtifact(ref, ref.size);
    return ref;
  }

  async readFileArtifact(ref: FileArtifact, maxBytes: number): Promise<Buffer> {
    const path = this.exposedFilePath(ref);
    if (!Number.isSafeInteger(maxBytes) || ref.size > maxBytes || !await this.directoriesReady(false, this.fileDirectories(ref))) {
      throw new Error("File artifact unavailable or too large");
    }
    return (await readVerified(path, ref.digest, "File artifact mismatch", ref.size, ref.size)).bytes;
  }

  private contentPath(contentDigest: string): string {
    // Retain the original v6 namespace for all content-addressed snapshots.
    return this.artifactPath("telegram-content:" + contentDigest);
  }

  // Context and outgoing bodies share immutable, content-addressed files. They
  // are not independent inbox requests and never get delivery IDs or aliases.
  async storeContent(body: string): Promise<void> {
    await this.directoriesReady(true, [...this.directories, this.artifacts]);
    const contentDigest = digest(body);
    const path = this.contentPath(contentDigest);
    await publishImmutable(path, Buffer.from(body, "utf8"));
    await this.readContent(contentDigest);
  }

  async readContent(contentDigest: string): Promise<string> {
    if (!sha256(contentDigest) || !await this.directoriesReady(false, [...this.directories, this.artifacts])) {
      throw new Error("Contextual artifact unavailable");
    }
    const { bytes } = await readVerified(this.contentPath(contentDigest), contentDigest,
      "Contextual artifact digest mismatch");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  private referenceDigest(record: ProviderRecord) {
    if (isDiscordRecord(record) || isSlackRecord(record)) return record.source.reference?.digest;
    if (isTelegramRecord(record) && record.source.reference?.origin !== "external") return record.source.reference?.content?.digest;
  }

  referencePath(record: ProviderRecord): string | undefined {
    const key = this.referenceDigest(record);
    return key && this.contentPath(key);
  }

  async readReference(record: ProviderRecord): Promise<string | undefined> {
    const key = this.referenceDigest(record);
    return key && this.readContent(key);
  }

  exposedPath(record: RecordBase): string {
    const canonical = this.artifactPath(record.messageId);
    if (record.artifactPath !== canonical) throw new Error("Invalid inbox artifact path");
    if (!validFileName(record.fileName)) throw new Error("Invalid inbox artifact filename");
    return join(this.files, record.fileName);
  }

  private async directoriesReady(create: boolean, paths = this.directories): Promise<boolean> {
    return directoriesReady(create, paths);
  }

  private validateSession(state: { sessionId?: unknown; sessionFile?: unknown }, checkSessionFile = true): void {
    if (state.sessionId !== this.sessionId ||
      (checkSessionFile && state.sessionFile !== undefined && state.sessionFile !== this.sessionFile)) {
      throw new Error("Inbox belongs to a different Pi session");
    }
  }

  private validate(state: unknown, checkSessionFile = true): asserts state is ProviderState {
    if (!object(state)) throw new Error("Invalid inbox state");
    if (state.version !== 6) throw new UnsupportedInboxVersion();
    if (!object(state.messages)) throw new Error("Invalid inbox state");
    if (!onlyKeys(state, "version", "sessionId", "sessionFile", "github", "telegram", "discord", "slack", "slackStages", "githubMove", "githubAdoption", "githubSetup", "messages", "replies", "reactionTargets")) {
      throw new Error("Invalid inbox state");
    }
    validateGitHubBinding(state.github);
    validateGitHubAdoption(state.githubAdoption);
    if (state.githubAdoption !== undefined && (!object(state.github) || state.github.botId !== undefined || state.githubMove !== undefined)) {
      throw new Error("Invalid GitHub adoption state");
    }
    validateGitHubBinding(state.githubSetup);
    if (state.githubSetup !== undefined && (!object(state.githubSetup) || !state.githubSetup.botId ||
        state.githubMove !== undefined || state.githubAdoption !== undefined)) throw new Error("Invalid GitHub setup state");
    validateGitHubMoveMarker(state.githubMove);
    // A move marker is completion/incoming evidence, never a second runnable
    // binding: incoming precedes installation and outgoing follows removal.
    if (state.githubMove !== undefined && state.github !== undefined) throw new Error("Invalid GitHub move state");
    validateTelegramBinding(state.telegram);
    validateDiscordBinding(state.discord);
    validateSlackBinding(state.slack);
    if (state.slackStages !== undefined) {
      if (!object(state.slackStages) || Object.keys(state.slackStages).length > 128) throw new Error("Invalid Slack stages");
      for (const [id, stage] of Object.entries(state.slackStages)) {
        if (!state.slack || !nonempty(state.sessionFile) || Object.hasOwn(state.messages, id) ||
          !validSlackStage(stage, id, state.slack.config)) throw new Error("Invalid Slack stage");
      }
    }
    const replies = new Map<string, GitHubReply>();
    if (!object(state.reactionTargets) || !object(state.replies)) {
      throw new Error("Invalid inbox state");
    }
    for (const [id, target] of Object.entries(state.reactionTargets)) {
      if (!validTarget(target, id)) throw new Error("Invalid inbox reaction target");
    }
    const ownedContent = new Set<string>();
    const telegram = telegramHistoryValidation(ownedContent);
    for (const [id, reply] of Object.entries(state.replies)) {
      if (!nonempty(state.sessionFile)) throw new Error("Invalid inbox reply");
      if (validSlackReply(reply, id)) {
        if (reply.status === "published") {
          const key = slackReference(reply.result) + ":" + ("ts" in reply.result ? reply.result.ts : reply.result.fileId);
          if (ownedContent.has(key)) throw new Error("Duplicate Slack publication");
          ownedContent.add(key);
        }
        continue;
      }
      if (validDiscordReply(reply, id)) {
        if (reply.status === "published") {
          const key = "discord:" + reply.result.botId + ":" + reply.result.messageId;
          if (ownedContent.has(key)) throw new Error("Duplicate Discord publication");
          ownedContent.add(key);
        }
        continue;
      }
      if (validTelegramReply(reply, id)) {
        telegram.addReply(reply);
        continue;
      }
      if (!object(reply) || reply.provider !== "github") throw new Error("Invalid inbox reply");
      replies.set(id, validateGitHubReply(reply, id, state.reactionTargets, ownedContent));
    }
    this.validateSession(state, checkSessionFile);
    const replyIndex = Object.fromEntries(replies);
    const validateContext = githubContextHistory();
    const deliveryIds = new Set<string>();
    const fileNames = new Set<string>();
    for (const [id, record] of Object.entries(state.messages)) {
      if (!id || !object(record) || record.messageId !== id || !nonempty(record.deliveryId) ||
        deliveryIds.has(record.deliveryId) || record.artifactPath !== this.artifactPath(id) ||
        (!validFileName(record.fileName) || fileNames.has(record.fileName)) ||
        typeof record.contentDigest !== "string" || !sha256(record.contentDigest) || !timestamp(record.receivedAt) ||
        (record.dispatchedAt !== undefined && !timestamp(record.dispatchedAt)) ||
        (record.deliveredAt !== undefined && !timestamp(record.deliveredAt)) ||
        (record.envelopeDigest !== undefined && !sha256(record.envelopeDigest)) ||
        (record.status === "dispatching" && (!timestamp(record.dispatchedAt) || !sha256(record.envelopeDigest))) ||
        !["pending", "dispatching", "delivered", "uncertain", "discarded"].some(s => s === record.status)) {
        throw new Error("Invalid inbox record");
      }
      deliveryIds.add(record.deliveryId);
      fileNames.add(record.fileName);
      if (validSlackSource(record.source, id)) {
        validateSlackRecord(record, record.source, state as ProviderState);
      } else if (validDiscordSource(record.source, id)) {
        validateDiscordRecord(record, record.source, state as ProviderState);
      } else if (validTelegramSource(record.source, id)) {
        telegram.addRecord(record, record.source, record.contentDigest);
      } else {
        validateGitHubRecord(record, id, replyIndex);
        validateContext(record as GitHubRecord);
      }
    }
    telegram.validateReferences();
  }

  // Only for explicit unmaterialized Connect, after claiming this session's writer.
  // Read identity without migrating or adopting another session's provider state.
  async hasOtherSessionAtFile(): Promise<boolean> {
    const sessions = this.directories[1];
    for (const id of await readdir(sessions)) {
      if (id === this.sessionId || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
      const directory = join(sessions, id);
      if (!await directoriesReady(false, [directory])) continue;
      try {
        const { bytes } = await readRegular(join(directory, "state.json"));
        if (JSON.parse(bytes.toString("utf8"))?.sessionFile === this.sessionFile) return true;
      } catch (error) {
        if (!errorCode(error, "ENOENT")) throw error;
      }
    }
    return false;
  }

  async peekState(): Promise<ProviderState | undefined> {
    return this.readState(true);
  }

  // Availability may observe a file-less assignment whose persisted inbox has
  // since strengthened its session-file identity (or vice versa); session ID
  // validation still applies and the caller reconciles both file identities.
  private async readState(checkSessionFile: boolean): Promise<ProviderState | undefined> {
    if (!await this.directoriesReady(false)) return undefined;
    let contents: Buffer;
    try { ({ bytes: contents } = await readRegular(this.statePath)); }
    catch (error) {
      if (errorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    let state: unknown;
    try { state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents)); }
    catch { throw new Error("Malformed inbox state"); }
    if (object(state) && state.version === 6 && object(state.telegram) && object(state.telegram.config)) {
      const config = state.telegram.config;
      migrateLegacyTelegramReception(config);
      // A scoped grant never authorizes unrestricted local uploads.
      if (Object.hasOwn(config, "uploadRoot")) {
        const root = config.uploadRoot;
        if (Object.hasOwn(config, "uploadsEnabled") || !nonempty(root) || root.includes("\0") ||
          !isAbsolute(root) || resolve(root) !== root || root.startsWith("\\\\")) throw new Error("Invalid Telegram upload grant");
        delete config.uploadRoot;
      }
      // Collapse the former expansion timestamp into the sole reception cutoff.
      const policy = config.peerReception;
      if (object(policy) && Object.hasOwn(policy, "externalSince") && timestamp(policy.since) && timestamp(policy.externalSince) &&
          Date.parse(policy.externalSince as string) >= Date.parse(policy.since as string)) {
        policy.since = policy.externalSince;
        delete policy.externalSince;
      }
    }
    this.validate(state, checkSessionFile);
    return state;
  }

  /** Archive incompatible storage without interpreting its contents or moving the writer lock. */
  async archiveUnsupported(writer: SessionWriter): Promise<string | undefined> {
    const fence = () => {
      if (!writer.fence()) throw new Error("Session writer ownership changed");
    };
    fence();
    try { await this.peekState(); return undefined; }
    catch (error) { if (!(error instanceof UnsupportedInboxVersion)) throw error; }
    const { stat } = await readRegular(this.statePath);
    const artifacts = await this.directoriesReady(false, [...this.directories, this.artifacts]);
    const archive = join(this.directories.at(-1)!, "archive-" + randomUUID());
    fence();
    await mkdir(archive, { mode: 0o700 });
    // Preserve the exact state before moving artifacts. Removing the active
    // state is the last step; interruption leaves the inbox blocked or empty.
    await link(this.statePath, join(archive, "state.json"));
    if (!sameFile(stat, await lstat(join(archive, "state.json"), { bigint: true }))) throw new Error("Inbox state changed");
    fence();
    if (artifacts) await rename(this.artifacts, join(archive, "artifacts"));
    fence();
    if (!sameFile(stat, await lstat(this.statePath, { bigint: true }))) throw new Error("Inbox state changed");
    await unlink(this.statePath);
    return archive;
  }

  // Use only on session startup under exclusive session writer ownership.
  async loadState(): Promise<ProviderState | undefined> {
    const state = await this.peekState();
    if (!state || !Object.values(state.replies).some(reply => reply.status === "publishing")) return state;
    const replies = Object.fromEntries(Object.entries(state.replies).map(([id, reply]): [string, ProviderReply] =>
      [id, reply.status === "publishing" ? { ...reply, status: "uncertain" } : reply]));
    const next = { ...state, replies };
    this.validate(next);
    await this.writeState(next);
    return next;
  }

  private checkHistory(state: ProviderState, stored: ProviderState | undefined): void {
    if (!samePersistedValue(state.slackStages ?? {}, stored?.slackStages ?? {}) &&
      (Object.keys(state.slackStages ?? {}).length || samePersistedValue(state.slack?.config ?? {}, stored?.slack?.config ?? {}))) {
      throw new Error("Cannot replace staged Slack events");
    }
    for (const [id, prior] of Object.entries(stored?.messages ?? {})) {
      const next = Object.hasOwn(state.messages, id) ? state.messages[id] : undefined;
      if (!next || next.artifactPath !== prior.artifactPath ||
        next.fileName !== prior.fileName || next.contentDigest !== prior.contentDigest || next.receivedAt !== prior.receivedAt ||
        (isGitHubRecord(prior) && (!isGitHubRecord(next) || !isDeepStrictEqual(next.githubProvenance, prior.githubProvenance))) ||
        !samePersistedValue(next.source, prior.source)) throw new Error("Cannot replace accepted inbox history");
    }
    for (const [id, reply] of Object.entries(state.replies)) {
      if (stored && Object.hasOwn(stored.replies, id)) continue;
      if (reply.status === "uncertain" && reply.reviewedAt !== undefined) throw new Error("Cannot insert reviewed reply intent");
      if (reply.provider === "slack" && (reply.status !== "publishing" || reply.fileId !== undefined || !stored ||
        !authorizedSlackIntent(stored, reply) || !authorizedSlackIntent(state, reply))) throw new Error("Invalid new Slack reply intent");
      if (reply.provider === "discord" && (reply.status !== "publishing" || !stored ||
        !authorizedDiscordIntent(stored, reply) || !authorizedDiscordIntent(state, reply))) throw new Error("Invalid new Discord reply intent");
      if (reply.provider !== "telegram") continue;
      if (reply.status !== "publishing" || !stored?.telegram || !state.telegram ||
        !stored.telegram.config.writesEnabled || !state.telegram.config.writesEnabled ||
        reply.assignmentId !== telegramFencedAssignment(stored.telegram.config) ||
        reply.assignmentId !== telegramFencedAssignment(state.telegram.config) ||
        (reply.keyboard && (reply.keyboard.assignmentId !== stored.telegram.config.assignmentId ||
          reply.keyboard.assignmentId !== state.telegram.config.assignmentId)) ||
        (reply.attachment && (stored.telegram.config.uploadsEnabled !== true || state.telegram.config.uploadsEnabled !== true ||
          stored.telegram.config.assignmentId !== state.telegram.config.assignmentId)) ||
        !resolveTelegramDestination(stored, telegramReference(reply.target)) ||
        !resolveTelegramDestination(state, telegramReference(reply.target))) throw new Error("Invalid new Telegram reply intent");
    }
    for (const [id, prior] of Object.entries(stored?.replies ?? {})) {
      const next = Object.hasOwn(state.replies, id) ? state.replies[id] : undefined;
      if (prior.status === "uncertain" && next?.status === "uncertain" && prior.reviewedAt === undefined &&
        next.reviewedAt !== undefined && samePersistedValue(prior, { ...next, reviewedAt: undefined })) continue;
      // Allocation is an outcome of the request, not part of the call-ID fingerprint.
      if (prior.provider === "slack" && next?.provider === "slack" && prior.fileId !== next.fileId &&
        !(prior.fileId === undefined && prior.attachment && !prior.buttons && prior.status === "publishing" && next.status === "publishing" &&
          stored && authorizedSlackIntent(stored, prior) && authorizedSlackIntent(state, next))) throw new Error("Invalid Slack file allocation");
      if (!next || (prior.status === "publishing" && next.status === "uncertain" && next.reviewedAt !== undefined) ||
        !sameReplyRequest(prior, next) || prior.startedAt !== next.startedAt ||
        (prior.provider === "telegram" && next.provider === "telegram" && prior.bodyStored !== next.bodyStored) ||
        (prior.status !== "publishing" && !samePersistedValue(prior, next))) throw new Error("Cannot replace reply intent");
    }
  }

  async saveState(state: ProviderState, fence?: () => void): Promise<void> {
    this.validate(state);
    const stored = await this.peekState();
    this.checkHistory(state, stored);
    await this.writeState(state, this.sessionFile, fence);
    if (this.sessionFile !== undefined) state.sessionFile = this.sessionFile;
  }

  // Callers validate the proposed snapshot before publication.
  private async writeState(state: ProviderState, sessionFile = state.sessionFile, fence?: () => void): Promise<void> {
    await this.directoriesReady(true);
    await atomicWrite(this.statePath, JSON.stringify({ ...state, sessionFile }), (temp, path) => {
      fence?.();
      return rename(temp, path);
    });
  }

  canAcceptGitHub(state: GitHubState, message: IncomingMessage): boolean {
    const { body, ...source } = message;
    return state.github.active && typeof body === "string" && nonempty(message.id) && !Object.hasOwn(state.messages, message.id) &&
      source.contextCoverage === undefined && validSource(source, message.id) && matchesReception(message, state.github, githubEligibleReplies(state));
  }

  private async githubAttachments(message: IncomingMessage, accountId: string, acquisition?: GitHubAcquisition, fence?: () => void) {
    const { body, ...source } = message;
    const { urls, omitted } = githubAttachmentReferences(body);
    if (!acquisition && !urls.length) return;
    if (!acquisition || acquisition.omitted !== omitted || acquisition.items.length !== urls.length ||
        urls.some((url, i) => acquisition.items[i]?.url !== url)) throw new Error("GitHub attachment references mismatch");
    let remaining = githubAttachmentBytes;
    const downloads = new Map<number, Buffer>();
    const items = acquisition.items.map((item, i): GitHubAttachment => {
      if (item.status !== "available" || !("bytes" in item)) return item;
      if (!(item.bytes instanceof Uint8Array) || item.bytes.byteLength > remaining) throw new Error("Invalid GitHub attachment bytes");
      const bytes = Buffer.from(item.bytes);
      remaining -= bytes.length;
      downloads.set(i, bytes);
      return { status: "available", url: item.url, artifact: fileArtifact(bytes, item.fileName) };
    });
    const attachments = { accountId, items, omitted };
    if (!validSource({ ...source, attachments }, message.id, true)) throw new Error("Invalid GitHub attachments");
    for (const [i, item] of items.entries()) {
      if (item.status !== "available") continue;
      fence?.();
      const bytes = downloads.get(i);
      if (bytes) {
        const stored = await this.storeFile(bytes, item.artifact.fileName);
        if (!isDeepStrictEqual(stored, item.artifact)) throw new Error("GitHub attachment mismatch");
      } else await this.readFileArtifact(item.artifact, item.artifact.size);
      fence?.();
    }
    return attachments;
  }

  async acceptGitHub(state: GitHubState, message: IncomingMessage): Promise<boolean> {
    return (await this.acceptGitHubBatch(state, [message])).length > 0;
  }

  async acceptGitHubBatch(state: GitHubState, messages: readonly IncomingMessage[], groups: readonly GitHubContextGroup[] = [],
    fence?: () => void, acquisitions?: GitHubAttachmentAcquisitions): Promise<IncomingMessage[]> {
    this.validateSession(state);
    const stored = await this.peekState();
    const github = state.github;
    const ids = new Set<string>();
    const accepted = messages.filter(message => {
      if (ids.has(message.id) || !this.canAcceptGitHub(state, message)) return false;
      const { body, ...source } = message;
      if (stored && (!stored.github || stored.github.activatedAt !== github.activatedAt ||
          !samePersistedValue(stored.slack ?? {}, state.slack ?? {}) ||
          !samePersistedValue(stored.discord ?? {}, state.discord ?? {}) ||
          !samePersistedValue(stored.telegram ?? {}, state.telegram ?? {}))) throw new Error("Reload inbox before writing state");
      if (stored && Object.hasOwn(stored.messages, message.id)) return false;
      if (source.trigger.kind === "reacted" && source.trigger.reply) {
        if (!stored?.github || stored.github.account.id !== github.account.id || stored.github.config.handle !== github.config.handle) return false;
        const bodyDigest = digest(body);
        const reply = reactionReply(source, bodyDigest, stored.replies);
        if (!reply || !isDeepStrictEqual(reply, reactionReply(source, bodyDigest, state.replies))) return false;
      }
      ids.add(message.id);
      return true;
    });
    if (!accepted.length) return [];
    const byRoot = new Map(groups.map(group => [group.coverage.rootId, group]));
    const index = groups.length && github.config.contextSince && (!stored ||
      (stored.github?.account.id === github.account.id && stored.github.active && samePersistedValue(stored.github.config, github.config)))
      ? new GitHubContextIndex(state, accepted) : undefined;
    const batch: Admission[] = [];
    const stage = (source: GitHubRecord["source"], body: string) => {
      const stem = semanticStem(body, source.source.replace(/_/g, "-") + "-" + source.thread.number, github.config.handle, source.title);
      batch.push({ source, body, stem });
    };
    for (const message of accepted) {
      const { body, ...source } = message;
      const group = message.snapshot && byRoot.get(message.snapshot.rootId);
      const plan = group && group.coverage.accountId === github.account.id && group.coverage.contextSince === github.config.contextSince
        ? index?.select(message, group, join(this.files, "x".repeat(68))) : undefined;
      if (plan) {
        byRoot.delete(plan.coverage.rootId);
        source.contextCoverage = plan.coverage;
      }
      const acquisition = acquisitions?.get(message.id);
      if (acquisition && stored && (!stored.github?.active || stored.github.account.id !== github.account.id ||
          !samePersistedValue(stored.github.config, github.config))) throw new Error("Reload inbox before writing state");
      const attachments = await this.githubAttachments(message, github.account.id, acquisition, fence);
      stage({ ...source, provider: "github", ...(attachments && { attachments }) }, body);
      for (const item of plan?.selected ?? []) stage(item.source, item.body);
    }
    await this.admitBatch(state, batch, stored, fence);
    return accepted;
  }

  async acceptTelegramCallback(state: TelegramState, input: TelegramCallbackInput, usernames: readonly string[],
    current?: () => boolean): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const selection = resolveTelegramCallback(state, input);
    if (!selection || selection === "pending") return "irrelevant";
    const { source, body } = selection;
    const referenceBody = await this.readContent(source.reference!.content!.digest);
    return this.acceptTelegram(state, { ...source, body, referenceBody }, usernames, undefined, undefined, current);
  }

  async acceptTelegramReaction(state: TelegramState, botId: string, input: TelegramReactionInput,
    usernames: readonly string[]): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const { updateId, chatId, messageId, senderId, triggeredAt, old, next, context } = input;
    const locator = { botId, chatId, messageId };
    const addressing = { kind: "reaction" as const };
    if (!addedTelegramReactions(old, next).length ||
      !matchesTelegramReception({ target: locator, senderId, triggeredAt, addressing }, state.telegram, usernames)) return "irrelevant";
    const known = knownTelegramMessage(state, locator);
    if (!known || ("source" in known && (known.source.senderBot || known.source.addressing.kind === "unaddressed"))) return "irrelevant";
    const target = "source" in known ? known.source.target : known.result;
    const contentAvailable = "source" in known || known.bodyStored === true;
    const body = "source" in known ? await this.readArtifact(known) :
      known.bodyStored ? await this.readContent(known.bodyDigest) : "";
    const reference: TelegramReferenceContext = "source" in known ?
      { messageId, origin: "received", author: { ...known.source.context?.sender, id: known.source.senderId, bot: false } } :
      { messageId, origin: "published", author: { id: botId, bot: true } };
    const attachment = "source" in known ? known.source.attachment : known.attachment;
    if (attachment) reference.attachment = structuredClone(attachment);
    return this.acceptTelegram(state, {
      provider: "telegram", id: telegramReactionEventId(botId, updateId, triggeredAt), target, senderId, triggeredAt,
      addressing, context, reference, reaction: { updateId, old, next, contentAvailable },
      format: "source" in known ? known.source.format : "text", body,
    }, usernames);
  }

  async preflightTelegram(state: TelegramState, message: TelegramRequest, usernames: readonly string[]): Promise<"eligible" | "duplicate" | "irrelevant"> {
    const result = await this.checkTelegram(state, message, usernames);
    return typeof result === "string" ? result : "eligible";
  }

  private async checkTelegram(state: TelegramState, message: TelegramRequest | TelegramIncoming, usernames: readonly string[]) {
    const { body, referenceBody, attachment: file, protectedContent, ...source }: TelegramRequest | (TelegramIncoming & { protectedContent?: never }) = message;
    if ("sharedAssignmentId" in source || "dedicatedAssignmentId" in source) throw new Error("Unexpected Telegram assignment evidence");
    if ((file !== undefined && !validTelegramFile(file)) || (protectedContent !== undefined && (!file || protectedContent !== true)) ||
      (!isTelegramInteraction(source) && source.reference?.attachment !== undefined && source.reference.attachment !== "unavailable")) {
      throw new Error("Invalid Telegram attachment");
    }
    // Empty media captions need a durable outcome before full incoming validation.
    if (!file || body !== "") validateTelegramIncoming(source, body, referenceBody);
    if (file && (isTelegramInteraction(source) || source.format !== "text" || (!body && (!validTelegramSource(source, source.id) || source.entities?.length)))) {
      throw new Error("Invalid Telegram media message");
    }
    this.validate(state);
    const stored = await this.peekState();
    const telegram = state.telegram;
    if (!stored?.telegram || !samePersistedValue(stored.telegram, telegram) || !samePersistedValue(stored.discord ?? {}, state.discord ?? {}) ||
      !samePersistedValue(stored.slack ?? {}, state.slack ?? {}) ||
      !samePersistedValue(stored.github ?? {}, state.github ?? {}) || !samePersistedValue(stored.messages, state.messages) ||
      !samePersistedValue(stored.replies, state.replies)) {
      throw new Error("Reload inbox before writing state");
    }
    if (!telegram.active || telegram.activatedAt === undefined || source.target.botId !== telegram.config.botId) {
      throw new Error("Telegram inbox binding is not active");
    }
    // Ordinary and peer reception never cover external context.
    if ((source.senderBot || source.addressing.kind === "unaddressed") && source.reference?.origin === "external") {
      delete source.reference;
    }
    if (Object.hasOwn(stored.messages, source.id)) {
      const prior = stored.messages[source.id];
      validateTelegramDuplicate(source, prior, file);
      if (await this.readArtifact(prior) !== body) {
        throw new Error("Telegram inbox duplicate conflict");
      }
      await this.readReference(prior);
      for (const ref of telegramFiles(prior.source)) await this.readFileArtifact(ref, ref.size);
      return "duplicate" as const;
    }
    if (!matchesTelegramReception(source, telegram, usernames)) return "irrelevant" as const;
    return { stored, source, file, protectedContent };
  }

  /** A thrown error holds the Telegram update; all three outcomes permit prefix acknowledgement. */
  async acceptTelegram(state: TelegramState, message: TelegramRequest | TelegramIncoming, usernames: readonly string[], topic?: TelegramTopic,
    outcome?: TelegramAcquisition, current?: () => boolean): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const fence = () => { if (current && !current()) throw new Error("Telegram operation changed"); };
    const checked = await this.checkTelegram(state, message, usernames);
    fence();
    if (typeof checked === "string") return checked;
    const { stored, file, protectedContent } = checked;
    const source: TelegramSource = checked.source;
    const { body, referenceBody } = message;
    if (!!file !== !!outcome) throw new Error("Missing or unexpected Telegram acquisition");
    if (file && outcome) {
      const { fileId: _fileId, ...metadata } = file;
      const reason = protectedContent ? "protected" : (file.declaredSize ?? 0) > 20_000_000 ? "too_large" : undefined;
      if ((reason && (!("reason" in outcome) || reason !== outcome.reason)) || ("reason" in outcome && "bytes" in outcome)) {
        throw new Error("Invalid Telegram acquisition");
      }
      if ("bytes" in outcome) {
        if (!Buffer.isBuffer(outcome.bytes) || outcome.bytes.length > 20_000_000 ||
          (file.declaredSize !== undefined && file.declaredSize !== outcome.bytes.length)) throw new Error("Invalid Telegram file size");
        const extension = { photo: "jpg", video: "mp4", video_note: "mp4", voice: "ogg",
          document: "bin", sticker: "bin", audio: "bin", animation: "bin" }[file.kind];
        const artifact = await this.storeFile(outcome.bytes, safeFileName(file.originalName, file.kind + "." + extension));
        fence();
        source.attachment = { ...metadata, status: "available", artifact };
      } else source.attachment = { ...metadata, status: "unavailable", reason: outcome.reason };
      validateTelegramIncoming(source, body, referenceBody);
    }
    const telegram = state.telegram;
    if (!source.callback) {
      if (telegram.config.privateTopicId !== undefined) source.sharedAssignmentId = telegram.config.assignmentId;
      else if (telegram.config.assignmentFenced) source.dedicatedAssignmentId = telegram.config.assignmentId;
    }
    const { target, senderId, addressing } = source;
    const next = source.context ? { ...state, telegram: { ...telegram, config: observeTelegram(telegram.config, {
      chatId: target.chatId, senderId, triggeredAt: source.triggeredAt, context: source.context,
      topic: topic?.id === target.topicId ? topic : undefined,
    }) } } : state;
    if (source.context && target.topicId !== undefined) {
      const known = next.telegram.config.metadata?.chats[target.chatId]?.topics?.[target.topicId];
      if (known?.name && known.messageId <= target.messageId) source.context = { ...source.context, topicName: known.name };
    }
    // Ordinary and peer reception do not cover the embedded parent or quote.
    if ((source.senderBot || addressing.kind === "unaddressed") && source.reference && source.reference.origin !== "external") {
      source.reference = { origin: source.reference.origin, messageId: source.reference.messageId };
    } else {
      resolveTelegramReferenceAttachment(state, source, usernames);
      if (!source.callback && referenceBody !== undefined) await this.storeContent(referenceBody);
      fence();
    }
    const stem = "telegram-" + (source.reaction ? "reaction-" : source.format === "rich" ? "rich-" : "") + target.messageId;
    const name = source.format === "rich" ? stem :
      semanticStem(body, stem, addressing.kind === "username" ? "@" + addressing.username : undefined);
    await this.admitBatch(next, [{ source, body, stem: name }], stored, fence);
    Object.assign(state, next);
    return "accepted";
  }

  private async slackSnapshot(state: SlackState, current: () => boolean) {
    const fence = () => { if (!current()) throw new Error("Slack operation changed"); };
    fence();
    const stored = await this.peekState();
    fence();
    if (!hasSlack(stored) || !stored.slack.active || !samePersistedValue(state.slack, stored.slack)) return;
    if (!samePersistedValue(state, stored)) throw new Error("Reload inbox before writing state");
    return { stored, fence };
  }

  // Acknowledge only after this resolves. Candidates never enter messages before acquisition.
  async stageSlack(state: SlackState, stage: SlackStage, current: () => boolean): Promise<"staged" | "duplicate" | "irrelevant"> {
    const snapshot = await this.slackSnapshot(state, current);
    if (!snapshot || !validSlackStage(stage, stage.id, state.slack.config)) return "irrelevant";
    const { id } = stage;
    const prior = state.slackStages?.[id];
    if (prior && !samePersistedValue(stage, prior)) throw new Error("Conflicting Slack stage");
    if (prior || Object.hasOwn(state.messages, id)) return "duplicate";
    const next = { ...state, slackStages: { ...state.slackStages, [id]: stage } };
    this.validate(next);
    await this.writeState(next, this.sessionFile, snapshot.fence);
    Object.assign(state, next);
    return "staged";
  }

  async discardSlack(state: SlackState, id: string, current: () => boolean): Promise<void> {
    const snapshot = await this.slackSnapshot(state, current);
    if (!snapshot || !Object.hasOwn(state.slackStages ?? {}, id)) return;
    const slackStages = { ...state.slackStages };
    delete slackStages[id];
    await this.writeState({ ...state, slackStages }, this.sessionFile, snapshot.fence);
    state.slackStages = slackStages;
  }

  async acceptSlack(state: SlackState, source: SlackSource, body: string, referenceBody: string | undefined,
    current: () => boolean): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const snapshot = await this.slackSnapshot(state, current);
    if (!snapshot) return "irrelevant";
    if (!validSlackSource(source, source.id) || typeof body !== "string" || /\p{Cs}/u.test(body) ||
      (referenceBody !== undefined && (typeof referenceBody !== "string" || /\p{Cs}/u.test(referenceBody))) ||
      source.reference?.digest !== (referenceBody === undefined ? undefined : digest(referenceBody))) throw new Error("Invalid Slack input");
    const config = state.slack.config;
    if (source.policyRevision !== config.policyRevision || !matchesSlackDelivery(source, config)) return "irrelevant";
    if (Object.hasOwn(state.messages, source.id)) return "duplicate";
    const stage = state.slackStages?.[source.id];
    if (!stage || !matchesStage(stage, source, body)) throw new Error("Missing or conflicting Slack stage");
    validateSlackRecord({ contentDigest: digest(body) }, source, state);
    for (const ref of slackFiles(source)) {
      snapshot.fence();
      await this.readFileArtifact(ref, ref.size);
    }
    if (referenceBody !== undefined) await this.storeContent(referenceBody);
    snapshot.fence();
    const stem = semanticStem(body, "slack-" + source.kind + "-" + source.target.ts);
    await this.admitBatch(state, [{ source, body, stem }], snapshot.stored, snapshot.fence);
    return "accepted";
  }

  async acceptDiscord(state: DiscordState, source: DiscordSource, body: string, referenceBody: string | undefined,
    current: () => boolean): Promise<"accepted" | "duplicate" | "irrelevant"> {
    const fence = () => { if (!current()) throw new Error("Discord operation changed"); };
    fence();
    if (!validDiscordSource(source, source.id) || typeof body !== "string" || /\p{Cs}/u.test(body) ||
      (referenceBody !== undefined && (typeof referenceBody !== "string" || /\p{Cs}/u.test(referenceBody))) ||
      source.reference?.digest !== (referenceBody === undefined ? undefined : digest(referenceBody))) {
      throw new Error("Invalid Discord input");
    }
    const stored = await this.peekState();
    if (!hasDiscord(stored) || !samePersistedValue(stored.discord, state.discord) || !state.discord.active ||
      state.discord.config.policyRevision !== source.policyRevision || !matchesDiscordDelivery(source, state.discord.config)) return "irrelevant";
    if (!samePersistedValue(state, stored)) throw new Error("Reload inbox before writing state");
    if (Object.hasOwn(stored.messages, source.id)) return "duplicate";
    if (source.kind === "message" && !body && !source.attachments?.length && !referenceBody && !source.reference?.attachments?.length) return "irrelevant";
    for (const ref of discordFiles(source)) {
      fence();
      await this.readFileArtifact(ref, ref.size);
    }
    if (referenceBody !== undefined) await this.storeContent(referenceBody);
    fence();
    const stem = semanticStem(body, "discord-" + source.kind + "-" + source.target.messageId);
    await this.admitBatch(state, [{ source, body, stem }], stored, fence);
    return "accepted";
  }

  private async admitBatch(state: ProviderState, batch: Admission[], stored: ProviderState | undefined, fence?: () => void) {
    this.validate(state);
    await this.directoriesReady(true, [...this.directories, this.artifacts, this.files, this.reservations]);
    const assigned = new Set([...Object.values(state.messages), ...Object.values(stored?.messages ?? {})]
      .map(record => record.fileName));
    const staged = new Map<string, ProviderRecord>();
    for (const { source, body, stem } of batch) {
      const artifactPath = this.artifactPath(source.id);
      const bytes = Buffer.from(body, "utf8");
      const contentDigest = hash(bytes);
      await publishImmutable(artifactPath, bytes);
      const canonical = await readVerified(artifactPath, contentDigest, "Inbox artifact conflict");
      const fileName = await allocateName(this.files, this.reservations, artifactPath, canonical.stat, stem, assigned);
      assigned.add(fileName);
      const base: RecordBase = {
        messageId: source.id, deliveryId: randomUUID(), artifactPath, fileName, contentDigest,
        status: "pending", receivedAt: new Date().toISOString(),
      };
      // All provider variants start with the same base and no feedback.
      const provenance = source.provider === "github" && hasGitHub(state) ? githubProvenance(state) : undefined;
      staged.set(source.id, { ...base, source, ...(provenance && { githubProvenance: provenance }) } as ProviderRecord);
    }
    const next = { ...state, messages: { ...state.messages, ...Object.fromEntries(staged) } };
    this.checkHistory(next, stored);
    for (const { source } of batch) {
      if (source.provider === "slack") {
        next.slackStages = { ...next.slackStages };
        delete next.slackStages[source.id];
      }
    }
    this.validate(next);
    await this.writeState(next, this.sessionFile, fence);
    if (this.sessionFile !== undefined) next.sessionFile = this.sessionFile;
    Object.assign(state, next);
  }

  async readArtifact(record: RecordBase): Promise<string> {
    return readArtifact(this.exposedPath(record), record, [...this.directories, this.artifacts], this.reservations, this.files);
  }
}

export function envelope(record: ProviderRecord, handle: string, body: string, resolvedPath = record.artifactPath, referenceBody?: string,
  filePath?: (ref: FileArtifact) => string, referencePath?: string): string {
  const metadata = record.source;
  if (metadata.provider === "slack") return slackEnvelope(metadata, record.deliveryId, body, resolvedPath, referenceBody, filePath, referencePath);
  if (metadata.provider === "discord") return discordEnvelope(metadata, record.deliveryId, body, resolvedPath, referenceBody, filePath, referencePath);
  return metadata.provider === "github"
    ? githubEnvelope(metadata, record.deliveryId, handle, body, resolvedPath, filePath)
    : telegramEnvelope(metadata, record.deliveryId, body, resolvedPath, referenceBody, filePath, referencePath);
}
