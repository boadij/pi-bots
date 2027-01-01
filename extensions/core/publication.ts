import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { readLocalUpload, resolveUploadPath } from "./artifacts.ts";
import { discordFiles, discordReference } from "../discord/model.ts";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { sameReplyRequest } from "./inbox.ts";
import { ConfigError, digest, safeFileName, isTelegramRecord, isDiscordRecord, isSlackRecord, type GitHubState, type ProviderId, type ProviderReply } from "./model.ts";
import { authorizedSlackIntent, isSlackFileId, slackFiles, slackReference, validSlackReply,
  type SlackFileTarget, type SlackMessageTarget, type SlackReply } from "../slack/model.ts";
import { telegramReference } from "../telegram/model.ts";
import type { SessionRuntime, SessionCoordinator } from "./session.ts";

const attachment = Type.Object({
  path: Type.String({ minLength: 1, description: "Readable local file outside Pi profile/session storage, or exact path of a verified attachment received in this session." }),
  presentation: Type.Optional(Type.Union([Type.Literal("document"), Type.Literal("photo")], { description: "Document by default. Telegram and Slack up to 50 MB. Discord up to 20 MiB per file and 25 MiB per encoded request, subject to lower server limits. Only Telegram supports photos (JPEG/PNG up to 10 MB, may be transformed)." })),
}, { additionalProperties: false });
export type AttachmentInput = Static<typeof attachment>;
const buttons = Type.Array(
  Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { minItems: 1, maxItems: 16 }),
  { minItems: 1, maxItems: 8, description: "Distinct plain-text choices. Telegram: up to 16 labels, each 1–64 Unicode code points. Discord: up to 5 rows of 5, each label up to 80 characters. Slack: up to 5 rows, 16 labels per row and 25 total, each 1–75 Unicode code points. Slack buttons cannot accompany a file." },
);
export const sendParameters = Type.Object({
  destination: Type.String({ minLength: 1, description: "Exact supplied GitHub URL or bot-bound reply or conversation reference. GitHub issue and PR links (even review permalinks) post ordinary thread comments. Discussion URLs post top-level comments. Discussion comment links reply under the top-level comment." }),
  body: Type.Optional(Type.String({ description: "Nonblank Markdown unless attaching a file. GitHub and Telegram text up to 256 KiB UTF-8. Automatic Markdown file above 32,768 code points on Telegram or 2,000 UTF-16 units on Discord (requires attachment permission). Telegram upload captions are plain text up to 1024 UTF-16 units. Slack allows 3,000 characters after escaping. For longer Slack text use an authorized document." })),
  attachment: Type.Optional(attachment),
  buttons: Type.Optional(buttons),
}, { additionalProperties: false });
const replyFailureReason = Type.Union([
  Type.Literal("not_authorized"), Type.Literal("authority_changed"), Type.Literal("invalid_request"),
  Type.Literal("destination_rejected"), Type.Literal("verification_failed"), Type.Literal("rate_limited"),
  Type.Literal("cancelled"), Type.Literal("storage_failed"), Type.Literal("write_rejected"),
  Type.Literal("attachment_rejected"), Type.Literal("previously_failed"), Type.Literal("call_id_conflict"),
]);
export type ReplyFailureReason = Static<typeof replyFailureReason>;
type SubmissionFailure = ReplyFailureReason | { reason: ReplyFailureReason; detail: string } | undefined;
const replyFailureMessages: Record<ReplyFailureReason, string> = {
  not_authorized: "An active, verified session with GitHub writes enabled is required.",
  authority_changed: "GitHub write authorization changed before submission. Check the session and GitHub authentication.",
  invalid_request: "Expected a GitHub conversation URL, a valid tool-call ID, and a valid Markdown body without a self-mention.",
  destination_rejected: "The GitHub conversation is invalid or outside the configured reply scope.",
  attachment_rejected: "Attachment is unavailable or not a permitted regular file within the size limit. No message was sent. Use a readable local file outside Pi profile/session storage or an exact verified attachment received in this session.",
  verification_failed: "Could not verify the GitHub credential or conversation. Check authentication and repository access.",
  rate_limited: "GitHub rate limited verification before the reply was submitted.",
  cancelled: "The publication was cancelled before submission.",
  storage_failed: "Could not save the publication intent. No message was submitted.",
  write_rejected: "GitHub rejected the reply without publishing it.",
  previously_failed: "This tool call previously failed without publishing; it was not resubmitted.",
  call_id_conflict: "This tool-call ID was already used for a different publication.",
};
export class WritePreparationError extends Error {
  readonly reason: "authority_changed" | "cancelled" | "destination_rejected" | "attachment_rejected";
  constructor(reason: WritePreparationError["reason"]) {
    super(replyFailureMessages[reason]);
    this.reason = reason;
  }
}

