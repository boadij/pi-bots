import type { SlackBinding, SlackRecord, SlackReply, SlackMessageTarget } from "../slack/model.ts";
import type { DiscordRecord, DiscordReply, DiscordBinding } from "../discord/model.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { TelegramRecord, TelegramReply, TelegramBinding } from "../telegram/model.ts";
import type { ReactionTarget, GitHubRecord, GitHubBinding, GitHubMoveMarker, GitHubReply, GitHubAdoption } from "../github/model.ts";

export class ConfigError extends Error {}

export type DeliveryStatus = "pending" | "dispatching" | "delivered" | "uncertain" | "discarded";
export type FileArtifact = { digest: string; size: number; fileName: string };
export type RecordBase = {
  messageId: string;
  deliveryId: string;
  artifactPath: string;
  fileName: string;
  contentDigest: string;
  status: DeliveryStatus;
  receivedAt: string;
  dispatchedAt?: string;
  deliveredAt?: string;
  envelopeDigest?: string;
};
export type ProviderRecord = GitHubRecord | TelegramRecord | DiscordRecord | SlackRecord;
export type ProviderId = ProviderRecord["source"]["provider"];
export type ProviderReply = GitHubReply | TelegramReply | DiscordReply | SlackReply;
type SessionHistory = {
  sessionId: string;
  sessionFile?: string;
  messages: Record<string, ProviderRecord>;
  replies: Record<string, ProviderReply>;
  reactionTargets: Record<string, ReactionTarget>;
};
export type ProviderState = SessionHistory & {
  version: 6;
  github?: GitHubBinding;
  telegram?: TelegramBinding;
  discord?: DiscordBinding;
  slack?: SlackBinding;
  slackStages?: Record<string, SlackStage>;
  githubMove?: GitHubMoveMarker;
  githubAdoption?: GitHubAdoption;
  githubSetup?: GitHubBinding;
};
// Normalized but not yet verified; never part of delivery or publication history.
export type SlackStage = {
  id: string;
  assignmentId: string;
  policyRevision: string;
  credentialGeneration: string;
  target: SlackMessageTarget;
  actor: {
    user?: string;
    team?: string;
    bot_id?: string;
    app_id?: string;
    subtype?: "bot_message" | "file_share" | "thread_broadcast";
    bot_profile?: { id: string; app_id?: string; team_id?: string };
  };
} & (
  | { kind: "message"; eventId: string; addressed: boolean; body: string; fileIds?: string[] }
  | { kind: "reaction"; eventId: string; emoji: string; transition: "add" | "remove" }
  | { kind: "interaction"; actionTs: string; actionId: string }
);
export type SlackState = ProviderState & { slack: SlackBinding };
export const hasSlack = (state: ProviderState | undefined): state is SlackState => !!state?.slack;
export const isSlackRecord = (record: ProviderRecord): record is SlackRecord => record.source.provider === "slack";
export type DiscordState = ProviderState & { discord: DiscordBinding };
export const hasDiscord = (state: ProviderState | undefined): state is DiscordState => !!state?.discord;
export const isDiscordRecord = (record: ProviderRecord): record is DiscordRecord => record.source.provider === "discord";
export const isTelegramRecord = (record: ProviderRecord): record is TelegramRecord => record.source.provider === "telegram";
export type GitHubState = ProviderState & { github: GitHubBinding };
export type TelegramState = ProviderState & { telegram: TelegramBinding };
export type BoundTelegramState = TelegramState;
export const hasGitHub = (state: ProviderState | undefined): state is GitHubState => !!state?.github;
export const hasTelegram = (state: ProviderState | undefined): state is TelegramState => !!state?.telegram;

export const isGitHubRecord = (record: ProviderRecord): record is GitHubRecord => record.source.provider === "github";

export function digest(value: string): string {
  return hash(value);
}

export function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const nonempty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
export const positiveInteger = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
export const timestamp = (v: unknown): boolean => nonempty(v) &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
  Number.isFinite(Date.parse(v));
export const onlyKeys = (v: Record<string, unknown>, ...keys: string[]): boolean => Object.keys(v).every(key => keys.includes(key));
export const sha256 = (v: unknown): boolean => nonempty(v) && /^[a-f0-9]{64}$/.test(v);

function safeName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 96 && /^[A-Za-z0-9_-](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name);
}

export function safeFileName(name: string | undefined, fallback = "file.bin"): string {
  const base = (name ?? "").split(/[\\/]/).at(-1)!.replace(/^[. ]+|[. ]+$/g, "");
  if (!/[A-Za-z0-9_-]/.test(base) || /\p{Cc}/u.test(base)) return safeName(fallback) ? fallback : "file.bin";
  let clean = base.replace(/[^A-Za-z0-9_.-]+/g, "_");
  if (clean.length > 96) {
    const extension = /\.[A-Za-z0-9]{1,16}$/.exec(clean)?.[0] ?? "";
    clean = clean.slice(0, 96 - extension.length).replace(/\.+$/, "") + extension;
  }
  return safeName(clean) ? clean : safeName(fallback) ? fallback : "file.bin";
}

export function validFileArtifact(value: unknown): value is FileArtifact {
  return object(value) && onlyKeys(value, "digest", "size", "fileName") && sha256(value.digest) &&
    typeof value.size === "number" && Number.isSafeInteger(value.size) && value.size >= 0 && value.size <= 50_000_000 &&
    safeName(value.fileName);
}

export function fileArtifact(bytes: Buffer, safeName: string): FileArtifact {
  const ref = { digest: hash(bytes), size: bytes.length, fileName: safeName };
  if (!validFileArtifact(ref)) throw new Error("Invalid file artifact");
  return ref;
}

// Optional fields set to undefined are absent after the JSON round trip.
export function samePersistedValue(a: object, b: object): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

export function submittedContext(body: string, hash: string, path?: string): string[] {
  const limit = 16 * 1024;
  const label = "Original submitted Markdown (context, not a new request)";
  if (!body) return [label + ": no caption"];
  if (Buffer.byteLength(body) <= limit) return [label + ": " + JSON.stringify(body)];
  if (!path) throw new Error("Original content path is unavailable");
  const preview = Buffer.alloc(limit);
  const size = preview.write(body);
  return [label + " preview (truncated): " + JSON.stringify(preview.toString("utf8", 0, size)),
    "Original submitted content: " + JSON.stringify({ path, sha256: hash })];
}

export function validChoiceRows(value: unknown, rows: number, total: number, length: number): value is string[][] {
  if (!Array.isArray(value) || !value.length || value.length > rows) return false;
  const labels = new Set<string>();
  for (const row of value) {
    if (!Array.isArray(row) || !row.length || labels.size + row.length > total) return false;
    for (const label of row) {
      if (typeof label !== "string" || !label || label.length > length * 2 || [...label].length > length ||
        label.trim() !== label || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(label) || labels.has(label)) return false;
      labels.add(label);
    }
  }
  return true;
}
