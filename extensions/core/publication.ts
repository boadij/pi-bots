import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { sameReplyRequest } from "./inbox.ts";
import type { GitHubState, ProviderReply } from "./model.ts";
import { telegramReference, type TelegramTarget } from "../telegram/model.ts";
import type { SessionRuntime, SessionCoordinator } from "./session.ts";

export const replyParameters = Type.Object({ thread: Type.String({ minLength: 1 }), body: Type.String({ minLength: 1 }) }, { additionalProperties: false });
const replyFailureReason = Type.Union([
  Type.Literal("not_authorized"), Type.Literal("authority_changed"), Type.Literal("invalid_request"),
  Type.Literal("destination_rejected"), Type.Literal("verification_failed"), Type.Literal("rate_limited"),
  Type.Literal("cancelled"), Type.Literal("storage_failed"), Type.Literal("write_rejected"),
  Type.Literal("previously_failed"), Type.Literal("call_id_conflict"),
]);
export type ReplyFailureReason = Static<typeof replyFailureReason>;
const replyFailureMessages: Record<ReplyFailureReason, string> = {
  not_authorized: "An active, verified session with GitHub writes enabled is required.",
  authority_changed: "GitHub write authorization changed before submission. Check the session and GitHub authentication.",
  invalid_request: "Expected a GitHub conversation URL, a valid tool-call ID, and a valid Markdown body without a self-mention.",
  destination_rejected: "The GitHub conversation is invalid or outside the configured reply scope.",
  verification_failed: "Could not verify the GitHub credential or conversation. Check authentication and repository access.",
  rate_limited: "GitHub rate limited verification before the reply was submitted.",
  cancelled: "The reply was cancelled before submission.",
  storage_failed: "Could not save the reply intent. No reply was submitted.",
  write_rejected: "GitHub rejected the reply without publishing it.",
  previously_failed: "This tool call previously failed without publishing; it was not resubmitted.",
  call_id_conflict: "This tool-call ID was already used for a different reply.",
};
export class WritePreparationError extends Error {
  readonly reason: "authority_changed" | "cancelled" | "destination_rejected";
  constructor(reason: WritePreparationError["reason"]) {
    super(replyFailureMessages[reason]);
    this.reason = reason;
  }
}

export const replyOutput = Type.Union([
  Type.Object({ status: Type.Literal("published"), url: Type.String(), contentId: Type.String(), registered: Type.Boolean() }),
  Type.Object({ status: Type.Literal("published"), thread: Type.String(), registered: Type.Boolean() }),
  Type.Object({ status: Type.Literal("failed"), reason: replyFailureReason }),
  Type.Object({ status: Type.Literal("uncertain") }),
]);

function replyResult(structuredContent: Static<typeof replyOutput>, text: string) {
  return { structuredContent, content: [{ type: "text" as const, text }], details: undefined,
    isError: structuredContent.status !== "published" || !structuredContent.registered };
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
    not_authorized: "An active, verified session with Telegram writes enabled is required.",
    authority_changed: "Telegram write authority changed before submission; check the session and account.",
    invalid_request: "Expected a verified Telegram reply reference, valid call ID and nonblank Markdown body.",
    destination_rejected: "The Telegram reply reference is invalid or outside the current authorized scope.",
    verification_failed: "Could not verify the Telegram binding or destination.",
    write_rejected: "Telegram definitively rejected the reply.",
  };
  const failed = (reason: ReplyFailureReason) => replyResult({ status: "failed", reason },
    (telegramBinding ? telegramProblems[reason] : undefined) ?? replyFailureMessages[reason]);
  const uncertain = () => replyResult({ status: "uncertain" },
    "The reply may have been published. Inspect the external conversation before issuing a new call; this call will not repost.");
  const published = ({ url, contentId }: { url: string; contentId: string }, registered: boolean) =>
    replyResult({ status: "published", url, contentId, registered }, registered ? "Published reply: " + url :
      "Published reply: " + url + ". Local registration failed; reactions may not be routed. Do not repost.");
  const candidate = coordinator.current;
  const binding = candidate?.file && coordinator.bound(candidate) && candidate.id === ctx.sessionManager.getSessionId() &&
    candidate.file === ctx.sessionManager.getSessionFile() ? candidate : undefined;
  const previous = () => {
    const replies = binding?.state?.replies;
    return replies && Object.hasOwn(replies, toolCallId) ? replies[toolCallId] : undefined;
  };
  const withoutFingerprint = (reason: ReplyFailureReason) => {
    const prior = previous();
    // Without a verified match, don't disclose a previous publication URL
    // or imply that a possibly published operation definitively failed.
    return prior && prior.status !== "failed" ? uncertain() : failed(reason);
  };
  // Wait for earlier intent commits before concluding that there was no prior publication.
  const reject = (reason: ReplyFailureReason) => coordinator.serialized(async () => withoutFingerprint(reason));
  const reserve = async (b: SessionRuntime, intent: ProviderReply, assertLive: () => void, failure: (error: unknown) => ReplyFailureReason,
    telegramBody?: string) => b.coordinator.serialized(async () => {
    try { assertLive(); }
    catch (error) { return withoutFingerprint(failure(error)); }
    const state = b.state!;
    const prior = previous();
    if (prior) {
      // GitHub recognizes historical calls across deliberate account switches
      // only after verifying the destination under current write authority.
      const request = prior.provider === "github" && intent.provider === "github" ? { ...intent, accountId: prior.accountId } : intent;
      if (!sameReplyRequest(prior, request)) return withoutFingerprint("call_id_conflict");
      if (prior.status === "published") return prior.provider === "github" ? published(prior, true) : telegramPublished(prior.result, true);
      if (prior.status === "failed") return failed("previously_failed");
      return uncertain();
    }
    if (telegramBody !== undefined) {
      try { await b.inbox.storeTelegramContent(telegramBody); }
      catch { if (b.coordinator.bound(b)) b.coordinator.failStorage(b); return failed("storage_failed"); }
      try { assertLive(); }
      catch (error) { return withoutFingerprint(failure(error)); }
    }
    if (!await b.coordinator.commit(b, { ...state, replies: { ...state.replies, [intent.id]: intent } })) return failed("storage_failed");
  });
  const telegramPublished = (result: TelegramTarget, registered: boolean) => {
    const thread = telegramReference(result);
    return replyResult({ status: "published", thread, registered }, "Published Telegram reply: " + thread +
      (registered ? "" : ". Local registration failed. Do not repost."));
  };
  async function submit<T>(b: SessionRuntime, intent: Exclude<ProviderReply, { status: "published" }>, sameSession: () => boolean,
    check: () => void | Promise<void>, send: () => Promise<T>, classify: (error: unknown, submitting: boolean) => ReplyFailureReason | undefined | Promise<ReplyFailureReason | undefined>,
    complete: (result: T) => ProviderReply, present: (result: T, registered: boolean) => ReturnType<typeof replyResult>,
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
  return { reject, reserve, submit, published, telegramPublished };
}