export async function prepareLocalFile(b: SessionRuntime, ctx: ExtensionContext, cwd: string, input: string, max: number, beforeRead?: () => void) {
  let path: string;
  try { path = resolveUploadPath(input, cwd); }
  catch { throw new WritePreparationError("attachment_rejected"); }
  for (const record of Object.values(b.state!.messages)) {
    const files = isTelegramRecord(record) && record.source.attachment?.status === "available" ? [record.source.attachment.artifact] :
      isDiscordRecord(record) ? discordFiles(record.source) : isSlackRecord(record) ? slackFiles(record.source) : [];
    const ref = files.find(item => b.inbox.exposedFilePath(item) === path);
    if (!ref) continue;
    if (ref.size > max) throw new RangeError("Attachment exceeds the native file limit");
    try {
      return { bytes: await b.inbox.readFileArtifact(ref, max), fileName: ref.fileName };
    } catch (error) {
      if (b.coordinator.bound(b)) b.coordinator.failStorage(b);
      throw error;
    }
  }
  // An opened transcript may be outside the manager's directory for new sessions.
  const excluded = [resolve(b.coordinator.agentDir()), resolve(getAgentDir()), resolve(homedir(), CONFIG_DIR_NAME, "agent"),
    dirname(resolve(b.file!)), resolve(b.file!)];
  for (const manager of new Set([ctx.sessionManager, b.ctx.sessionManager])) {
    const directory = manager.getSessionDir?.();
    const parent = manager.getHeader?.()?.parentSession;
    if (directory) excluded.push(resolve(directory));
    if (parent) excluded.push(resolve(parent), dirname(resolve(parent)));
  }
  const bytes = await readLocalUpload(path, excluded, max, beforeRead).catch(() => { throw new WritePreparationError("attachment_rejected"); });
  return { bytes, fileName: safeFileName(path) };
}

export function destinationProvider(destination: unknown): ProviderId | undefined {
  if (typeof destination !== "string") return;
  if (destination.startsWith("telegram:")) return "telegram";
  if (destination.startsWith("slack:")) return "slack";
  if (destination.startsWith("discord:")) return "discord";
  if (destination.startsWith("https://github.com/")) return "github";
}

function slackResultReference(result: SlackMessageTarget | SlackFileTarget) {
  return slackReference(result) + ":" + ("ts" in result ? result.ts : result.fileId);
}

export const sendOutput = Type.Union([
  Type.Object({ status: Type.Literal("published"), reference: Type.String(), registered: Type.Boolean() }),
  Type.Object({ status: Type.Literal("failed"), reason: replyFailureReason }),
  Type.Object({ status: Type.Literal("uncertain") }),
]);

function sendResult(structuredContent: Static<typeof sendOutput>, text: string) {
  return { structuredContent, content: [{ type: "text" as const, text }], details: undefined,
    isError: structuredContent.status !== "published" || !structuredContent.registered };
}

export function published(reference: string, registered: boolean, diagnostic = "Local registration failed.") {
  return sendResult({ status: "published", reference, registered }, "Published: " + reference +
    (registered ? "" : ". " + diagnostic + " Do not repost."));
}

// Publication completion may outlive authority but may not write to a replacement session
// or replace a competing outcome for the call.
function registerReplyOutcome(b: SessionRuntime, sameSession: () => boolean, intent: ProviderReply, outcome: ProviderReply,
  publishedTarget?: GitHubState["reactionTargets"][string]) {
  return b.coordinator.serialized(async () => {
    if (!sameSession()) return false;
    const state = b.state!;
    if (state.replies[intent.id] !== intent) return false;
    const reactionTargets = publishedTarget ? { ...state.reactionTargets, [publishedTarget.contentId]: publishedTarget } : state.reactionTargets;
    const saved = await b.coordinator.commit(b, { ...state, replies: { ...state.replies, [intent.id]: outcome }, reactionTargets });
    if (saved) b.coordinator.status(b);
    return saved;
  });
}

export type ReplyTransaction = ReturnType<typeof replyTransaction>;

