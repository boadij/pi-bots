import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { TelegramRecord, TelegramReply, TelegramBinding } from "../telegram/model.ts";
import type { ReactionTarget, GitHubRecord, GitHubBinding, GitHubReply } from "../github/model.ts";

export class ConfigError extends Error {}

export type DeliveryStatus = "pending" | "dispatching" | "delivered" | "uncertain" | "discarded";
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
export type ProviderRecord = GitHubRecord | TelegramRecord;
export type ProviderReply = GitHubReply | TelegramReply;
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
};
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
// Optional fields set to undefined are absent after the JSON round trip.
export function samePersistedValue(a: object, b: object): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}
