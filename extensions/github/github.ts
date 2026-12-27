import { execFile } from "node:child_process";
import { debuglog } from "node:util";
import { githubHistoryEligible, githubAttachmentBytes, githubAttachmentReference, contextPreview, sameConversation, snapshotMaterial, addressesTarget, canonicalId, containsHandle, isReceiptLabel, matchesReplyPermalink, RECEIPT_PREFIX, receiptLabelName, validAccountLogin, validReactionContent } from "./model.ts";
import { isGitHubRecord, safeFileName } from "../core/model.ts";
import type { GitHubState } from "../core/model.ts";
import type { GitHubSnapshot, GitHubSnapshotEvidence, GitHubContextCoverage, GitHubIdentity, IncomingMessage, Repository, SourceKind, ReactionContent, ReactionTarget, ThreadFilter } from "./model.ts";

const childProcessDebug = debuglog("child_process");

// Remaining across sequential acquisitions in one poll, including failed transfers.
export type GitHubAttachmentBudget = { attempts: number; bytes: number };
type AttachmentDownload = { status: "available"; bytes: Buffer; fileName: string } |
  { status: "unavailable"; reason: "unavailable" | "too_large" | "transfer_failed" | "limit" };

const attachmentExtensions = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/gif", "gif"], ["image/webp", "webp"],
  ["video/mp4", "mp4"], ["video/webm", "webm"], ["video/quicktime", "mov"],
  ["application/pdf", "pdf"], ["application/zip", "zip"], ["application/octet-stream", "bin"],
]);