export function replyTransaction(coordinator: SessionCoordinator, ctx: ExtensionContext, toolCallId: string, provider: ProviderId | undefined) {
  const telegramProblems: Partial<Record<ReplyFailureReason, string>> = {
    not_authorized: "Telegram writes require an active verified session. File publication also requires an upload grant.",
    authority_changed: "Telegram write authority changed before submission; check the session and account.",
    invalid_request: "Expected a Telegram destination, valid call ID and nonblank Markdown or one attachment with an optional plain caption.",
    destination_rejected: "The Telegram destination is invalid or outside the current authorized scope.",
    verification_failed: "Could not verify the Telegram binding, destination or attachment.",
    rate_limited: "Telegram output is rate limited. Wait before trying again.",
    write_rejected: "Telegram definitively rejected the message.",
  };
  const discordProblems: Partial<Record<ReplyFailureReason, string>> = {
    not_authorized: "Discord writes require an active verified assignment with outgoing messages enabled.",
    authority_changed: "Discord write authority changed before submission.",
    invalid_request: "Expected a verified Discord destination and a valid message, file or choice layout.",
    destination_rejected: "The Discord destination is unavailable or outside the current authorized scope.",
    verification_failed: "Could not verify the Discord assignment, destination or attachment.",
    rate_limited: "Discord rate limited the operation before publication.",
    write_rejected: "Discord definitively rejected the message.",
  };
  const slackProblems: Partial<Record<ReplyFailureReason, string>> = {
    not_authorized: "Slack writes require an active verified assignment. Files also require upload permission.",
    authority_changed: "Slack write authority changed before submission.",
    invalid_request: "Expected a Slack destination, valid message, file or choice layout.",
    destination_rejected: "The Slack destination is unavailable or outside the current authorized scope.",
    verification_failed: "Could not verify the Slack assignment, destination or attachment.",
    rate_limited: "Slack rate limited the operation before publication.",
    write_rejected: "Slack definitively rejected the publication.",
  };
  const failed = (reason: ReplyFailureReason, detail?: string) => sendResult({ status: "failed", reason },
    detail ?? (provider === "telegram" ? telegramProblems[reason] : provider === "discord" ? discordProblems[reason] :
      provider === "slack" ? slackProblems[reason] : undefined) ?? replyFailureMessages[reason]);
  const uncertain = () => sendResult({ status: "uncertain" },
    "The message may have been published. Inspect the external conversation before issuing a new call; this call will not repost.");
  const candidate = coordinator.current;
  const binding = candidate?.file && coordinator.bound(candidate) && candidate.id === ctx.sessionManager.getSessionId() &&
    candidate.file === ctx.sessionManager.getSessionFile() ? candidate : undefined;
  const previous = () => {
    const replies = binding?.state?.replies;
    return replies && Object.hasOwn(replies, toolCallId) ? replies[toolCallId] : undefined;
  };
  const withoutFingerprint = (reason: ReplyFailureReason, detail?: string) => {
    const prior = previous();
    // Without a verified match, don't disclose a previous publication reference
    // or imply that a possibly published operation definitively failed.
    return prior && prior.status !== "failed" ? uncertain() : failed(reason, detail);
  };
  // Wait for earlier intent commits before concluding that there was no prior publication.
  const reject = (reason: ReplyFailureReason, detail?: string) => {
    if (provider && reason === "not_authorized" && !detail) {
      const telegram = provider === "telegram" ? binding?.state?.telegram?.config : undefined;
      if (telegram && binding?.telegram.movedAssignment === telegram.assignmentId) {
        detail = "This Telegram connection was moved or replaced.";
      } else if (binding?.state?.[provider]?.config.writesEnabled === false) {
        detail = ({ telegram: "Telegram", github: "GitHub", discord: "Discord", slack: "Slack" })[provider] + " outgoing messages are disabled for this session.";
      }
    }
    return coordinator.serialized(async () => withoutFingerprint(reason, detail));
  };
  const reserve = async (b: SessionRuntime, intent: ProviderReply, assertLive: () => void, failure: (error: unknown) => ReplyFailureReason,
    body?: string, attachmentBytes?: Buffer) => b.coordinator.serialized(async () => {
    try { assertLive(); }
    catch (error) { return withoutFingerprint(failure(error)); }
    if (intent.id !== toolCallId || intent.provider !== provider || intent.status !== "publishing" ||
      (intent.provider !== "github" && (body === undefined || digest(body) !== intent.bodyDigest))) return withoutFingerprint("invalid_request");
    if (intent.provider === "slack" && (intent.fileId !== undefined || !validSlackReply(intent, toolCallId))) return withoutFingerprint("invalid_request");
    const state = b.state!;
    const prior = previous();
    if (prior) {
      // GitHub recognizes historical calls across deliberate account switches
      // only after verifying the destination under current write authority.
      const request = prior.provider === "github" && intent.provider === "github" ? { ...intent, accountId: prior.accountId, githubProvenance: prior.githubProvenance } : intent;
      if (!sameReplyRequest(prior, request)) return withoutFingerprint("call_id_conflict");
      if (prior.status === "published") return published(prior.provider === "github" ? prior.url :
        prior.provider === "slack" ? slackResultReference(prior.result) :
        prior.provider === "telegram" ? telegramReference(prior.result) : discordReference(prior.result), true);
      if (prior.status === "failed") return failed("previously_failed");
      return uncertain();
    }
    const artifact = intent.provider === "github" ? undefined : intent.attachment?.artifact;
    if (artifact) {
      if (!attachmentBytes || body === undefined) return failed("verification_failed");
      try {
        const stored = await b.inbox.storeFile(attachmentBytes, artifact.fileName);
        if (stored.digest !== artifact.digest || stored.size !== artifact.size || stored.fileName !== artifact.fileName) {
          return failed("verification_failed");
        }
      } catch { if (b.coordinator.bound(b)) b.coordinator.failStorage(b); return failed("storage_failed"); }
      try { assertLive(); }
      catch (error) { return withoutFingerprint(failure(error)); }
    }
    if (body !== undefined) {
      try { await b.inbox.storeContent(body); }
      catch { if (b.coordinator.bound(b)) b.coordinator.failStorage(b); return failed("storage_failed"); }
      try { assertLive(); }
      catch (error) { return withoutFingerprint(failure(error)); }
    }
    const fence = intent.provider === "telegram" && artifact && state.telegram?.config.privateTopicId ? () => {
      try { assertLive(); } catch { throw new ConfigError("Shared upload authority changed."); }
    } : undefined;
    if (!await b.coordinator.commit(b, { ...state, replies: { ...state.replies, [intent.id]: intent } }, fence)) {
      if (fence && !b.blocked) return withoutFingerprint("authority_changed");
      return failed("storage_failed");
    }
  });
  async function submit<T>(b: SessionRuntime, intent: Exclude<ProviderReply, { status: "published" }>, sameSession: () => boolean,
    check: () => void | Promise<void>, send: () => Promise<T>, classify: (error: unknown, submitting: boolean) => SubmissionFailure | Promise<SubmissionFailure>,
    complete: (result: T) => ProviderReply, present: (result: T, registered: boolean) => ReturnType<typeof sendResult>,
    reactionTarget?: (result: T) => GitHubState["reactionTargets"][string], currentIntent = () => intent) {
    if (intent.id !== toolCallId || intent.provider !== provider || intent.status !== "publishing" ||
      b !== binding || previous() !== intent) return withoutFingerprint("invalid_request");
    let submitting = false;
    let result: T;
    try {
      await check();
      submitting = true;
      result = await send();
    } catch (error) {
      const reason = await classify(error, submitting);
      const pending = currentIntent();
      await registerReplyOutcome(b, sameSession, pending, { ...pending, status: reason ? "failed" : "uncertain" });
      if (!reason) return uncertain();
      return typeof reason === "string" ? failed(reason) : failed(reason.reason, reason.detail);
    }
    const registered = await registerReplyOutcome(b, sameSession, currentIntent(), complete(result), reactionTarget?.(result));
    return present(result, registered);
  }
  function submitSlack(b: SessionRuntime, intent: Exclude<SlackReply, { status: "published" }>, sameSession: () => boolean,
    check: () => void | Promise<void>, send: (allocated: (fileId: string) => Promise<void>) => Promise<SlackMessageTarget | SlackFileTarget>,
    classify: Parameters<typeof submit>[5]) {
    let pending = intent;
    const invalidReceipt = new Error("Unconfirmed Slack publication");
    const allocationFailed = new Error("Could not register Slack file allocation");
    // The upload capability is ephemeral; persist only the native ID, before sharing.
    const allocated = async (fileId: string) => {
      if (!intent.attachment || pending.fileId || !isSlackFileId(fileId)) throw allocationFailed;
      const next = { ...intent, fileId };
      if (!await registerReplyOutcome(b, () => sameSession() && authorizedSlackIntent(b.state!, next), intent, next)) {
        throw allocationFailed;
      }
      pending = next;
    };
    return submit(b, intent, sameSession, check, async () => {
      const result = await send(allocated);
      const outcome = { ...pending, status: "published" as const, publishedAt: new Date().toISOString(), result };
      if (!validSlackReply(outcome, toolCallId)) throw invalidReceipt;
      return outcome;
    }, (error, submitting) => error === invalidReceipt ? undefined : error === allocationFailed ? "storage_failed" : classify(error, submitting),
    outcome => outcome, ({ result }, registered) => published(slackResultReference(result), registered), undefined, () => pending);
  }
  return { reject, reserve, submit, submitSlack };
}
