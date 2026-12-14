import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { sameReplyRequest } from "./inbox.ts";
import type { GitHubState, ProviderReply } from "./model.ts";
import { telegramReference } from "../telegram/model.ts";
import type { SessionRuntime, SessionCoordinator } from "./session.ts";

const attachment = Type.Object({
  path: Type.String({ minLength: 1, description: "Authorized readable local file outside Pi profile/session storage, or exact verified received attachment path." }),
  presentation: Type.Optional(Type.Union([Type.Literal("document"), Type.Literal("photo")], { description: "Document by default; photo only for JPEG/PNG." })),
}, { additionalProperties: false });
export type AttachmentInput = Static<typeof attachment>;
const buttons = Type.Array(
  Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 16 }),
  { minItems: 1, maxItems: 8, description: "Telegram only: up to 16 distinct labels total, each 1–64 Unicode code points." },
);
export const sendParameters = Type.Object({
  destination: Type.String({ minLength: 1, description: "Exact supplied GitHub URL or Telegram reply or conversation reference." }),
  body: Type.Optional(Type.String({ description: "Nonblank Markdown unless sending an attachment; attachment captions are plain text (up to 1024 UTF-16 units)." })),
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

export function replyTransaction(coordinator: SessionCoordinator, ctx: ExtensionContext, toolCallId: string, telegramBinding: boolean) {
  const telegramProblems: Partial<Record<ReplyFailureReason, string>> = {
    not_authorized: "Telegram writes require an active verified session. File publication also requires an upload grant.",
    authority_changed: "Telegram write authority changed before submission; check the session and account.",
    invalid_request: "Expected a Telegram destination, valid call ID and nonblank Markdown or one attachment with an optional plain caption.",
    destination_rejected: "The Telegram destination is invalid or outside the current authorized scope.",
    verification_failed: "Could not verify the Telegram binding, destination or attachment.",
    rate_limited: "Telegram rate limited verification before submission.",
    write_rejected: "Telegram definitively rejected the message.",
  };
  const failed = (reason: ReplyFailureReason, detail?: string) => sendResult({ status: "failed", reason },
    detail ?? (telegramBinding ? telegramProblems[reason] : undefined) ?? replyFailureMessages[reason]);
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
    if (reason === "not_authorized" && !detail) {
      const telegram = telegramBinding ? binding?.state?.telegram?.config : undefined;
      if (telegram && binding?.telegram.movedAssignment === telegram.assignmentId) {
        detail = "This Telegram connection was moved or replaced.";
      } else if ((telegramBinding ? telegram : binding?.state?.github?.config)?.writesEnabled === false) {
        detail = (telegramBinding ? "Telegram" : "GitHub") + " outgoing messages are disabled for this session.";
      }
    }
    return coordinator.serialized(async () => withoutFingerprint(reason, detail));
  };
  const reserve = async (b: SessionRuntime, intent: ProviderReply, assertLive: () => void, failure: (error: unknown) => ReplyFailureReason,
    telegramBody?: string, attachmentBytes?: Buffer) => b.coordinator.serialized(async () => {
    try { assertLive(); }
    catch (error) { return withoutFingerprint(failure(error)); }
    const state = b.state!;
    const prior = previous();
    if (prior) {
      // GitHub recognizes historical calls across deliberate account switches
      // only after verifying the destination under current write authority.
      const request = prior.provider === "github" && intent.provider === "github" ? { ...intent, accountId: prior.accountId } : intent;
      if (!sameReplyRequest(prior, request)) return withoutFingerprint("call_id_conflict");
      if (prior.status === "published") return published(prior.provider === "github" ? prior.url : telegramReference(prior.result), true);
      if (prior.status === "failed") return failed("previously_failed");
      return uncertain();
    }
    const artifact = intent.provider === "telegram" ? intent.attachment?.artifact : undefined;
    if (artifact) {
      if (!attachmentBytes || telegramBody === undefined) return failed("verification_failed");
      try {
        const stored = await b.inbox.storeFile(attachmentBytes, artifact.fileName);
        if (stored.digest !== artifact.digest || stored.size !== artifact.size || stored.fileName !== artifact.fileName) {
          return failed("verification_failed");
        }
      } catch { if (b.coordinator.bound(b)) b.coordinator.failStorage(b); return failed("storage_failed"); }
      try { assertLive(); }
      catch (error) { return withoutFingerprint(failure(error)); }
    }
    if (telegramBody !== undefined) {
      try { await b.inbox.storeTelegramContent(telegramBody); }
      catch { if (b.coordinator.bound(b)) b.coordinator.failStorage(b); return failed("storage_failed"); }
      try { assertLive(); }
      catch (error) { return withoutFingerprint(failure(error)); }
    }
    if (!await b.coordinator.commit(b, { ...state, replies: { ...state.replies, [intent.id]: intent } })) return failed("storage_failed");
  });
  async function submit<T>(b: SessionRuntime, intent: Exclude<ProviderReply, { status: "published" }>, sameSession: () => boolean,
    check: () => void | Promise<void>, send: () => Promise<T>, classify: (error: unknown, submitting: boolean) => ReplyFailureReason | undefined | Promise<ReplyFailureReason | undefined>,
    complete: (result: T) => ProviderReply, present: (result: T, registered: boolean) => ReturnType<typeof sendResult>,
    reactionTarget?: (result: T) => GitHubState["reactionTargets"][string]) {
    let submitting = false;
    let result: T;
    try {
      await check();
      submitting = true;
      result = await send();
    } catch (error) {
      const reason = await classify(error, submitting);
      await registerReplyOutcome(b, sameSession, intent, { ...intent, status: reason ? "failed" : "uncertain" });
      return reason ? failed(reason) : uncertain();
    }
    const registered = await registerReplyOutcome(b, sameSession, intent, complete(result), reactionTarget?.(result));
    return present(result, registered);
  }
  return { reject, reserve, submit };
}