export async function downloadGitHubAttachment(url: string, budget: GitHubAttachmentBudget, requestBytes: number,
  signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<AttachmentDownload> {
  const reference = githubAttachmentReference(url);
  const unavailable = { status: "unavailable", reason: "unavailable" } as const;
  if (!reference || reference.url !== url) return unavailable;
  const limit = Math.min(requestBytes, budget.bytes, githubAttachmentBytes);
  if (signal.aborted || budget.attempts <= 0 || limit <= 0) return { status: "unavailable", reason: "limit" };
  budget.attempts--;
  try {
    // Opaque public links prove no repository authority. No gh credentials or unverified redirect hops.
    const options = { credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", signal } as const;
    let response = await fetcher(url, options);
    let hopType: "image/png" | "text/plain" | undefined;
    if (response.status === 302) {
      void response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (response.redirected || !location || location.length > 8192) return unavailable;
      // Match the observed object key before fetch can normalize the path. Keep the signed query opaque.
      if (reference.assetId) {
        const target = /^https:\/\/github-production-user-asset-6210df\.s3\.amazonaws\.com(?::443)?\/[1-9]\d*\/[1-9]\d*-([\da-fA-F-]+)\.png\?[^#\s]+$/.exec(location);
        if (target?.[1] !== reference.assetId) return unavailable;
        hopType = "image/png";
      } else {
        const target = /^https:\/\/objects\.githubusercontent\.com(?::443)?\/github-production-repository-file-5c1aeb\/[1-9]\d*\/([1-9]\d*)\?[^#\s]+$/.exec(location);
        if (!target || target[1] !== url.split("/").at(-2)) return unavailable;
        hopType = "text/plain";
      }
      signal.throwIfAborted();
      response = await fetcher(location, options);
    }
    if (!response.body) return unavailable;
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (hopType && type !== hopType) return unavailable;
      const extension = hopType === "text/plain" ? "txt" : attachmentExtensions.get(type ?? "");
      if (response.status !== 200 || response.redirected || !extension || response.headers.has("content-range")) return unavailable;
      const length = response.headers.get("content-length");
      if (length !== null && !/^\d+$/.test(length)) return unavailable;
      if (Number(length) > limit) return { status: "unavailable", reason: "too_large" };
      // Fetch decodes content codings, but Content-Length describes the encoded body.
      const coding = response.headers.get("content-encoding")?.toLowerCase();
      const expected = length === null || (coding && coding !== "identity") ? undefined : Number(length);
      const buffer = Buffer.alloc(expected ?? limit);
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (!done) budget.bytes = Math.max(0, budget.bytes - value.byteLength);
        signal.throwIfAborted();
        if (done) break;
        if (size + value.byteLength > limit) return { status: "unavailable", reason: "too_large" };
        if (size + value.byteLength > buffer.length) return { status: "unavailable", reason: "transfer_failed" };
        buffer.set(value, size);
        size += value.byteLength;
      }
      if (!size || (expected !== undefined && size !== expected)) return { status: "unavailable", reason: "transfer_failed" };
      if (/^\s*<(?:!doctype\s+html|html|head|body|form)\b/i.test(buffer.toString("utf8", 0, Math.min(size, 512)))) return unavailable;
      if (hopType === "image/png" && !buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return unavailable;
      const disposition = hopType ? null : response.headers.get("content-disposition");
      const name = disposition && disposition.length <= 1024 ? /;\s*filename="([^";]+)"/i.exec(disposition)?.[1] : undefined;
      const fileName = reference.fileName ?? safeFileName(name, `${reference.assetId}.${extension}`);
      return { status: "available", bytes: size === buffer.length ? buffer : Buffer.from(buffer.subarray(0, size)), fileName };
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  } catch {
    return { status: "unavailable", reason: signal.aborted ? "limit" : "transfer_failed" };
  }
}

export type ScanGroup = "issues" | "issue_comments" | "review_comments" | "reviews" | "discussions";
type Candidate = GitHubSnapshot & { body: string };
export type ContextBudget = { calls: number; byConversation: Map<string, number>; retryAt?: number };
type ContextHints = Map<string, { candidates?: Candidate[]; delta?: { since: string; start: string; ids: string[] } }>;
export interface ScanOptions {
  wantsContext?: (action: IncomingMessage) => boolean;
  since?: string;
  /** Inclusive historical label floor, independent of the updated-root cursor. */
  labelSince?: string;
  sources: SourceKind[];
  /** Reuse the same signal for retries; abort it when the reception scope changes. */
  signal?: AbortSignal;
  handle: string;
}
export interface ScanResult {
  contextHints?: ContextHints;
  messages: IncomingMessage[];
  targets?: ReactionTarget[];
  rejectedEdits: number;
  unverifiedPublications?: number;
  /** Original discovery start of a completed, resumed issues sweep. */
  checkpointAt?: string;
}

export interface GithubAccountStatus {
  login: string;
  state: string;
  active: boolean;
}

export class GithubError extends Error {
  readonly status?: number;
  readonly retryAt?: number;
  constructor(message: string, status?: number, retryAt?: number) {
    super(message);
    this.name = "GithubError";
    this.status = status;
    this.retryAt = retryAt;
  }
}

export class GithubDestinationRejected extends GithubError {}
/** An exact feedback prerequisite was absent in a verified, complete result. */
export class GithubFeedbackRejected extends GithubError {}

class RepositoryMismatch extends GithubError {}
class ResponseTooLarge extends GithubError {}
class UnresolvedNodeError extends GithubError {}
type ReactionQuery = "batch" | "singleton";

const GROUPS: Record<ScanGroup, SourceKind[]> = {
  issues: ["issue", "pull_request"],
  issue_comments: ["issue_comment", "pull_request_comment"],
  review_comments: ["review_comment"],
  reviews: ["review", "review_comment"],
  discussions: ["discussion", "discussion_comment"],
};
const REST_TYPES = {
  issues: ["Issue", "PullRequest"],
  issue_comments: ["IssueComment"],
  review_comments: ["PullRequestReviewComment"],
} as const;
const repositoryFields = "id nameWithOwner hasDiscussionsEnabled";
const markdownFields = "id body url createdAt publishedAt lastEditedAt editor { __typename ... on User { id } } author { __typename ... on User { id login } }";
// Only the newest history entry can endorse the current body.
const edits = "userContentEdits(first:1) { nodes { id editedAt deletedAt editor { __typename ... on User { id login } } } }";
const renames = "timelineItems(last:1,itemTypes:[RENAMED_TITLE_EVENT]) { nodes { ... on RenamedTitleEvent { id createdAt currentTitle actor { __typename ... on User { id login } } } } }";
const contextMarkdown = markdownFields.slice(0, -1) + " ... on Bot { id login } }";
const relation = (source: SourceKind) => source === "discussion" ? " title" : source === "review_comment" ? " replyTo { id } path diffHunk pullRequestReview { id }" : "";
const inlineFields = "state pullRequestReview { submittedAt state }";
type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : undefined;
function required(value: unknown): Obj {
  const result = obj(value);
  if (!result) throw new GithubError("Incomplete GitHub response");
  return result;
}
function str(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function differentIdentity(value: unknown, expected: string): boolean { return str(value) && value !== expected; }
function timestamp(value: unknown): value is string { return str(value) && Number.isFinite(Date.parse(value)); }
function serverTimestamp(value: unknown): value is string {
  if (!timestamp(value)) return false;
  const canonical = new Date(value).toISOString();
  return value === canonical || value === canonical.replace(".000Z", "Z");
}
function identity(value: unknown): GitHubIdentity | undefined {
  const { id, login } = obj(value) ?? {};
  if (str(id) && str(login)) return { id, login };
}
function user(value: unknown): GitHubIdentity | undefined {
  return obj(value)?.__typename === "User" ? identity(value) : undefined;
}
function numberValid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function nameParts(name: string, ErrorType = GithubError): [string, string] {
  if (!/^[\w-]+\/[\w.-]+$/.test(name) || /\/\.{1,2}$/.test(name)) throw new ErrorType("Expected a GitHub owner/repository name");
  return name.split("/") as [string, string];
}
function repoInfo(value: unknown): Repository & { discussionsEnabled: boolean } {
  const { id, nameWithOwner, hasDiscussionsEnabled } = required(value);
  if (!str(id) || !str(nameWithOwner) || typeof hasDiscussionsEnabled !== "boolean") throw new GithubError("Incomplete GitHub repository identity");
  nameParts(nameWithOwner);
  return { id, nameWithOwner, discussionsEnabled: hasDiscussionsEnabled };
}
const labelEventFields = "... on LabeledEvent { id labelAt:createdAt actor { __typename ... on User { id login databaseId } } " +
  "labelable { __typename ... on Issue { id repository { id } } ... on PullRequest { id repository { id } } } }";
const nodesQuery = (fragments: string) => "query($ids:[ID!]!) { nodes(ids:$ids) { __typename " + fragments + " } }";
const maxIssueCandidates = 20_000;
const maxIssueBytes = 64 * 1024 * 1024;
const issueBufferExceeded = () => new GithubError("GitHub issue sweep candidate buffer exceeded limit");
interface LabelEvent { id: string; eventId: string; at: string; nodeId: string; actorId?: number }
const maxRestCursors = 20_000;
const maxRestCursorLength = 2_048;
function nextRestPage(headers: Map<string, string>, page: number, cursors: Set<string>): { after?: string } | undefined {
  const link = headers.get("link") ?? "";
  if (!/;\s*rel="next"/i.test(link)) return;
  const next = /<([^>]+)>;\s*rel="next"/i.exec(link)?.[1];
  const params = next ? new URL(next, "https://api.github.com").searchParams : undefined;
  if (params?.get("page") !== String(page + 1)) {
    throw new GithubError("GitHub REST pagination did not advance");
  }
  const after = params.get("after") ?? undefined;
  if ((cursors.size && !after) || (after !== undefined && (!after || cursors.has(after)))) {
    throw new GithubError("GitHub REST cursor did not advance");
  }
  if (after) {
    if (after.length > maxRestCursorLength || cursors.size >= maxRestCursors) throw new GithubError("GitHub REST cursor buffer exceeded limit");
    cursors.add(after);
  }
  return { after };
}

function retryTime(headers: Map<string, string>, rateLimited: boolean): number | undefined {
  const after = headers.get("retry-after");
  if (after) {
    const at = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after);
    if (Number.isFinite(at)) return at;
  }
  const reset = headers.get("x-ratelimit-reset");
  if (headers.get("x-ratelimit-remaining") === "0" && reset && /^\d+$/.test(reset)) return Number(reset) * 1000;
  if (rateLimited) return Date.now() + 60_000;
}

interface Connection {
  field: string;
  parent: string;
  width: number;
  fields: string;
  next?: Connection;
  source?: SourceKind;
}
const pageInfo = "pageInfo { hasNextPage endCursor }";
function selection(spec: Connection, narrow: boolean, continuation = false): string {
  const nodeFields = spec.fields + (spec.next ? " " + selection(spec.next, narrow) : "");
  return spec.field + "(first:" + (narrow ? 1 : spec.width) + (continuation ? ", after:$after" : "") + ") { " + pageInfo + " nodes { " + nodeFields + " } }";
}
function reviewConnections(sources: SourceKind[], context: boolean): Connection {
  const markdown = context ? contextMarkdown : markdownFields;
  return { field: "pullRequests", parent: "Repository", width: 8, fields: "id number", next: {
    field: "reviews", parent: "PullRequest", width: 2, fields: sources.includes("review") ? markdown + " submittedAt state" : "id submittedAt state", source: "review",
    next: sources.includes("review_comment") ? {
      field: "comments", parent: "PullRequestReview", width: 2, fields: markdown + " " + inlineFields + (context ? relation("review_comment") : ""), source: "review_comment",
    } : undefined,
  } };
}
function discussionConnections(sources: SourceKind[], context: boolean): Connection {
  const markdown = context ? contextMarkdown : markdownFields;
  return { field: "discussions", parent: "Repository", width: 8, fields: sources.includes("discussion") ? markdown + (context ? " title number" : " number") : "id number", source: "discussion",
    next: sources.includes("discussion_comment") ? { field: "comments", parent: "Discussion", width: 2, fields: markdown + (context ? " replyTo { id }" : ""), source: "discussion_comment",
      next: { field: "replies", parent: "DiscussionComment", width: 2, fields: markdown + (context ? " replyTo { id }" : ""), source: "discussion_comment" },
    } : undefined,
  };
}

type PageRequest = (narrow: boolean) => { query: string; vars: Record<string, string | string[]>; refresh?: true } | { args: string[] };
type SweepClock = { epoch: number };
type Sweep = Generator<PageRequest, ScanResult, Obj>;
interface PausedSweep {
  iterator: Sweep;
  clock: SweepClock;
  request: PageRequest;
  narrow: boolean;
  scope: string;
  signal: AbortSignal;
  credential?: string;
  clear: () => void;
}

function contentPublication(node: Obj, source: SourceKind, unverified: () => void = () => {}): string | undefined {
  let published = node.publishedAt === null ? node.createdAt : node.publishedAt;
  if (source === "review") {
    if (node.state === "PENDING" || node.submittedAt === null) return;
    if (!str(node.state)) throw new GithubError("Incomplete GitHub review submission metadata");
    published = node.submittedAt;
  } else if (source === "review_comment") {
    const review = obj(node.pullRequestReview);
    if (node.state === "PENDING") return;
    const submitted = review?.submittedAt;
    const explicit = node.publishedAt;
    // Never use creation time for inline comments.
    if (node.state !== "SUBMITTED" || review?.state === "PENDING" || (!timestamp(explicit) && !timestamp(submitted))) {
      unverified();
      return;
    }
    published = timestamp(explicit) && (!timestamp(submitted) || Date.parse(explicit) >= Date.parse(submitted)) ? explicit : submitted;
  }
  if (!timestamp(published) || !timestamp(node.createdAt) || Date.parse(published) < Date.parse(node.createdAt)) throw new GithubError("Incomplete GitHub publication metadata");
  return published;
}

function contentProof(node: Obj, source: SourceKind, number: unknown,
  reject: (id: string) => undefined = () => undefined, unverified: (id: string) => void = () => {},
  ambiguousRevisions: (id: string) => void = () => {}, rootId?: unknown) {
  const contentId = node.id;
  if (!str(contentId)) throw new GithubError("Incomplete GitHub content response");
  const root = source === "issue" || source === "pull_request";
  if (root && typeof node.title !== "string") throw new GithubError("Incomplete GitHub title response");
  const title = root && typeof node.title === "string" ? node.title : undefined;
  const published = contentPublication(node, source, () => unverified(contentId));
  if (!published) return;
  if (!str(node.url) || !numberValid(number) || !timestamp(node.createdAt)) throw new GithubError("Incomplete GitHub publication metadata");
  const publicationTime = Date.parse(published);
  let editProof: GitHubSnapshotEvidence["edit"];
  let renameProof: GitHubSnapshotEvidence["rename"];
  let revision: Pick<IncomingMessage, "sender" | "triggeredAt" | "trigger" | "id"> | undefined;
  if (node.lastEditedAt !== null || node.editor !== null) {
    const history = obj(node.userContentEdits)?.nodes;
    const edit = Array.isArray(history) && history.length === 1 ? obj(history[0]) : undefined;
    const sender = user(edit?.editor);
    const editor = obj(node.editor);
    if (!edit || !str(edit.id) || !timestamp(edit.editedAt) || edit.deletedAt !== null || !timestamp(node.lastEditedAt) ||
        !sender || editor?.__typename !== "User" || editor.id !== sender.id ||
        Date.parse(edit.editedAt) !== Date.parse(node.lastEditedAt) || Date.parse(edit.editedAt) < Date.parse(node.createdAt)) {
      return reject(contentId);
    }
    const editTime = Date.parse(edit.editedAt);
    // Equal-second submission and edits of previously unpublished text are ambiguous.
    if (editTime === publicationTime && (source === "review" || source === "review_comment" || publicationTime > Date.parse(node.createdAt))) {
      return reject(contentId);
    }
    if (editTime >= publicationTime) {
      editProof = { id: edit.id, at: edit.editedAt, editor: sender };
      revision = { id: "edit:" + edit.id, sender, triggeredAt: edit.editedAt, trigger: { kind: "edited", editId: edit.id } };
    }
  }
  let revisionTime = revision && Date.parse(revision.triggeredAt);
  let ambiguous = false;
  if (root) {
    const history = obj(node[source === "issue" ? "issueRenames" : "pullRenames"])?.nodes;
    if (!Array.isArray(history) || history.length > 1) return reject(contentId);
    if (history.length) {
      const rename = obj(history[0]);
      if (!rename || !str(rename.id) || !timestamp(rename.createdAt) || rename.currentTitle !== title ||
          Date.parse(rename.createdAt) < publicationTime) return reject(contentId);
      if (title) renameProof = { id: rename.id, at: rename.createdAt, title };
      const renameTime = Date.parse(rename.createdAt);
      // GitHub exposes no linkage distinguishing combined saves from independent
      // writes at the same second. Matching actors do not supply that linkage.
      if (renameTime === revisionTime) ambiguous = true;
      if (revisionTime === undefined || renameTime > revisionTime) {
        revisionTime = renameTime;
        const sender = user(rename.actor);
        if (!sender) ambiguous = true;
        else revision = { id: "rename:" + rename.id, sender, triggeredAt: rename.createdAt, trigger: { kind: "renamed", eventId: rename.id } };
      }
      if (ambiguous) ambiguousRevisions(contentId);
    }
  }
  const author = user(node.author);
  const original = author ?? (obj(node.author)?.__typename === "Bot" ? identity(node.author) : undefined);
  const parentId = obj(node.replyTo)?.id;
  const path = node.path;
  const reviewId = obj(node.pullRequestReview)?.id;
  const evidence: GitHubSnapshotEvidence | undefined = original && canonicalId(rootId) ? {
    rootId, author: { ...original, kind: author ? "user" : "bot" }, publishedAt: published,
    ...(source === "discussion" && typeof node.title === "string" && { title: node.title }),
    ...(source === "review_comment" && canonicalId(reviewId) && { reviewId }),
    ...(editProof && { edit: editProof }), ...(renameProof && { rename: renameProof }),
    ...(canonicalId(parentId) && parentId !== rootId && parentId !== contentId && { parentId }),
    ...(source === "review_comment" && str(path) && Buffer.byteLength(path) <= 4096 && { path,
      ...(typeof node.diffHunk === "string" && { diffHunk: contextPreview(node.diffHunk) }) }),
  } : undefined;
  return { evidence, contentId, number, url: node.url, title, revision, author, ambiguous, published, publicationTime, revisionTime };
}

function normalizeContent(node: Obj, source: SourceKind, threadNumber: unknown, repo: Repository,
  reject?: (id: string) => undefined, unverified?: (id: string) => void, ambiguousRevisions?: (id: string) => void, rootId?: unknown) {
  if (typeof node.body !== "string") throw new GithubError("Incomplete GitHub content response");
  const remote = threadRoot(node, source);
  const nativeRoot = obj(remote?.repository)?.id === repo.id ? remote?.id : null;
  const proof = contentProof(node, source, threadNumber, reject, unverified, ambiguousRevisions, rootId ?? nativeRoot);
  if (!proof) return;
  const { evidence, contentId, number, url, title, revision, author, ambiguous, published, publicationTime, revisionTime } = proof;
  const snapshot = { ...(evidence && { snapshot: evidence }), contentId, repository: repo, source, thread: { repositoryId: repo.id, kind: threadKind(source), number },
    url, body: node.body, ...(title !== undefined ? { title } : {}) };
  const action: IncomingMessage | undefined = revision ? { ...snapshot, ...revision } : author ? {
    ...snapshot, id: contentId, sender: author, triggeredAt: published, trigger: { kind: "published" },
  } : undefined;
  return { snapshot, action: !ambiguous ? action : undefined, publicationTime, revisionTime, author };
}

// Nested connections already establish repository, root and type through their parent.
// Direct node lookups additionally require targetRoot before using this normalization.
function contextCandidate(node: Obj, source: SourceKind, number: unknown, repo: Repository, rootId: string): Candidate | undefined {
  if (typeof node.body !== "string" || Buffer.byteLength(node.body) > 128 * 1024) return;
  if (source === "review_comment" && (!timestamp(obj(node.pullRequestReview)?.submittedAt) || !str(obj(node.pullRequestReview)?.state))) return;
  try {
    const value = normalizeContent(node, source, number, repo, undefined, undefined, undefined, rootId)?.snapshot;
    if (!value?.snapshot) return;
    if (source === "discussion" && typeof node.title !== "string") return;
    return { ...value, snapshot: value.snapshot, ...(source === "discussion" && { title: value.snapshot.title }) };
  } catch { return; }
}

export type VerifiedSnapshot = ReactionTarget & Pick<IncomingMessage, "body" | "url" | "title" | "snapshot"> & {
  sender?: GitHubIdentity;
  publishedAt: string;
  revisionAt?: string;
};
export type ReactionPageRequest = { target: ReactionTarget; floor: string; after?: string; before?: string };
export type ReactionFailure = {
  status: "unresolved" | "unavailable" | "incomplete";
  reason?: "null node" | "GitHub NOT_FOUND" | "GitHub 403 / FORBIDDEN" | "GitHub 404 / NOT_FOUND" |
    "incomplete response" | "reaction request failed" | "invalid continuation";
};
export type ReactionPageResult = { target: ReactionTarget } & (
  | (ReactionFailure & { snapshot?: never; reactions?: never; rawIds?: never; next?: never })
  | { status: "page"; snapshot: VerifiedSnapshot; next?: { after: string; before: string };
      /** All verified rows in wire order, including ones filtered out of reactions. */
      rawIds?: string[];
      reactions: { id: string; content: ReactionContent; createdAt: string; sender: GitHubIdentity }[] }
);

const sourceFields = {
  issue: ["Issue", "number repository { id } title issueRenames:" + renames],
  pull_request: ["PullRequest", "number repository { id } title pullRenames:" + renames],
  issue_comment: ["IssueComment", "repository { id } issue { id number repository { id } } pullRequest { id number repository { id } }"],
  pull_request_comment: ["IssueComment", "repository { id } issue { id number repository { id } } pullRequest { id number repository { id } }"],
  review: ["PullRequestReview", "pullRequest { id number repository { id } } repository { id } submittedAt state"],
  review_comment: ["PullRequestReviewComment", "pullRequest { id number repository { id } } repository { id } " + inlineFields],
  discussion: ["Discussion", "number repository { id }"],
  discussion_comment: ["DiscussionComment", "discussion { id number repository { id } } replyTo { id }"],
} as const satisfies Record<SourceKind, readonly [string, string]>;

const restSources = { Issue: "issue", PullRequest: "pull_request", IssueComment: "issue_comment", PullRequestReviewComment: "review_comment" } as const;
const nestedSources = ["discussion", "discussion_comment", "review", "review_comment"] as const;

function threadRoot(node: Obj, source: SourceKind): Obj | undefined {
  switch (source) {
    case "issue": case "pull_request": case "discussion": return node;
    case "issue_comment": return node.pullRequest === null ? obj(node.issue) : undefined;
    case "pull_request_comment": case "review": case "review_comment": return obj(node.pullRequest);
    case "discussion_comment": return obj(node.discussion);
  }
}
function threadKind(source: SourceKind): ThreadFilter["kind"] {
  return source === "issue" || source === "issue_comment" ? "issue" : source.startsWith("discussion") ? "discussion" : "pull_request";
}
function targetRoot(node: Obj, target: ReactionTarget): Obj | undefined {
  const { contentId, source, repository, thread } = target;
  const root = threadRoot(node, source);
  const remoteRepo = obj(source === "discussion_comment" ? root?.repository : node.repository);
  if (node.id === contentId && node.__typename === sourceFields[source][0] && remoteRepo?.id === repository.id &&
      thread.repositoryId === repository.id && thread.kind === threadKind(source) && root?.number === thread.number && str(root?.id) && obj(root.repository)?.id === repository.id) return root;
}
function matchesReactionBackref(reactable: unknown, source: SourceKind, targetId: string, rootId: unknown): boolean {
  const ref = obj(reactable);
  if (source === "review" || source === "review_comment") {
    return str(rootId) && ref?.__typename === "PullRequest" && ref.id === rootId;
  }
  return ref?.id === targetId;
}
function parseReactionPage(raw: unknown, request: ReactionPageRequest, width: number): ReactionPageResult {
  const { target, floor, after, before } = request;
  const incomplete = { target, status: "incomplete" } as const;
  if (raw === null) return { target, status: "unresolved", reason: "null node" };
  const node = obj(raw);
  const root = node && targetRoot(node, target);
  if (!node || !root) return incomplete;
  const verified = normalizeContent(node, target.source, target.thread.number, target.repository);
  if (!verified) return incomplete;
  const { snapshot, author, publicationTime, revisionTime } = verified;
  const connection = obj(node.reactions);
  const info = obj(connection?.pageInfo);
  const nodes = connection?.nodes;
  if (!info || typeof info.hasNextPage !== "boolean" || !Array.isArray(nodes) || nodes.length > width ||
      (info.endCursor !== null && (!str(info.endCursor) || info.endCursor.length > maxRestCursorLength)) ||
      (info.hasNextPage && (!str(info.endCursor) || info.endCursor === after || !nodes.length))) return incomplete;
  const reactions = [];
  const seen = new Set<string>();
  const floorTime = Date.parse(floor);
  // Live GitHub returned disjoint exact reaction connections on the tested PR,
  // reviews and inline comments, but review/inline reactions point back to the PR.
  // Validate the connection's owning node and the typed PR back-reference; a row
  // grafted from a different connection on the same PR cannot be detected from
  // those fields alone.
  const submitted = target.source === "review" || target.source === "review_comment";
  let last = before;
  for (const value of nodes) {
    const row = obj(value);
    if (!row || !canonicalId(row.id) || seen.has(row.id) || !serverTimestamp(row.createdAt) ||
        (!validReactionContent(row.content) && row.content !== "EYES") ||
        !matchesReactionBackref(row.reactable, target.source, target.contentId, root.id) ||
        (last !== undefined && Date.parse(row.createdAt) > Date.parse(last))) return incomplete;
    const sender = user(row.user);
    if (row.user !== null && (!obj(row.user) || !str(obj(row.user)?.__typename) ||
        (obj(row.user)?.__typename === "User" && !sender))) return incomplete;
    seen.add(row.id);
    last = row.createdAt;
    const at = Date.parse(last);
    if (at >= floorTime && at >= publicationTime && (!submitted || at > publicationTime) && (revisionTime === undefined || at > revisionTime) &&
        sender && validReactionContent(row.content)) reactions.push({ id: row.id, content: row.content, createdAt: last, sender });
  }
  const next = info.hasNextPage && str(info.endCursor) && last && Date.parse(last) >= floorTime ? { after: info.endCursor, before: last } : undefined;
  return { target, status: "page", snapshot: { ...snapshot, sender: author, publishedAt: new Date(publicationTime).toISOString(),
    ...(revisionTime !== undefined ? { revisionAt: new Date(revisionTime).toISOString() } : {}) }, reactions, rawIds: [...seen], ...(next ? { next } : {}) };
}

export class GithubWriteRejected extends GithubError {}
export type ReplyDestination = Readonly<{
  repository: Readonly<Repository>;
  thread: Readonly<ThreadFilter>;
  destinationId: string;
  rootId: string;
  source: SourceKind;
}>;
export type KnownTarget = ReactionTarget & { url: string };
export type PublishedReply = { contentId: string; url: string; source: SourceKind; publishedAt: string };

/** Locators are hints only; resolveReply still verifies destination and scope. */
export function knownReplyTargets(state: GitHubState, thread: string) {
  return [
    ...Object.values(state.messages).filter(isGitHubRecord).filter(record => githubHistoryEligible(state, record.githubProvenance, record.receivedAt)).map(record => record.source).filter(source => source.url === thread),
    ...Object.values(state.replies).flatMap(reply => {
      if (reply.provider !== "github" || reply.status !== "published" || reply.url !== thread || !githubHistoryEligible(state, reply.githubProvenance, reply.startedAt)) return [];
      const target = state.reactionTargets[reply.contentId];
      return target ? [{ ...target, url: reply.url }] : [];
    }),
  ];
}

export function validateReplyBody(body: string, handle: string): void {
  if (typeof body !== "string" || !body.trim() || /[\p{Cs}]/u.test(body) || Buffer.byteLength(body) > 262_144) {
    throw new GithubWriteRejected("Reply body must be nonblank, valid Unicode, and at most 262144 UTF-8 bytes");
  }
  if (!str(handle) || containsHandle(body, handle)) throw new GithubWriteRejected("Reply body cannot mention the sending listener");
}

function parseThreadUrl(value: unknown, ErrorType = GithubError) {
  if (!str(value)) throw new ErrorType("Invalid GitHub conversation URL");
  // Check raw syntax before URL normalization (ports, dot segments, escapes, and whitespace are not locators).
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/(issues|pull|discussions)\/([1-9][0-9]*)(?:#([\w-]+))?$/.exec(value);
  if (!match || match[0] !== value) throw new ErrorType("Invalid GitHub conversation URL");
  const url = new URL(value);
  const [, name, path, numberText, anchor] = match;
  nameParts(name, ErrorType);
  const number = Number(numberText);
  if (url.hostname !== "github.com" || !numberValid(number) || number > 2_147_483_647) throw new ErrorType("Invalid GitHub conversation URL");
  const kind: ThreadFilter["kind"] = path === "issues" ? "issue" : path === "pull" ? "pull_request" : "discussion";
  let child: { source: SourceKind; id: string; path?: string } | undefined;
  if (anchor) {
    const parsed = /^(issuecomment-|pullrequestreview-|discussion_r|discussioncomment-)([1-9][0-9]*)$/.exec(anchor);
    if (!parsed) throw new ErrorType("Unsupported GitHub conversation anchor");
    const [, prefix, id] = parsed;
    if (prefix === "issuecomment-" && kind !== "discussion") child = { source: kind === "issue" ? "issue_comment" : "pull_request_comment", id, path: "issues/comments/" + id };
    if (prefix === "pullrequestreview-" && kind === "pull_request") child = { source: "review", id, path: "pulls/" + number + "/reviews/" + id };
    if (prefix === "discussion_r" && kind === "pull_request") child = { source: "review_comment", id, path: "pulls/comments/" + id };
    if (prefix === "discussioncomment-" && kind === "discussion") child = { source: "discussion_comment", id };
    if (!child) throw new ErrorType("Unsupported GitHub conversation anchor");
  }
  return { name, kind, number, anchor, child };
}
export function parseConversationRoot(url: string) {
  const { name, kind, number, child } = parseThreadUrl(url);
  if (child) throw new GithubError("Use a GitHub conversation URL without a comment or review anchor.");
  return { name, kind, number };
}
function samePermalink(actual: unknown, expected: ReturnType<typeof parseThreadUrl>) {
  const url = parseThreadUrl(actual);
  return url.name.toLowerCase() === expected.name.toLowerCase() && url.kind === expected.kind && url.number === expected.number && url.anchor === expected.anchor;
}
function destination(repo: Repository, thread: ThreadFilter, rootId: string, destinationId: string, source: SourceKind): ReplyDestination {
  return Object.freeze({ repository: Object.freeze({ id: repo.id, nameWithOwner: repo.nameWithOwner }),
    thread: Object.freeze({ ...thread }), rootId, destinationId, source });
}

const eyesMutation = "mutation($id:ID!) { operation:addReaction(input:{subjectId:$id,content:EYES}) { subject { id } " +
  "reaction { id content user { __typename id login } reactable { __typename id } } } }";
const labelMutation = "mutation($id:ID!,$label:ID!) { operation:addLabelsToLabelable(input:{labelableId:$id,labelIds:[$label]}) { " +
  "labelable { __typename ... on Issue { id number repository { id } labels(first:100) { nodes { id name } } } " +
  "... on PullRequest { id number repository { id } labels(first:100) { nodes { id name } } } } } }";
const commentEvidence = "id __typename body url createdAt publishedAt author { __typename ... on User { id login } } ";
const commentMutation = "mutation($id:ID!,$body:String!) { operation:addComment(input:{subjectId:$id,body:$body}) { " +
  "subject { id } commentEdge { node { " + commentEvidence + sourceFields.issue_comment[1] + " } } } }";
const discussionCommentEvidence = " { comment { " + commentEvidence + sourceFields.discussion_comment[1] + " } } }";
const discussionCommentMutation = "mutation($id:ID!,$body:String!) { operation:addDiscussionComment(input:{discussionId:$id,body:$body})" + discussionCommentEvidence;
const discussionReplyMutation = "mutation($id:ID!,$body:String!,$replyTo:ID!) { operation:addDiscussionComment(input:{discussionId:$id,body:$body,replyToId:$replyTo})" + discussionCommentEvidence;

export class Github {
  readonly #cwd: string;
  readonly #command: readonly [string, ...string[]];
  #paused = new Map<string, PausedSweep>();
  #tightQuota = false;
  #token?: string;
  #login?: string;
  readonly #destinations = new WeakMap<ReplyDestination, "reply" | "feedback">();
  readonly #labels = new WeakMap<ReplyDestination, { id: string; name: string }>();
  // Internal seam for real subprocess fixtures.
  constructor(cwd: string, command: readonly [string, ...string[]] = ["gh"]) {
    this.#cwd = cwd;
    this.#command = command;
  }

  async #run(args: string[], signal?: AbortSignal, credentials: "pinned" | "ambient" | "stored" = "pinned", input?: string): Promise<{ stdout: string; stderr: string; failed: boolean }> {
    signal?.throwIfAborted();
    // Node logs spawn options in the parent, including inherited or pinned credentials.
    if (childProcessDebug.enabled) throw new GithubError("GitHub CLI disabled while Node child-process debug logging is enabled");
    const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "", GH_PAGER: "cat", NO_COLOR: "1", GH_REPO: "" };
    if (credentials === "stored") {
      delete env.GH_TOKEN;
      delete env.GITHUB_TOKEN;
    } else if (credentials === "pinned" && this.#token) {
      env.GH_TOKEN = this.#token;
      env.GITHUB_TOKEN = "";
    }
    return new Promise((resolve, reject) => {
      const child = execFile(this.#command[0], [...this.#command.slice(1), ...args], {
        cwd: this.#cwd, signal, timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024,
        env,
      }, (error, stdout, stderr) => {
        if (signal?.aborted) reject(input === undefined ? signal.reason : new GithubError("GitHub write interrupted"));
        else if (error?.code === "ENOENT") reject(new GithubError("GitHub CLI or working directory not found"));
        else if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new ResponseTooLarge("GitHub CLI response exceeded output limit"));
        else if (error && typeof error.code !== "number") reject(new GithubError("GitHub CLI request interrupted or output exceeded limit"));
        else resolve({ stdout, stderr, failed: !!error });
      });
      child.stdin?.on("error", () => { /* An early CLI exit is classified by the callback. */ });
      child.stdin?.end(input);
    });
  }

  async listAccounts(signal?: AbortSignal): Promise<GithubAccountStatus[]> {
    const { stdout, failed } = await this.#run(["auth", "status", "--hostname", "github.com", "--json", "hosts", "--jq",
      '(.hosts["github.com"] // []) | map({login, state, active})'], signal, "stored");
    if (failed) throw new GithubError("Could not list stored GitHub accounts; use a GitHub CLI version that supports gh auth status --json hosts");
    const invalid = () => new GithubError("GitHub CLI returned invalid account status; check the GitHub CLI version and run gh auth status");
    let entries: unknown;
    try { entries = JSON.parse(stdout); } catch { throw invalid(); }
    if (!Array.isArray(entries)) throw invalid();
    return entries.map((entry: unknown) => {
      const { login, state, active } = obj(entry) ?? {};
      if (!validAccountLogin(login) || !str(state) || !/^[a-z_]+$/.test(state) || typeof active !== "boolean") throw invalid();
      return { login, state, active };
    });
  }

  async #resolveToken(signal?: AbortSignal, login?: string): Promise<string> {
    const args = ["auth", "token", "--hostname", "github.com"];
    if (login !== undefined) {
      if (!validAccountLogin(login)) throw new GithubError("Invalid stored GitHub account login", 401);
      args.push("--user", login);
    }
    // Resolve independently of the pin, and ignore ambient credentials for a named account.
    const { stdout, stderr, failed } = await this.#run(args, signal, login === undefined ? "ambient" : "stored");
    const token = stdout.trim();
    if (failed || !/^[!-~]+$/.test(token)) {
      const missing = failed && /no (?:oauth )?token|not logged|gh auth login/i.test(stderr);
      throw new GithubError(login === undefined ? "GitHub CLI active credential could not be obtained" :
        "GitHub CLI stored account credential could not be obtained", missing || (login !== undefined && !failed) ? 401 : undefined);
    }
    return token;
  }

  #withToken(token: string, login?: string): Github {
    const operation = new Github(this.#cwd, this.#command);
    operation.#token = token;
    operation.#login = login;
    operation.#paused = this.#paused;
    return operation;
  }

  async pin(signal?: AbortSignal, login?: string): Promise<Github> {
    return this.#withToken(await this.#resolveToken(signal, login), login);
  }

  async recheck(expected: GitHubIdentity, signal?: AbortSignal, onDifference?: () => void): Promise<"same" | "rotated" | "changed"> {
    const active = await this.#resolveToken(signal, this.#login);
    if (active === this.#token) return "same";
    onDifference?.();
    for (const sweep of this.#paused.values()) if (sweep.signal === signal) sweep.clear();
    // Account lookup is needed only if the selected credential actually changed.
    const identity = await this.#withToken(active, this.#login).account(signal);
    return identity.id === expected.id ? "rotated" : "changed";
  }

  async #api(args: string[], signal?: AbortSignal, input?: string, reaction?: ReactionQuery): Promise<{ value: unknown; headers: Map<string, string> }> {
    const { stdout, stderr, failed } = await this.#run(["api", "--hostname", "github.com", "--include", ...args], signal, "pinned", input);
    const boundary = /\r?\n\r?\n/.exec(stdout);
    const lines = boundary ? stdout.slice(0, boundary.index).split(/\r?\n/) : [];
    const status = Number(/^HTTP\/\S+ (\d{3})\b/.exec(lines.shift() ?? "")?.[1]) || undefined;
    const headers = new Map<string, string>();
    for (const line of lines) {
      const split = line.indexOf(":");
      if (split > 0) headers.set(line.slice(0, split).toLowerCase(), line.slice(split + 1).trim());
    }
    if (Number(headers.get("x-ratelimit-remaining")) <= 10) this.#tightQuota = true;
    let value: unknown;
    try { if (boundary) value = JSON.parse(stdout.slice(boundary.index + boundary[0].length)); } catch { /* reject below */ }
    const result = obj(value);
    const errors = Array.isArray(result?.errors) ? result.errors.map(obj) : [];
    const limited = status === 429 || (status === 403 && (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0")) ||
      errors.some(error => error?.type === "RATE_LIMITED") || /(?:secondary|API) rate limit/i.test(stderr);
    if (limited) throw new GithubError("GitHub rate limit reached", status && status >= 400 ? status : 429, retryTime(headers, true));
    if (input !== undefined && result?.data == null && (status === 401 || status === 403 || status === 404 || status === 422) && str(result?.message)) {
      throw new GithubWriteRejected("GitHub rejected the write", status);
    }
    if (status && status >= 400) throw new GithubError("GitHub API request failed (HTTP " + status + ")", status);
    if (result && Object.hasOwn(result, "errors") && !Array.isArray(result.errors)) {
      throw new GithubError(reaction ? "Invalid GitHub reaction error envelope" : "Invalid GitHub API error envelope");
    }
    if (errors.length) {
      const category = errors.every(error => error?.type === "FORBIDDEN") ? 403 : errors.every(error => error?.type === "NOT_FOUND") ? 404 : undefined;
      if (input !== undefined && category && (result?.data === null ||
          (obj(result?.data)?.operation === null && Object.keys(required(result?.data)).length === 1)) &&
          errors.every(error => Array.isArray(error?.path) && error.path[0] === "operation" && error.path.length === 1)) {
        throw new GithubWriteRejected("GitHub rejected the write", category);
      }
      // gh can exit nonzero for GraphQL errors even when the HTTP response is 200.
      if (reaction === "singleton" && status === 200 && category === 404) {
        const data = obj(result?.data);
        const nodes = data?.nodes;
        if (data && Object.keys(data).length === 1 && Array.isArray(nodes) && nodes.length === 1 && nodes[0] === null &&
            errors.every(error => {
              const path = error?.path;
              return Array.isArray(path) && path.length === 2 && path[0] === "nodes" && path[1] === 0;
            })) {
          throw new UnresolvedNodeError("GitHub API returned incomplete results", category);
        }
      }
      throw new GithubError("GitHub API returned incomplete results", category);
    }
    if (failed && /gh auth login|GH_TOKEN environment variable/i.test(stderr)) throw new GithubError("GitHub CLI is not authenticated", 401);
    if (failed || !status || value === undefined) throw new GithubError("GitHub CLI request failed or returned invalid data");
    return { value, headers };
  }

  async #graphql(query: string, vars: Record<string, string | string[] | number> = {}, signal?: AbortSignal, reaction?: ReactionQuery): Promise<Obj> {
    const args = ["graphql", "-H", "X-Github-Next-Global-ID: 1", "-f", "query=" + query];
    for (const [key, value] of Object.entries(vars)) {
      if (Array.isArray(value)) for (const item of value) args.push("-f", key + "[]=" + item);
      else args.push(typeof value === "number" ? "-F" : "-f", key + "=" + value);
    }
    return required(required((await this.#api(args, signal, undefined, reaction)).value).data);
  }

  async account(signal?: AbortSignal): Promise<GitHubIdentity> {
    const { login } = required((await this.#api(["user"], signal)).value);
    const user = identity((await this.#graphql("query { viewer { id login } }", {}, signal)).viewer);
    if (!user || typeof login !== "string" || user.login.toLowerCase() !== login.toLowerCase()) throw new GithubError("GitHub account could not be verified", 401);
    if (this.#login !== undefined && user.login.toLowerCase() !== this.#login.toLowerCase()) {
      throw new GithubError("GitHub credential does not match the selected stored account login", 401);
    }
    return user;
  }

  async discover(signal?: AbortSignal): Promise<Repository> {
    const { stdout, failed } = await this.#run(["repo", "view", "--json", "id,nameWithOwner,url"], signal);
    if (failed) throw new GithubError("Could not discover a GitHub repository from this directory");
    let data: Obj;
    try { data = required(JSON.parse(stdout)); } catch { throw new GithubError("Invalid GitHub discovery response"); }
    if (!str(data.url) || !/^https:\/\/github\.com\//i.test(data.url) || !str(data.id)) throw new GithubError("Only github.com repositories are supported");
    const { id, nameWithOwner } = repoInfo((await this.#graphql("query($id:ID!) { node(id:$id) { ... on Repository { " + repositoryFields + " } } }", { id: data.id }, signal)).node);
    return { id, nameWithOwner };
  }

  async repository(name: string, signal?: AbortSignal): Promise<Repository & { discussionsEnabled: boolean }> {
    const [owner, repo] = nameParts(name);
    return repoInfo((await this.#graphql("query($owner:String!,$repo:String!) { repository(owner:$owner,name:$repo) { " + repositoryFields + " } }", { owner, repo }, signal)).repository);
  }

  async author(login: string, signal?: AbortSignal): Promise<GitHubIdentity> {
    const user = identity((await this.#graphql("query($login:String!) { user(login:$login) { id login } }", { login }, signal)).user);
    if (!user) throw new GithubError("GitHub user could not be verified");
    return user;
  }

  async #verify(repo: Repository, signal?: AbortSignal) {
    const current = await this.repository(repo.nameWithOwner, signal);
    if (current.id !== repo.id) throw new GithubDestinationRejected("GitHub repository identity changed");
    return current;
  }

  async #mutation(query: string, variables: Record<string, string>, signal?: AbortSignal): Promise<Obj> {
    if (!this.#token || signal?.aborted || childProcessDebug.enabled) throw new GithubWriteRejected("GitHub write was not submitted");
    const { value } = await this.#api(["graphql", "-H", "X-Github-Next-Global-ID: 1", "--input", "-"], signal,
      JSON.stringify({ query, variables }));
    return required(required(required(value).data).operation);
  }

  async #targetNode(locator: ReactionTarget, signal?: AbortSignal): Promise<{ node: Obj; rootId: string }> {
    const [type, fields] = sourceFields[locator.source];
    const { node: raw } = await this.#graphql("query($id:ID!) { node(id:$id) { id __typename ... on " + type +
      " { url createdAt publishedAt " + fields + " } } }", { id: locator.contentId }, signal);
    const node = required(raw);
    const rootId = targetRoot(node, locator)?.id;
    if (!str(rootId)) {
      const { source, repository, thread } = locator;
      const root = threadRoot(node, source);
      const remoteRepo = obj(source === "discussion_comment" ? root?.repository : node.repository);
      if (differentIdentity(node.id, locator.contentId) || differentIdentity(node.__typename, type) ||
          differentIdentity(remoteRepo?.id, repository.id) || differentIdentity(obj(root?.repository)?.id, repository.id) ||
          (numberValid(root?.number) && root.number !== thread.number) || thread.repositoryId !== repository.id ||
          thread.kind !== threadKind(source) || (source === "issue_comment" && str(obj(node.pullRequest)?.id))) {
        throw new GithubDestinationRejected("GitHub target identity did not verify");
      }
      throw new GithubError("GitHub target identity did not verify");
    }
    return { node, rootId };
  }

  async verifyTarget(target: ReactionTarget, signal?: AbortSignal): Promise<ReplyDestination> {
    const repository = await this.#verify(target.repository, signal);
    const { node, rootId } = await this.#targetNode(target, signal);
    if (!contentPublication(node, target.source)) throw new GithubError("GitHub feedback target did not verify");
    const verified = destination(repository, target.thread, rootId, target.contentId, target.source);
    this.#destinations.set(verified, "feedback");
    return verified;
  }

  async #discussionLocator(rootId: string, expected: ReturnType<typeof parseThreadUrl>, signal?: AbortSignal): Promise<string> {
    let remaining = 100;
    const search = async (parentId: string, replies: boolean): Promise<string | undefined> => {
      let after: string | undefined;
      const cursors = new Set<string>();
      for (;;) {
        if (--remaining < 0) throw new GithubError("GitHub Discussion anchor search exceeded limit");
        const field = replies ? "replies" : "comments";
        const type = replies ? "DiscussionComment" : "Discussion";
        const { node } = await this.#graphql("query($id:ID!" + (after ? ",$after:String!" : "") +
          ") { node(id:$id) { id __typename ... on " + type + " { " + field + "(first:50" + (after ? ",after:$after" : "") +
          ") { " + pageInfo + " nodes { id url " + (replies ? "" : "replies(first:1) { totalCount }") + " } } } } }",
          { id: parentId, ...(after ? { after } : {}) }, signal);
        const parent = required(node);
        if (differentIdentity(parent.id, parentId) || differentIdentity(parent.__typename, type)) {
          throw new GithubDestinationRejected("GitHub Discussion lookup identity mismatch");
        }
        if (parent.id !== parentId || parent.__typename !== type) throw new GithubError("GitHub Discussion lookup identity mismatch");
        const connection = required(parent[field]);
        const info = required(connection.pageInfo);
        if (!Array.isArray(connection.nodes) || connection.nodes.length > 50 || typeof info.hasNextPage !== "boolean") throw new GithubError("Incomplete GitHub Discussion lookup");
        for (const raw of connection.nodes) {
          const child = required(raw);
          if (!str(child.id)) throw new GithubError("Incomplete GitHub Discussion comment identity");
          if (samePermalink(child.url, expected)) return child.id;
          if (!replies && obj(child.replies)?.totalCount !== 0) {
            const found = await search(child.id, true);
            if (found) return found;
          }
        }
        if (!info.hasNextPage) break;
        if (!connection.nodes.length || !str(info.endCursor) || info.endCursor.length > maxRestCursorLength || cursors.has(info.endCursor)) {
          throw new GithubError("GitHub Discussion cursor did not advance");
        }
        after = info.endCursor;
        cursors.add(after);
      }
    };
    const found = await search(rootId, false);
    if (!found) throw new GithubError("GitHub Discussion comment could not be verified");
    return found;
  }

  async verifyThread(repository: Repository, expected: Pick<ThreadFilter, "kind" | "number">, signal?: AbortSignal) {
    const [owner, repo] = nameParts(repository.nameWithOwner);
    const source = expected.kind;
    const type = sourceFields[source][0];
    const field = source === "pull_request" ? "pullRequest" : source;
    const { repository: raw } = await this.#graphql("query($owner:String!,$repo:String!,$number:Int!) { repository(owner:$owner,name:$repo) { id root:" +
      field + "(number:$number) { id __typename number repository { id } } } }", { owner, repo, number: expected.number }, signal);
    const remote = required(raw);
    const root = required(remote.root);
    const thread = { repositoryId: repository.id, kind: expected.kind, number: expected.number };
    if (differentIdentity(remote.id, repository.id) || differentIdentity(obj(root.repository)?.id, repository.id) ||
        differentIdentity(root.__typename, type) || (numberValid(root.number) && root.number !== thread.number)) {
      throw new GithubDestinationRejected("GitHub conversation identity did not verify");
    }
    if (remote.id !== repository.id || obj(root.repository)?.id !== repository.id || root.__typename !== type || root.number !== thread.number || !str(root.id)) {
      throw new GithubError("GitHub conversation identity did not verify");
    }
    return { id: root.id, thread };
  }

  async resolveReply(url: string, repositories: readonly Repository[], knownTargets: readonly KnownTarget[] = [], signal?: AbortSignal): Promise<ReplyDestination> {
    const expected = parseThreadUrl(url, GithubDestinationRejected);
    const configured = repositories.find(repo => repo.nameWithOwner.toLowerCase() === expected.name.toLowerCase());
    if (!configured) throw new GithubDestinationRejected("GitHub conversation repository is not configured");
    const repository = await this.#verify(configured, signal);
    const root = await this.verifyThread(repository, expected, signal);
    const { thread } = root;
    const source = expected.kind;
    let destinationId = root.id;
    const child = expected.child;
    if (child) {
      const canonical = { ...expected, name: repository.nameWithOwner };
      const known = knownTargets.find(target => target.url === url && target.repository.id === repository.id && target.source === child.source &&
        target.thread.repositoryId === repository.id && target.thread.kind === thread.kind && target.thread.number === thread.number);
      let locator = known?.contentId;
      if (!locator && child.path) {
        const candidate = required((await this.#api(["--method", "GET", "repos/" + repository.nameWithOwner + "/" + child.path], signal)).value);
        if (!str(candidate.node_id)) throw new GithubError("GitHub comment locator did not verify");
        if (!samePermalink(candidate.html_url, canonical)) throw new GithubDestinationRejected("GitHub comment locator did not verify");
        const { node } = await this.#graphql("query($id:ID!) { node(id:$id) { id } }", { id: candidate.node_id }, signal);
        const id = obj(node)?.id;
        if (!str(id)) throw new GithubError("GitHub comment canonical identity did not verify");
        locator = id;
      }
      locator ??= await this.#discussionLocator(root.id, canonical, signal);
      const proof = await this.#targetNode({ contentId: locator, repository, thread, source: child.source }, signal);
      if (proof.rootId !== root.id || !samePermalink(proof.node.url, canonical)) {
        throw new GithubDestinationRejected("GitHub comment destination did not verify");
      }
      if (!contentPublication(proof.node, child.source)) {
        throw new GithubError("GitHub comment destination did not verify");
      }
      if (child.source === "discussion_comment") {
        destinationId = locator;
        if (proof.node.replyTo !== null) {
          const parentId = obj(proof.node.replyTo)?.id;
          if (!str(parentId)) throw new GithubError("GitHub Discussion reply parent did not verify");
          if (parentId === locator) throw new GithubDestinationRejected("GitHub Discussion reply parent did not verify");
          const parent = await this.#targetNode({ contentId: parentId, repository, thread, source: child.source }, signal);
          if (parent.rootId !== root.id || str(obj(parent.node.replyTo)?.id)) throw new GithubDestinationRejected("GitHub Discussion reply parent did not verify");
          if (parent.node.replyTo !== null || !contentPublication(parent.node, child.source)) throw new GithubError("GitHub Discussion reply parent did not verify");
          destinationId = parentId;
        }
      }
    }
    const verified = destination(repository, thread, root.id, destinationId, child?.source ?? source);
    this.#destinations.set(verified, "reply");
    return verified;
  }

  async ensureEyes(destination: ReplyDestination, account: GitHubIdentity, signal?: AbortSignal): Promise<void> {
    if (this.#destinations.get(destination) !== "feedback" || !str(account.id)) throw new GithubWriteRejected("GitHub feedback target is not verified");
    const { subject, reaction: raw } = await this.#mutation(eyesMutation, { id: destination.destinationId }, signal);
    const reaction = required(raw);
    if (obj(subject)?.id !== destination.destinationId ||
        !matchesReactionBackref(reaction.reactable, destination.source, destination.destinationId, destination.rootId) ||
        !str(reaction.id) || reaction.content !== "EYES" || user(reaction.user)?.id !== account.id) {
      throw new GithubError("GitHub reaction outcome could not be verified");
    }
  }

  async resolveReceiptLabel(destination: ReplyDestination, name: string, signal?: AbortSignal): Promise<string> {
    this.#labels.delete(destination);
    if (this.#destinations.get(destination) !== "feedback" || destination.thread.kind === "discussion" ||
        !name.startsWith(RECEIPT_PREFIX) || receiptLabelName(name.slice(RECEIPT_PREFIX.length)) !== name) {
      throw new GithubWriteRejected("GitHub receipt label destination is not allowed");
    }
    const [owner, repo] = nameParts(destination.repository.nameWithOwner);
    const { repository: raw } = await this.#graphql("query($owner:String!,$repo:String!,$name:String!) { repository(owner:$owner,name:$repo) { id label(name:$name) { id name } } }",
      { owner, repo, name }, signal);
    const repository = required(raw);
    if (repository.id === destination.repository.id && repository.label === null) {
      throw new GithubFeedbackRejected("Configured GitHub receipt label does not exist");
    }
    const label = obj(repository.label);
    if (repository.id !== destination.repository.id || label?.name !== name || !str(label?.id)) throw new GithubError("Configured GitHub receipt label was not found or verified");
    this.#labels.set(destination, { id: label.id, name });
    return label.id;
  }

  async ensureLabel(destination: ReplyDestination, labelId: string, signal?: AbortSignal): Promise<void> {
    const proof = this.#labels.get(destination);
    if (!str(labelId) || proof?.id !== labelId) throw new GithubWriteRejected("GitHub receipt label is not verified");
    const { labelable: raw } = await this.#mutation(labelMutation, { id: destination.rootId, label: labelId }, signal);
    const node = required(raw);
    const rootTarget = { contentId: destination.rootId, repository: destination.repository, thread: destination.thread, source: destination.thread.kind };
    const labels = obj(node.labels)?.nodes;
    if (!targetRoot(node, rootTarget) || !Array.isArray(labels) || !labels.some(item => obj(item)?.id === labelId && obj(item)?.name === proof.name)) {
      throw new GithubError("GitHub receipt label outcome could not be verified");
    }
  }

  async publishReply(destination: ReplyDestination, body: string, handle: string, account: GitHubIdentity, signal?: AbortSignal): Promise<PublishedReply> {
    validateReplyBody(body, handle);
    if (this.#destinations.get(destination) !== "reply" || !str(account.id)) throw new GithubWriteRejected("GitHub reply destination is not verified");
    const discussion = destination.thread.kind === "discussion";
    const replyTo = discussion && destination.destinationId !== destination.rootId ? destination.destinationId : undefined;
    const result = await this.#mutation(discussion ? (replyTo ? discussionReplyMutation : discussionCommentMutation) : commentMutation,
      { id: destination.rootId, body, ...(replyTo ? { replyTo } : {}) }, signal);
    const node = required(discussion ? result.comment : obj(result.commentEdge)?.node);
    const source = discussion ? "discussion_comment" : destination.thread.kind === "issue" ? "issue_comment" : "pull_request_comment";
    const publishedAt = node.publishedAt === null ? node.createdAt : node.publishedAt;
    if (!str(node.id) || !str(node.url) || node.body !== body || user(node.author)?.id !== account.id ||
        !timestamp(publishedAt) || !timestamp(node.createdAt) || Date.parse(publishedAt) < Date.parse(node.createdAt) ||
        targetRoot(node, { ...destination, source, contentId: node.id })?.id !== destination.rootId ||
        (!discussion && obj(result.subject)?.id !== destination.rootId) ||
        (discussion && (replyTo ? obj(node.replyTo)?.id !== replyTo : node.replyTo !== null))) {
      throw new GithubError("GitHub publication outcome could not be verified");
    }
    if (!matchesReplyPermalink(node.url, destination.repository, destination.thread)) {
      throw new GithubError("GitHub publication URL could not be verified");
    }
    return { contentId: node.id, source, url: node.url, publishedAt };
  }

  /** Up to sixteen mixed initial pages, or one independently resumed target. */
  async reactionPages(requests: ReactionPageRequest[], signal?: AbortSignal, context = false): Promise<ReactionPageResult[]> {
    if (!requests.length) return [];
    if (requests.length > 16 || requests.some(({ target, floor, after, before }) =>
      !str(target.contentId) || !timestamp(floor) ||
      (after !== undefined ? requests.length !== 1 || !str(after) || after.length > maxRestCursorLength || !timestamp(before) : before !== undefined)) ||
      new Set(requests.map(({ target }) => target.contentId)).size !== requests.length) throw new GithubError("Invalid GitHub reaction page request");
    const read = async (batch: ReactionPageRequest[], width: number): Promise<ReactionPageResult[]> => {
      const groups = new Map<string, { fields: string; indices: number[] }>();
      for (const [index, { target }] of batch.entries()) {
        const [type, fields] = sourceFields[target.source];
        const group = groups.get(type);
        if (group) group.indices.push(index);
        else groups.set(type, { fields: fields + (context ? relation(target.source) : ""), indices: [index] });
      }
      const after = batch[0].after;
      const vars: Record<string, string | string[]> = {};
      const declarations: string[] = [];
      const selections: string[] = [];
      const envelopes: { key: string; indices: number[] }[] = [];
      // Separate roots avoid merging incompatible enum fields on different GraphQL types.
      for (const [index, [type, { fields, indices }]] of [...groups].entries()) {
        const suffix = index ? String(index) : "";
        const key = "nodes" + suffix;
        const variable = "ids" + suffix;
        envelopes.push({ key, indices });
        declarations.push("$" + variable + ":[ID!]!");
        vars[variable] = indices.map(i => batch[i].target.contentId);
        selections.push((index ? key + ":" : "") + "nodes(ids:$" + variable + ") { id __typename ... on " + type +
          " { " + (context ? contextMarkdown : markdownFields) + " " + fields + " " + edits + " reactions(first:" + width + (after ? ",after:$after" : "") +
          ",orderBy:{field:CREATED_AT,direction:DESC}) { " + pageInfo +
          " nodes { id content createdAt user { __typename id login } reactable { __typename id } } } } }");
      }
      if (after !== undefined) {
        declarations.push("$after:String!");
        vars.after = after;
      }
      const query = "query(" + declarations.join(",") + ") { " + selections.join(" ") + " }";
      try {
        const data = await this.#graphql(query, vars, signal, batch.length === 1 ? "singleton" : "batch");
        const nodes: unknown[] = [];
        for (const { key, indices } of envelopes) {
          const group = data[key];
          if (!Array.isArray(group) || group.length !== indices.length) throw new GithubError("Incomplete GitHub reaction target batch");
          indices.forEach((index, i) => { nodes[index] = group[i]; });
        }
        return batch.map((request, index) => {
          try { return parseReactionPage(nodes[index], request, width); }
          catch (error) {
            if (!(error instanceof GithubError)) throw error;
            return { target: request.target, status: "incomplete" };
          }
        });
      } catch (error) {
        const unavailable = error instanceof GithubError && error.retryAt === undefined && (error.status === 403 || error.status === 404);
        if (!(error instanceof ResponseTooLarge) && !unavailable) throw error;
        if (batch.length > 1) {
          const mid = Math.floor(batch.length / 2);
          return [...await read(batch.slice(0, mid), width), ...await read(batch.slice(mid), width)];
        }
        if (error instanceof UnresolvedNodeError) {
          return [{ target: batch[0].target, status: "unresolved", reason: "GitHub NOT_FOUND" }];
        }
        // A 404 alone does not distinguish an unresolved node from a failed request.
        if (unavailable) return [{ target: batch[0].target, status: "unavailable",
          reason: error.status === 403 ? "GitHub 403 / FORBIDDEN" : "GitHub 404 / NOT_FOUND" }];
        if (width > 1) return read(batch, 1);
        throw error;
      }
    };
    return read(requests, 20);
  }

  /** One verified conversation per invocation. The deadline and turn budget belong to the caller. */
  async acquireContext(actions: readonly IncomingMessage[], options: {
    sources: SourceKind[]; signal: AbortSignal; budget: ContextBudget; hints?: ContextHints;
    through?: string; knownRoot?: GitHubSnapshot;
  }): Promise<{ candidates: Candidate[]; coverage: Omit<GitHubContextCoverage, "accountId" | "contextSince"> }> {
    const first = actions[0];
    if (!first?.snapshot || !actions.every(a => sameConversation(a, first))) throw new GithubError("Invalid GitHub context group");
    const { thread, snapshot: { rootId } } = first;
    const repository = { id: first.repository.id, nameWithOwner: first.repository.nameWithOwner };
    const { sources, signal, budget, through, knownRoot } = options;
    const hint = options.hints?.get(rootId);
    const root = thread.kind;
    const comment = root === "issue" ? "issue_comment" : root === "pull_request" ? "pull_request_comment" : "discussion_comment";
    const active = new Set(actions.map(a => a.contentId));
    const parents = new Map<string, SourceKind>();
    for (const { source, snapshot } of actions) {
      if (snapshot?.parentId && sources.includes(source)) parents.set(snapshot.parentId, source);
      if (snapshot?.reviewId && sources.includes("review")) parents.set(snapshot.reviewId, "review");
    }
    // Later admissions may hydrate new relationships in this same poll turn.
    const key = JSON.stringify([repository.id, thread.kind, thread.number, rootId]);
    const calls = () => budget.byConversation.get(key) ?? 0;
    const charge = () => {
      signal.throwIfAborted();
      if (calls() >= 4 || budget.calls >= 8 || budget.retryAt !== undefined || this.#tightQuota) throw new GithubError("GitHub context budget exhausted");
      budget.byConversation.set(key, calls() + 1);
      budget.calls++;
    };
    let partial = false, historical = false;
    let start = new Date().toISOString();
    const found = new Map<string, Candidate>();
    // Prefer contributions preceding any request in this group. Keep current
    // edits and later posts: only the ledger knows which candidates cost a slot.
    const latestRequest = actions.reduce((time, a) => Math.max(time, Date.parse(a.triggeredAt)), -Infinity);
    const priority = ({ contentId, snapshot }: Candidate) => contentId === rootId ? 0 : parents.has(contentId) ? 1 :
      Date.parse(snapshot.publishedAt) <= latestRequest ? 2 : 3;
    const include = (candidate: Candidate) => {
      const { contentId, source } = candidate;
      if (!sources.includes(source) || active.has(contentId) || !sameConversation(first, candidate)) return;
      if (source === "review_comment" && !parents.has(contentId)) return;
      if (source === "discussion_comment" && candidate.snapshot.parentId && !parents.has(candidate.snapshot.parentId)) return;
      found.set(contentId, candidate);
    };
    for (const item of hint?.candidates ?? []) include(item);
    const missing = (id: string) => !found.has(id) && !active.has(id);
    const needRoot = sources.includes(root) && missing(rootId);
    const comments = sources.includes(comment) && !(root === "discussion" && hint?.candidates);
    const reviews = root === "pull_request" && sources.includes("review") && !hint?.candidates;
    const delta = comments && root !== "discussion" && through;
    const hydrate = new Map<string, SourceKind>();
    const verify = (raw: unknown, source: SourceKind, id: string) => {
      const node = required(raw);
      const remote = threadRoot(node, source);
      if (differentIdentity(obj(node.repository)?.id, repository.id) || differentIdentity(obj(remote?.repository)?.id, repository.id)) {
        throw new RepositoryMismatch("GitHub context repository identity changed");
      }
      if (!canonicalId(id) || targetRoot(node, { contentId: id, repository, thread, source })?.id !== rootId) {
        throw new GithubError("GitHub context thread identity mismatch");
      }
      return node;
    };
    const read = (raw: unknown, source: SourceKind, id: string) => {
      const node = verify(raw, source, id);
      if (missing(id) && node.state !== "PENDING") {
        const candidate = contextCandidate(node, source, thread.number, repository, rootId);
        if (candidate) include(candidate);
        else partial = true;
      }
      return node;
    };
    const fields = (source: SourceKind, metadata = false) => "__typename " +
      (metadata ? contextMarkdown.replace(" body ", " ") : contextMarkdown) + " " + sourceFields[source][1] + relation(source) + " " + edits;
    const window = (key: string, source: SourceKind, limit: number) =>
      " " + key + "(last:" + limit + ") { pageInfo { hasPreviousPage } nodes { " + fields(source) + " } }";
    const collect = (connection: unknown, source: SourceKind, limit: number, parent?: string) => {
      const { nodes, pageInfo: info } = required(connection);
      const previous = required(info).hasPreviousPage;
      if (typeof previous !== "boolean" || !Array.isArray(nodes) || nodes.length > limit) throw new GithubError("Incomplete GitHub context window");
      historical ||= previous;
      for (const raw of nodes) {
        const node = required(raw);
        if (!canonicalId(node.id) || (parent && obj(node.replyTo)?.id !== parent)) { partial = true; continue; }
        read(node, source, node.id);
      }
    };
    try {
      if (needRoot || (comments && !delta) || reviews) {
        const metadata = needRoot && root !== "discussion" && knownRoot && sameConversation(knownRoot, first) && knownRoot.contentId === rootId;
        const query = "query($id:ID!) { node(id:$id) { ... on " + sourceFields[root][0] + " { " +
          (needRoot ? fields(root, metadata) : "__typename id number repository { id }") +
          (comments && !delta ? window("comments", comment, 16) : "") + (reviews ? window("reviews", "review", 4) : "") + " } } }";
        charge();
        const data = await this.#graphql(query, { id: rootId }, signal);
        const node = verify(data.node, root, rootId);
        if (metadata) {
          const proof = contentProof(node, root, thread.number, undefined, undefined, undefined, rootId);
          if (!proof?.evidence) partial = true;
          else if (snapshotMaterial({ ...knownRoot, snapshot: proof.evidence, title: proof.title }, "") !== snapshotMaterial(knownRoot, "")) hydrate.set(rootId, root);
        } else if (needRoot) read(node, root, rootId);
        if (comments && !delta) collect(node.comments, comment, 16);
        if (reviews) collect(node.reviews, "review", 4);
      }
      for (const [id, source] of parents) if (missing(id) || (source === "discussion_comment" && !hint?.candidates)) hydrate.set(id, source);
      if (delta) {
        const since = new Date(Date.parse(delta) - 300_000).toISOString();
        const add = (id: unknown) => {
          if (!canonicalId(id)) partial = true;
          else if (missing(id)) hydrate.set(id, comment);
        };
        if (hint?.delta && Date.parse(hint.delta.since) <= Date.parse(since)) {
          start = hint.delta.start;
          hint.delta.ids.forEach(add);
        } else {
          nameParts(repository.nameWithOwner);
          const cursors = new Set<string>();
          let after: string | undefined;
          for (let page = 1; ; page++) {
            charge();
            const { value, headers } = await this.#api(["--method", "GET", "repos/" + repository.nameWithOwner + "/issues/" + thread.number + "/comments",
              "-H", "X-Github-Next-Global-ID: 1", "-f", "page=" + page, "-f", "per_page=30", "-f", "since=" + since, ...(after ? ["-f", "after=" + after] : [])], signal);
            if (!Array.isArray(value) || value.length > 30) throw new GithubError("Invalid GitHub context delta");
            for (const row of value) add(required(row).node_id);
            const next = nextRestPage(headers, page, cursors);
            if (!next) break;
            if (hydrate.size >= 30 || calls() >= 3 || budget.calls >= 7) { partial = true; break; }
            after = next.after;
          }
        }
      }
      // Alias each source independently: review and inline state have different enum types.
      if (hydrate.size) {
        const batches = new Map<SourceKind, string[]>();
        for (const [id, source] of [...hydrate].slice(0, 30)) {
          const ids = batches.get(source) ?? [];
          ids.push(id);
          batches.set(source, ids);
        }
        if (hydrate.size > 30) partial = true;
        const vars: Record<string, string[]> = {};
        const selections = [...batches].map(([source, ids]) => {
          vars[source] = ids;
          const replies = source === "discussion_comment" ? window("replies", source, 8) : "";
          // If the recent window already verified all parents, fetch only their replies.
          const parent = replies && ids.every(id => !missing(id)) ? "__typename id " + sourceFields[source][1] : fields(source);
          return source + ":nodes(ids:$" + source + ") { ... on " + sourceFields[source][0] + " { " + parent + replies + " } }";
        });
        charge();
        const query = "query(" + [...batches.keys()].map(key => "$" + key + ":[ID!]!").join(",") + ") { " + selections.join(" ") + " }";
        const data = await this.#graphql(query, vars, signal);
        for (const [source, ids] of batches) {
          const nodes = data[source];
          if (!Array.isArray(nodes) || nodes.length !== ids.length) throw new GithubError("Incomplete context hydration");
          for (const [i, id] of ids.entries()) {
            const node = read(nodes[i], source, id);
            if (source === "discussion_comment") collect(node.replies, source, 8, id);
          }
        }
      }
      if (delta && Date.parse(start) < Date.parse(delta)) partial = true;
    } catch (error) {
      if (error instanceof GithubError) {
        if (error.status === 401 || error instanceof RepositoryMismatch) throw error;
        if (error.retryAt !== undefined) budget.retryAt = error.retryAt;
      }
      partial = true;
    }
    const candidates = [...found.values()].sort((a, b) => priority(a) - priority(b) ||
      Date.parse(b.snapshot.publishedAt) - Date.parse(a.snapshot.publishedAt));
    return { candidates, coverage: { rootId, status: partial ? candidates.length ? "partial" : "unavailable" : "bounded",
      ...(!partial && comments && root !== "discussion" && { commentsThrough: start, ...(delta && { commentsFrom: delta }) }),
      ...(historical ? { historicalPartial: true } : {}) } };
  }

  async scan(repo: Repository, group: ScanGroup, options: ScanOptions): Promise<ScanResult> {
    const { signal, sources } = options;
    signal?.throwIfAborted();
    if (!str(options.handle) || (options.since !== undefined && !timestamp(options.since)) ||
        (options.labelSince !== undefined && !timestamp(options.labelSince))) throw new GithubError("Invalid GitHub scan scope");
    const key = JSON.stringify([repo.id, group]);
    const scope = JSON.stringify([repo.nameWithOwner, !!options.wantsContext, options.handle, options.since, options.labelSince, [...new Set(sources)].sort()]);
    let paused = this.#paused.get(key);
    if (paused && (paused.signal !== signal || paused.scope !== scope || paused.credential !== this.#token)) {
      paused.clear();
      paused = undefined;
    }
    if (!GROUPS[group].some(source => sources.includes(source))) return { messages: [], rejectedEdits: 0 };
    try {
      const current = await this.#verify(repo, signal);
      if (group === "discussions" && !current.discussionsEnabled) {
        paused?.clear();
        return { messages: [], rejectedEdits: 0 };
      }
      paused?.clear();
      return await this.#scan(current, group, options, paused, key, scope);
    } catch (error) {
      if (!(error instanceof GithubError) || error.retryAt === undefined) paused?.clear();
      throw error;
    }
  }

  async #drive(iterator: Sweep, clock: SweepClock, signal?: AbortSignal, paused?: PausedSweep, key?: string, scope?: string): Promise<ScanResult> {
    let next: IteratorResult<PageRequest, ScanResult> = paused ? { done: false, value: paused.request } : iterator.next();
    let narrow = paused?.narrow ?? false;
    while (!next.done) {
      signal?.throwIfAborted();
      const request = next.value;
      const req = request(narrow);
      const refresh = "refresh" in req && req.refresh;
      let page: Obj;
      try {
        page = "args" in req ? await this.#api(req.args, signal) : await this.#graphql(req.query, req.vars, signal);
      } catch (error) {
        if ("query" in req && !refresh && error instanceof ResponseTooLarge && !narrow) {
          narrow = true;
          continue; // Same cursor; no part of the oversized response was processed.
        }
        if (!refresh && error instanceof GithubError && error.retryAt !== undefined && key && scope && signal && !signal.aborted) {
          clock.epoch++;
          const clear = () => {
            if (this.#paused.get(key) === entry) this.#paused.delete(key);
            signal.removeEventListener("abort", clear);
          };
          const entry = { iterator, clock, request, narrow, scope, signal, credential: this.#token, clear };
          this.#paused.get(key)?.clear();
          this.#paused.set(key, entry);
          signal.addEventListener("abort", clear, { once: true });
        }
        throw error; // The coordinator owns cooldown; no builder or result escapes.
      }
      signal?.throwIfAborted();
      next = iterator.next(page);
    }
    return next.value;
  }

  *#labelHistory(name: string, number: number, handle: string, since?: string): Generator<PageRequest, { labels: LabelEvent[]; unverifiable: boolean }, Obj> {
    const matching = new Map<string, LabelEvent>();
    const floor = since === undefined ? -Infinity : Date.parse(since);
    let unverifiable = false;
    let after: string | undefined;
    const cursors = new Set<string>();
    for (let page = 1; ; page++) {
      const { value, headers }: Obj = yield () => ({ args: ["--method", "GET", "repos/" + name + "/issues/" + number + "/events",
        "-f", "page=" + page, "-f", "per_page=100", ...(after ? ["-f", "after=" + after] : [])] });
      if (!Array.isArray(value)) throw new GithubError("Invalid GitHub issue events page");
      for (const raw of value) {
        const row = required(raw);
        if (!str(row.event)) throw new GithubError("Incomplete GitHub issue event");
        if (row.event !== "labeled") continue;
        if (timestamp(row.created_at) && Date.parse(row.created_at) < floor) continue;
        const label = obj(row.label)?.name;
        if (str(label) && label !== handle) continue;
        if (!str(label) || !numberValid(row.id) || !str(row.node_id) || !timestamp(row.created_at)) {
          unverifiable = true;
          continue;
        }
        // REST numeric event IDs are stable even if the historical label is renamed or deleted.
        const eventId = String(row.id);
        const id = "label:" + eventId;
        const actor = obj(row.actor);
        const actorId = actor?.type === "User" && numberValid(actor.id) ? actor.id : undefined;
        const previous = matching.get(id);
        if (previous && (previous.at !== row.created_at || previous.actorId !== actorId || previous.nodeId !== row.node_id)) throw new GithubError("Conflicting GitHub label event");
        matching.set(id, { id, eventId, at: row.created_at, nodeId: row.node_id, actorId });
        if (matching.size > maxIssueCandidates) throw issueBufferExceeded();
      }
      const next = nextRestPage(headers as Map<string, string>, page, cursors);
      if (!next) return { labels: [...matching.values()], unverifiable };
      after = next.after;
    }
  }

  #labelActor(raw: unknown, event: LabelEvent, contentId: string, type: "Issue" | "PullRequest", repoId: string) {
    const node = obj(raw);
    const target = obj(node?.labelable);
    const sender = user(node?.actor);
    // REST is authoritative for the historical name. Bind that exact event to
    // the canonical target; owner/repo + number can be rebound during polling.
    if (node?.__typename === "LabeledEvent" && str(node.id) && timestamp(node.labelAt) &&
        Date.parse(node.labelAt) === Date.parse(event.at) && sender && obj(node.actor)?.databaseId === event.actorId &&
        target?.__typename === type && target.id === contentId && obj(target.repository)?.id === repoId) return sender;
  }

  *#labelActors(events: LabelEvent[], contentId: string, type: "Issue" | "PullRequest", repoId: string): Generator<PageRequest, Map<string, GitHubIdentity>, Obj> {
    const actors = new Map<string, GitHubIdentity>();
    const query = nodesQuery(labelEventFields);
    for (let offset = 0; offset < events.length; offset += 30) {
      const batch = events.slice(offset, offset + 30);
      const { nodes }: Obj = yield () => ({ query, vars: { ids: batch.map(event => event.nodeId) } });
      if (!Array.isArray(nodes) || nodes.length !== batch.length) throw new GithubError("Incomplete GitHub label event hydration");
      for (const [index, raw] of nodes.entries()) {
        const event = batch[index];
        const sender = this.#labelActor(raw, event, contentId, type, repoId);
        if (sender) actors.set(event.id, sender);
      }
    }
    return actors;
  }

  async #scan(current: Repository & { discussionsEnabled: boolean }, group: ScanGroup, options: ScanOptions, paused?: PausedSweep, key?: string, scope?: string): Promise<ScanResult> {
    const { id, nameWithOwner } = current;
    const repo = { id, nameWithOwner };
    const { sources, signal, handle, since, labelSince = since, wantsContext } = options;
    const contextHints: ContextHints = new Map();
    const markdown = wantsContext ? contextMarkdown : markdownFields;
    const fieldsFor = (source: SourceKind) => sourceFields[source][1] + (wantsContext ? relation(source) : "");
    const messages = new Map<string, IncomingMessage>();
    const targets = new Map<string, ReactionTarget>();
    const targetEpochs = new Map<string, number>();
    const clock = paused?.clock ?? { epoch: 0 };
    const rejected = new Set<string>();
    const unverified = new Set<string>();
    const rejectedActions = new Set<string>();
    const ambiguousRevisions = new Set<string>();
    const result = (snapshot?: IncomingMessage[]): ScanResult => ({
      ...(!clock.epoch && contextHints.size && { contextHints }),
      ...(targets.size ? { targets: [...targets.values()].filter(target => !rejected.has(target.contentId) && !unverified.has(target.contentId)) } : {}),
      messages: (snapshot ? snapshot.flatMap(({ id }) => messages.get(id) ?? []) : [...messages.values()])
        .filter(message => !rejectedActions.has(message.id) && !rejected.has(message.contentId) && !unverified.has(message.contentId)), rejectedEdits: rejected.size + rejectedActions.size + ambiguousRevisions.size,
      ...(unverified.size ? { unverifiedPublications: unverified.size } : {}) });
    const addressed = (body: string, title?: string) => containsHandle(body, handle) ||
      (title !== undefined && containsHandle(title, handle));
    const reject = (contentId: string) => { rejected.add(contentId); return undefined; };
    const normalize = (node: Obj, source: SourceKind, number: unknown, epoch = clock.epoch, rootId?: string) => {
      if (!sources.includes(source) || (source !== "issue" && source !== "pull_request" &&
          typeof node.body === "string" && !addressed(node.body))) return;
      const verified = normalizeContent(node, source, number, repo, reject,
        contentId => unverified.add(contentId), contentId => ambiguousRevisions.add(contentId), rootId);
      if (!verified) return;
      const { contentId, repository, thread } = verified.snapshot;
      if (addressesTarget(verified.snapshot, handle)) {
        targets.set(contentId, { contentId, repository, thread, source });
        targetEpochs.set(contentId, epoch);
      }
      else {
        targets.delete(contentId);
        verified.action = undefined;
      }
      return verified;
    };

    function labelEndorses(event: LabelEvent, normalized: NonNullable<ReturnType<typeof normalize>>): boolean {
      const at = Date.parse(event.at);
      return event.actorId !== undefined && at >= normalized.publicationTime &&
        (normalized.revisionTime === undefined || at > normalized.revisionTime);
    }

    const observedActions = new Map<string, IncomingMessage>();
    const accept = (contentId: unknown, normalized: ReturnType<typeof normalize>) => {
      if (!str(contentId)) throw new GithubError("Incomplete GitHub content response");
      const action = normalized?.action;
      const previous = observedActions.get(contentId);
      if (previous && (!action || !sameAction(previous, action))) {
        messages.delete(previous.id);
        rejectedActions.add(previous.id);
        return;
      }
      if (!action || rejected.has(contentId) || unverified.has(contentId)) return;
      observedActions.set(contentId, action);
      messages.set(action.id, action);
      return action;
    };
    function sameAction(a: IncomingMessage, b: IncomingMessage): boolean {
      return a.id === b.id && a.contentId === b.contentId && a.sender.id === b.sender.id && a.triggeredAt === b.triggeredAt &&
        a.body === b.body && a.title === b.title && a.url === b.url && a.source === b.source &&
        a.thread.number === b.thread.number && a.thread.kind === b.thread.kind && a.repository.id === b.repository.id;
    }

    function inThread(node: Obj, source: SourceKind, number: unknown): boolean {
      const thread = source === "discussion" ? node : obj(source === "discussion_comment" ? node.discussion : node.pullRequest);
      const repository = source === "discussion_comment" ? thread?.repository : node.repository;
      return obj(repository)?.id === id && thread?.number === number;
    }

    function* refreshLocators(): Generator<PageRequest, void, Obj> {
      const stale = [...targets.values()].filter(target => (targetEpochs.get(target.contentId) ?? 0) < clock.epoch &&
        !rejected.has(target.contentId) && !unverified.has(target.contentId));
      for (const source of sources) {
        const matching = stale.filter(target => target.source === source);
        const [type] = sourceFields[source];
        for (let offset = 0; offset < matching.length; offset += 16) {
          const batch = matching.slice(offset, offset + 16);
          const { nodes }: Obj = yield () => ({ refresh: true, query: nodesQuery("... on " + type + " { " +
            markdownFields + " " + edits + " " + fieldsFor(source) + " }"), vars: { ids: batch.map(target => target.contentId) } });
          if (!Array.isArray(nodes) || nodes.length !== batch.length) throw new GithubError("Incomplete GitHub target refresh");
          for (const [index, target] of batch.entries()) {
            targets.delete(target.contentId);
            if (nodes[index] === null) continue;
            const node = required(nodes[index]);
            if (node.id !== target.contentId) throw new GithubError("GitHub target refresh identity mismatch");
            if (targetRoot(node, target)) normalize(node, source, target.thread.number);
          }
        }
      }
    }

    if (group === "reviews" || group === "discussions") {
      if (group === "discussions" && !current.discussionsEnabled) return { messages: [], rejectedEdits: 0 };
      const observed = new Map<string, number>();
      const tree = group === "reviews" ? reviewConnections(sources, !!wantsContext) : discussionConnections(sources, !!wantsContext);
      // Keep at most one transient native thread while walking. Retain only
      // complete, bounded discovery evidence for a potentially eligible action.
      let rows: { node: Obj; source: SourceKind }[] = [];
      let wanted = false;
      let bytes = 0;
      // Independent widths cap the ordinary query at 8 × 2 × 2 leaf objects.
      // Retry the same cursor with one object per connection on CLI output overflow.
      function* walk(parentId: string, spec: Connection, thread: unknown, initial?: Obj, epoch = 0, rootId?: string): Generator<PageRequest, void, Obj> {
        let parent = initial;
        let after: string | undefined;
        const cursors = new Set<string>();
        do {
          signal?.throwIfAborted();
          if (!parent) {
            const page: Obj = yield narrow => ({
              query: "query($id:ID!" + (after ? ",$after:String!" : "") + ") { node(id:$id) { id ... on " +
                spec.parent + " { " + selection(spec, narrow, !!after) + " } } }",
              vars: { id: parentId, ...(after ? { after } : {}) },
            });
            parent = required(page.node);
            epoch = clock.epoch;
          }
          if (parent.id !== parentId) throw new GithubError("GitHub pagination parent identity changed");
          const conn = required(parent[spec.field]);
          const info = required(conn.pageInfo);
          if (!Array.isArray(conn.nodes) || typeof info.hasNextPage !== "boolean") throw new GithubError("Incomplete GitHub connection page");
          for (const raw of conn.nodes) {
            const node = required(raw);
            if (!str(node.id)) throw new GithubError("GitHub connection node lacks identity");
            if (spec.field === "reviews" && (!str(node.state) || (node.submittedAt !== null && !timestamp(node.submittedAt)))) {
              throw new GithubError("Incomplete GitHub review submission metadata");
            }
            const number = node.number ?? thread;
            const root = rootId ?? node.id;
            if (!rootId) { rows = []; wanted = false; bytes = 0; }
            const source = spec.source;
            if (source && sources.includes(source)) {
              let candidate = node;
              if (str(node.body) && addressed(node.body) && timestamp(node.lastEditedAt) && obj(node.editor) &&
                  node.state !== "PENDING" && !(source === "review" && node.submittedAt === null)) {
                // Query history only for edited candidates; the second query must
                // describe the same body, timestamp and editor as the connection.
                const [type] = sourceFields[source];
                const page: Obj = yield () => ({ query: "query($id:ID!) { node(id:$id) { id __typename ... on " + type +
                  " { " + markdown + " " + fieldsFor(source) + " " + edits + " } } }", vars: { id: node.id as string } });
                const fresh = obj(page.node);
                if (fresh?.id !== node.id || fresh?.__typename !== type || fresh.body !== node.body ||
                    fresh.lastEditedAt !== node.lastEditedAt || obj(fresh.editor)?.id !== obj(node.editor)?.id || !inThread(fresh, source, number)) {
                  reject(node.id);
                } else {
                  candidate = fresh;
                }
              }
              if (!rejected.has(node.id)) {
                const accepted = accept(node.id, normalize(candidate, source, number, epoch, wantsContext ? root : undefined));
                if (accepted) {
                  observed.set(accepted.id, epoch);
                  if (wantsContext?.(accepted)) wanted = true;
                }
              }
              if (wantsContext && !clock.epoch && bytes <= 65536 && candidate.state !== "PENDING") {
                // Do not retain nested pages or repeatedly serialize their subtrees.
                const { comments: _comments, replies: _replies, ...row } = candidate;
                bytes += Buffer.byteLength(JSON.stringify(row));
                if (rejected.has(node.id) || rows.length >= 16) bytes = 65537;
                else if (bytes <= 65536) rows.push({ node: row, source });
              }
            }
            if (spec.next && !(spec.field === "reviews" && (!timestamp(node.submittedAt) || node.state === "PENDING"))) {
              yield* walk(node.id, spec.next, number, node, epoch, root);
            }
            if (!rootId && wanted && !clock.epoch && bytes <= 65536 && contextHints.size < 16) {
              const candidates = rows.flatMap(row => contextCandidate(row.node, row.source, number, repo, root) ?? []);
              if (candidates.length === rows.length) contextHints.set(root, { candidates });
            }
          }
          if (!info.hasNextPage) break;
          if (!str(info.endCursor) || cursors.has(info.endCursor)) throw new GithubError("GitHub pagination cursor did not advance");
          after = info.endCursor;
          cursors.add(after);
          parent = undefined;
        } while (true);
      }
      // ponytail: revisit all nested connections; parent update times do not prove child freshness.
      function* sweep(): Sweep {
        yield* walk(id, tree, undefined);
        // Refresh only candidates read before the last cooldown, including buffered
        // sibling pages processed after resume. This is not an atomic GitHub snapshot.
        if (!clock.epoch) return result();
        const snapshot = [...messages.values()];
        const stale = snapshot.filter(message => (observed.get(message.id) ?? 0) < clock.epoch);
        // A shared response key must have the same GraphQL type even across
        // exclusive fragments (e.g. review and inline-comment state enums).
        for (const source of nestedSources) {
          const matching = stale.filter(message => message.source === source);
          const [type] = sourceFields[source];
          const fragment = "... on " + type + " { " + markdown + " " + edits + " " + fieldsFor(source) + " }";
          for (let offset = 0; offset < matching.length; offset += 16) {
            const batch = matching.slice(offset, offset + 16);
            const { nodes }: Obj = yield () => ({ refresh: true,
              query: "query($ids:[ID!]!) { nodes(ids:$ids) { id __typename " + fragment + " } }",
              vars: { ids: batch.map(message => message.contentId) },
            });
            // Do not resume a failed refresh: that would make earlier refresh batches
            // stale again and could repeatedly extend validation without a result.
            if (!Array.isArray(nodes) || nodes.length !== batch.length) throw new GithubError("Incomplete GitHub provenance refresh");
            for (const [index, previous] of batch.entries()) {
              messages.delete(previous.id);
              if (nodes[index] === null) { targets.delete(previous.contentId); continue; } // Removed or no longer visible.
              const node = required(nodes[index]);
              if (node.id !== previous.contentId) throw new GithubError("GitHub provenance refresh identity mismatch");
              if (node.__typename !== type || !inThread(node, source, previous.thread.number)) { targets.delete(previous.contentId); continue; }
              const fresh = normalize(node, source, previous.thread.number)?.action;
              if (fresh && sameAction(previous, fresh)) messages.set(previous.id, fresh);
              else if (node.lastEditedAt !== null || node.editor !== null || node.body !== previous.body) reject(previous.contentId);
            }
          }
        }
        yield* refreshLocators();
        return result(snapshot);
      }
      return this.#drive(paused?.iterator ?? sweep(), clock, signal, paused, key, scope);
    } else {
      const checkpointAt = new Date().toISOString();
      const types = REST_TYPES[group];
      function* sweep(this: Github): Sweep {
        const path = group === "issues" ? "issues" : group === "issue_comments" ? "issues/comments" : "pulls/comments";
        const fragments = types.map(type => "... on " + type + " { " + markdown + " " + edits +
          " " + fieldsFor(restSources[type]) + " }").join(" ");
        const hydratedRows = new Set<string>();
        const observedLabels = new Map<string, Set<string>>();
        const labelProofs = new Map<string, LabelEvent>();
        let snapshotBytes = 0;
        const checkSize = (pageEvents = 0) => {
          if (group === "issues" && (hydratedRows.size + labelProofs.size + rejected.size + rejectedActions.size +
              ambiguousRevisions.size + pageEvents > maxIssueCandidates || snapshotBytes > maxIssueBytes)) throw issueBufferExceeded();
        };
        let after: string | undefined;
        const cursors = new Set<string>();
        for (let page = 1; ; page++) {
          const args = ["--method", "GET", "repos/" + nameWithOwner + "/" + path, "-f", "page=" + page,
            "-f", "per_page=30", "-f", "sort=updated", "-f", "direction=" + (group === "issues" ? "desc" : "asc")];
          // Prefer GitHub's updated-sort cursor when advertised. With newest first,
          // an update moves toward the front, not past unseen older rows even
          // when GitHub only offers an offset. Updates are inside the next overlap.
          if (group === "issues") args.push("-f", "state=all");
          if (wantsContext && group === "issue_comments") args.push("-H", "X-Github-Next-Global-ID: 1");
          if (since) args.push("-f", "since=" + since);
          if (after) args.push("-f", "after=" + after);
          const { value, headers }: Obj = yield () => ({ args });
          if (!Array.isArray(value)) throw new GithubError("Invalid GitHub REST page");
          const candidates = new Map<string, { root?: "Issue" | "PullRequest"; number?: number; labels?: LabelEvent[] }>();
          let pageEvents = 0;
          for (const raw of value) {
            const { node_id, body, title, number, pull_request } = required(raw);
            if (!str(node_id) || (typeof body !== "string" && body !== null)) throw new GithubError("Incomplete GitHub REST candidate");
            if (group === "issues") {
              if (!sources.includes(pull_request ? "pull_request" : "issue")) continue;
              if (!numberValid(number) || typeof title !== "string") throw new GithubError("Incomplete GitHub REST root");
              // Current membership is not historical evidence. Even unaddressed roots
              // may have matching applications that were removed before this scan.
              const { labels, unverifiable } = isReceiptLabel(handle) ? { labels: [], unverifiable: false } :
                yield* this.#labelHistory(nameWithOwner, number, handle, labelSince);
              pageEvents += labels.length;
              checkSize(pageEvents);
              if (unverifiable) rejected.add("label-history:" + node_id);
              if (addressed(body ?? "", title) || labels.length || hydratedRows.has(node_id)) candidates.set(node_id, { root: pull_request ? "PullRequest" : "Issue", number, labels });
            } else if ((body !== null && addressed(body)) || hydratedRows.has(node_id)) candidates.set(node_id, {});
          }
          if (candidates.size) {
            const { nodes }: Obj = yield () => ({ query: nodesQuery(fragments), vars: { ids: [...candidates.keys()] } });
            if (!Array.isArray(nodes) || nodes.length !== candidates.size) throw new GithubError("Incomplete GitHub candidate hydration");
            for (const [index, [rowId, candidate]] of [...candidates.entries()].entries()) {
              hydratedRows.add(rowId);
              const node = required(nodes[index]);
              if (obj(node.repository)?.id !== id) throw new GithubError("GitHub candidate repository identity mismatch");
              if (candidate.root && (node.__typename !== candidate.root || node.number !== candidate.number)) {
                throw new GithubError("GitHub root thread identity mismatch");
              }
              switch (node.__typename) {
                case "Issue": case "PullRequest": {
                  const normalized = normalize(node, node.__typename === "Issue" ? "issue" : "pull_request", node.number);
                  accept(node.id, normalized);
                  if (!normalized) break;
                  const prior = observedLabels.get(normalized.snapshot.contentId);
                  const confirmed = new Set<string>();
                  observedLabels.set(normalized.snapshot.contentId, confirmed);
                  const { snapshot } = normalized;
                  snapshotBytes += 2 * (snapshot.body.length + (snapshot.title?.length ?? 0));
                  checkSize();
                  const valid = (candidate.labels ?? []).filter(event => {
                    if (labelEndorses(event, normalized)) return true;
                    rejectedActions.add(event.id);
                    return false;
                  });
                  const actors = yield* this.#labelActors(valid, snapshot.contentId, node.__typename, id);
                  for (const event of valid) {
                    const sender = actors.get(event.id);
                    if (!sender) { rejectedActions.add(event.id); continue; }
                    const action: IncomingMessage = { ...snapshot, id: event.id, sender, triggeredAt: event.at,
                      trigger: { kind: "labeled", eventId: event.eventId, label: handle } };
                    const previous = messages.get(event.id);
                    if (previous && !sameAction(previous, action)) { rejectedActions.add(event.id); continue; }
                    confirmed.add(event.id);
                    labelProofs.set(event.id, event);
                    messages.set(event.id, action);
                  }
                  for (const actionId of prior ?? []) if (!confirmed.has(actionId)) rejectedActions.add(actionId);
                  break;
                }
                case "IssueComment": {
                  const pr = node.pullRequest === null ? null : required(node.pullRequest);
                  accept(node.id, normalize(node, pr ? "pull_request_comment" : "issue_comment", (pr ?? required(node.issue)).number));
                  break;
                }
                case "PullRequestReviewComment": accept(node.id, normalize(node, "review_comment", obj(node.pullRequest)?.number)); break;
                default: throw new GithubError("Unexpected GitHub candidate type");
              }
            }
          }
          checkSize();
          const next = nextRestPage(headers as Map<string, string>, page, cursors);
          if (wantsContext && group === "issue_comments" && since && page === 1 && !next && !clock.epoch) {
            // Single-page repository delta only. REST rows are hints, not authority.
            const prefix = "https://api.github.com/repos/" + nameWithOwner + "/issues/";
            if (value.every(row => str(row.issue_url) && row.issue_url.startsWith(prefix) && /^[1-9]\d*$/.test(row.issue_url.slice(prefix.length)))) {
              for (const action of messages.values()) if (action.snapshot && wantsContext(action)) {
                const ids = value.filter(row => row.issue_url === prefix + action.thread.number).map(row => row.node_id);
                contextHints.set(action.snapshot.rootId, { delta: { since, start: checkpointAt, ids } });
              }
            }
          }
          if (!next) break;
          after = next.after;
        }
        // REST addresses a mutable name, including pages with no hydrated candidates.
        const [owner, repoName] = nameParts(nameWithOwner);
        const final: Obj = yield () => ({ query: "query($owner:String!,$repo:String!) { repository(owner:$owner,name:$repo) { " + repositoryFields + " } }",
          vars: { owner, repo: repoName } });
        if (repoInfo(final.repository).id !== id) throw new GithubError("GitHub repository identity changed");
        if (group === "issues" && clock.epoch) {
          // Pack by unique GraphQL node IDs, including locators without actions.
          // Keep the discovery candidates fixed across final-pass rewinds.
          type Batch = { actions: IncomingMessage[]; roots: Map<string, ReactionTarget>; ids: Set<string> };
          const batches: Batch[] = [];
          const batchFor = (needed: string[]) => {
            const last = batches.at(-1);
            if (last && last.actions.length < 30 && last.ids.size + needed.filter(nodeId => !last.ids.has(nodeId)).length <= 30) return last;
            const batch: Batch = { actions: [], roots: new Map(), ids: new Set() };
            batches.push(batch);
            return batch;
          };
          const snapshot = result();
          const actionRoots = new Set<string>();
          for (const action of snapshot.messages) {
            const event = labelProofs.get(action.id);
            const needed = event ? [action.contentId, event.nodeId] : [action.contentId];
            const batch = batchFor(needed);
            batch.actions.push(action);
            batch.roots.set(action.contentId, action);
            for (const nodeId of needed) batch.ids.add(nodeId);
            actionRoots.add(action.contentId);
          }
          for (const target of snapshot.targets ?? []) {
            if (actionRoots.has(target.contentId)) continue;
            const batch = batchFor([target.contentId]);
            batch.ids.add(target.contentId);
            batch.roots.set(target.contentId, target);
          }
          // A cooldown invalidates all earlier refresh batches, but not the
          // completed discovery. If this final pass never fits in one quota
          // window, each interruption fails closed without results/checkpoint.
          let epoch = clock.epoch;
          const invalid = new Set<string>();
          for (let offset = 0; offset < batches.length; offset++) {
            // The driver calls this again when resuming the interrupted request.
            // Rewind before issuing it, so no old-epoch batch can authorize delivery.
            const { nodes }: Obj = yield () => {
              if (epoch !== clock.epoch) {
                epoch = clock.epoch;
                offset = 0;
                invalid.clear();
              }
              return { query: nodesQuery(fragments + " " + labelEventFields), vars: { ids: [...batches[offset].ids] } };
            };
            const { actions, roots, ids: batchIds } = batches[offset];
            const ids = [...batchIds];
            if (!Array.isArray(nodes) || nodes.length !== ids.length) throw new GithubError("Incomplete GitHub issue refresh");
            const fresh = new Map(ids.map((nodeId, index) => [nodeId, nodes[index]]));
            const normalizedRoots = new Map<string, ReturnType<typeof normalize>>();
            for (const [contentId, target] of roots) {
              const raw = fresh.get(contentId);
              const node = obj(raw);
              if (raw !== null && (!node || !targetRoot(node, target))) throw new GithubError("GitHub issue refresh identity mismatch");
              const normalized = node ? normalize(node, target.source, target.thread.number) : undefined;
              normalizedRoots.set(contentId, normalized);
              if (!normalized || !addressesTarget(normalized.snapshot, handle)) targets.delete(contentId);
            }
            for (const action of actions) {
              const normalized = normalizedRoots.get(action.contentId);
              const type = action.source === "issue" ? "Issue" : "PullRequest";
              const event = labelProofs.get(action.id);
              const matches = action.trigger.kind === "labeled" ? normalized && event && labelEndorses(event, normalized) &&
                action.title === normalized.snapshot.title && action.body === normalized.snapshot.body && action.url === normalized.snapshot.url &&
                this.#labelActor(fresh.get(event.nodeId), event, action.contentId, type, id)?.id === action.sender.id :
                normalized?.action && sameAction(normalized.action, action);
              if (!matches) invalid.add(action.id);
              else if (normalized) messages.set(action.id, { ...action, snapshot: normalized.snapshot.snapshot });
            }
          }
          for (const actionId of invalid) rejectedActions.add(actionId);
        }
        return group === "issues" && clock.epoch ? { ...result(), checkpointAt } : result();
      }
      return this.#drive(paused?.iterator ?? sweep.call(this), clock, signal, paused, group === "issues" ? key : undefined, scope);
    }
  }
}
