import { execFile } from "node:child_process";
import { debuglog } from "node:util";
import { containsHandle } from "./inbox.ts";
import type { GitHubIdentity, IncomingMessage, Repository, SourceKind } from "./inbox.ts";

const childProcessDebug = debuglog("child_process");

export type ScanGroup = "issues" | "issue_comments" | "review_comments" | "reviews" | "discussions";
export interface ScanOptions {
  since?: string;
  /** Inclusive historical label floor, independent of the updated-root cursor. */
  labelSince?: string;
  sources: SourceKind[];
  /** Reuse the same signal for retries; abort it when the reception scope changes. */
  signal?: AbortSignal;
  handle: string;
}
export interface ScanResult {
  messages: IncomingMessage[];
  rejectedEdits: number;
  unverifiedPublications?: number;
  /** Original discovery start of a completed, resumed issues sweep. */
  checkpointAt?: string;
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

class ResponseTooLarge extends GithubError {}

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
const inlineFields = "state pullRequestReview { submittedAt state }";
const restFields = {
  Issue: "number title issueRenames:" + renames,
  PullRequest: "number title pullRenames:" + renames,
  IssueComment: "issue { number } pullRequest { number }",
  PullRequestReviewComment: "pullRequest { number } " + inlineFields,
};

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : undefined;
function required(value: unknown): Obj {
  const result = obj(value);
  if (!result) throw new GithubError("Incomplete GitHub response");
  return result;
}
function str(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function timestamp(value: unknown): value is string { return str(value) && Number.isFinite(Date.parse(value)); }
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
function nameParts(name: string): [string, string] {
  if (!/^[\w-]+\/[\w.-]+$/.test(name) || /\/\.{1,2}$/.test(name)) throw new GithubError("Expected a GitHub owner/repository name");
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
function reviewConnections(sources: SourceKind[]): Connection {
  return { field: "pullRequests", parent: "Repository", width: 8, fields: "id number", next: {
    field: "reviews", parent: "PullRequest", width: 2, fields: sources.includes("review") ? markdownFields + " submittedAt state" : "id submittedAt state", source: "review",
    next: sources.includes("review_comment") ? {
      field: "comments", parent: "PullRequestReview", width: 2, fields: markdownFields + " " + inlineFields, source: "review_comment",
    } : undefined,
  } };
}
function discussionConnections(sources: SourceKind[]): Connection {
  return { field: "discussions", parent: "Repository", width: 8, fields: sources.includes("discussion") ? markdownFields + " number" : "id number", source: "discussion",
    next: sources.includes("discussion_comment") ? { field: "comments", parent: "Discussion", width: 2, fields: markdownFields, source: "discussion_comment",
      next: { field: "replies", parent: "DiscussionComment", width: 2, fields: markdownFields, source: "discussion_comment" },
    } : undefined,
  };
}

const refreshFields = {
  discussion: ["Discussion", "number repository { id }"],
  discussion_comment: ["DiscussionComment", "discussion { number repository { id } }"],
  review: ["PullRequestReview", "pullRequest { number } repository { id } submittedAt state"],
  review_comment: ["PullRequestReviewComment", "pullRequest { number } repository { id } " + inlineFields],
} as const;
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

export class Github {
  readonly #cwd: string;
  #paused = new Map<string, PausedSweep>();
  #token?: string;
  constructor(cwd: string) { this.#cwd = cwd; }

  async #run(args: string[], signal?: AbortSignal, pinned = true): Promise<{ stdout: string; stderr: string; failed: boolean }> {
    signal?.throwIfAborted();
    // Node logs spawn options in the parent, including inherited or pinned credentials.
    if (childProcessDebug.enabled) throw new GithubError("GitHub CLI disabled while Node child-process debug logging is enabled");
    return new Promise((resolve, reject) => {
      execFile("gh", args, {
        cwd: this.#cwd, signal, timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "", GH_PAGER: "cat", NO_COLOR: "1", GH_REPO: "",
          ...(pinned && this.#token ? { GH_TOKEN: this.#token, GITHUB_TOKEN: "" } : {}) },
      }, (error, stdout, stderr) => {
        if (signal?.aborted) reject(signal.reason);
        else if (error?.code === "ENOENT") reject(new GithubError("GitHub CLI or working directory not found"));
        else if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new ResponseTooLarge("GitHub CLI response exceeded output limit"));
        else if (error && typeof error.code !== "number") reject(new GithubError("GitHub CLI request interrupted or output exceeded limit"));
        else resolve({ stdout, stderr, failed: !!error });
      });
    });
  }

  async #activeToken(signal?: AbortSignal): Promise<string> {
    // Bypass the operation environment so this checks gh's active credential,
    // not the pinned credential being used for API requests.
    const { stdout, stderr, failed } = await this.#run(["auth", "token", "--hostname", "github.com"], signal, false);
    const token = stdout.trim();
    if (failed || !/^[!-~]+$/.test(token)) {
      const missing = failed && /no (?:oauth )?token|not logged|gh auth login/i.test(stderr);
      throw new GithubError("GitHub CLI active credential could not be obtained", missing ? 401 : undefined);
    }
    return token;
  }

  #withToken(token: string): Github {
    const operation = new Github(this.#cwd);
    operation.#token = token;
    operation.#paused = this.#paused;
    return operation;
  }

  async pin(signal?: AbortSignal): Promise<Github> {
    return this.#withToken(await this.#activeToken(signal));
  }

  async recheck(expected: GitHubIdentity, signal?: AbortSignal, onDifference?: () => void): Promise<"same" | "rotated" | "changed"> {
    const active = await this.#activeToken(signal);
    if (active === this.#token) return "same";
    onDifference?.();
    for (const sweep of this.#paused.values()) if (sweep.signal === signal) sweep.clear();
    // Account lookup is needed only if the active credential actually changed.
    const identity = await this.#withToken(active).account(signal);
    return identity.id === expected.id ? "rotated" : "changed";
  }

  async #api(args: string[], signal?: AbortSignal): Promise<{ value: unknown; headers: Map<string, string> }> {
    const { stdout, stderr, failed } = await this.#run(["api", "--hostname", "github.com", "--include", ...args], signal);
    const boundary = /\r?\n\r?\n/.exec(stdout);
    const lines = boundary ? stdout.slice(0, boundary.index).split(/\r?\n/) : [];
    const status = Number(/^HTTP\/\S+ (\d{3})\b/.exec(lines.shift() ?? "")?.[1]) || undefined;
    const headers = new Map<string, string>();
    for (const line of lines) {
      const split = line.indexOf(":");
      if (split > 0) headers.set(line.slice(0, split).toLowerCase(), line.slice(split + 1).trim());
    }
    let value: unknown;
    try { if (boundary) value = JSON.parse(stdout.slice(boundary.index + boundary[0].length)); } catch { /* reject below */ }
    const result = obj(value);
    const errors = Array.isArray(result?.errors) ? result.errors.map(obj) : [];
    const limited = status === 429 || (status === 403 && (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0")) ||
      errors.some(error => error?.type === "RATE_LIMITED") || /(?:secondary|API) rate limit/i.test(stderr);
    if (limited) throw new GithubError("GitHub rate limit reached", status && status >= 400 ? status : 429, retryTime(headers, true));
    if (status && status >= 400) throw new GithubError("GitHub API request failed (HTTP " + status + ")", status);
    if (errors.length) {
      const category = errors.every(error => error?.type === "FORBIDDEN") ? 403 : errors.every(error => error?.type === "NOT_FOUND") ? 404 : undefined;
      throw new GithubError("GitHub API returned incomplete results", category);
    }
    if (failed && /gh auth login|GH_TOKEN environment variable/i.test(stderr)) throw new GithubError("GitHub CLI is not authenticated", 401);
    if (failed || !status || value === undefined) throw new GithubError("GitHub CLI request failed or returned invalid data");
    return { value, headers };
  }

  async #graphql(query: string, vars: Record<string, string | string[]> = {}, signal?: AbortSignal): Promise<Obj> {
    const args = ["graphql", "-H", "X-Github-Next-Global-ID: 1", "-f", "query=" + query];
    for (const [key, value] of Object.entries(vars)) {
      if (Array.isArray(value)) for (const item of value) args.push("-f", key + "[]=" + item);
      else args.push("-f", key + "=" + value);
    }
    return required(required((await this.#api(args, signal)).value).data);
  }

  async account(signal?: AbortSignal): Promise<GitHubIdentity> {
    const { login } = required((await this.#api(["user"], signal)).value);
    const user = identity((await this.#graphql("query { viewer { id login } }", {}, signal)).viewer);
    if (!user || typeof login !== "string" || user.login.toLowerCase() !== login.toLowerCase()) throw new GithubError("GitHub account could not be verified", 401);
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
    if (current.id !== repo.id) throw new GithubError("GitHub repository identity changed");
    return current;
  }

  async scan(repo: Repository, group: ScanGroup, options: ScanOptions): Promise<ScanResult> {
    const { signal, sources } = options;
    signal?.throwIfAborted();
    if (!str(options.handle) || (options.since !== undefined && !timestamp(options.since)) ||
        (options.labelSince !== undefined && !timestamp(options.labelSince))) throw new GithubError("Invalid GitHub scan scope");
    const key = JSON.stringify([repo.id, group]);
    const scope = JSON.stringify([repo.nameWithOwner, options.handle, options.since, options.labelSince, [...new Set(sources)].sort()]);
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
    const { sources, signal, handle, since, labelSince = since } = options;
    const messages = new Map<string, IncomingMessage>();
    const rejected = new Set<string>();
    const unverified = new Set<string>();
    const rejectedActions = new Set<string>();
    const ambiguousRevisions = new Set<string>();
    const result = (snapshot?: IncomingMessage[]): ScanResult => ({
      messages: (snapshot ? snapshot.flatMap(({ id }) => messages.get(id) ?? []) : [...messages.values()])
        .filter(message => !rejectedActions.has(message.id) && !rejected.has(message.contentId) && !unverified.has(message.contentId)), rejectedEdits: rejected.size + rejectedActions.size + ambiguousRevisions.size,
      ...(unverified.size ? { unverifiedPublications: unverified.size } : {}) });
    const addressed = (body: string, title?: string) => containsHandle(body, handle) ||
      (title !== undefined && containsHandle(title, handle));
    const reject = (contentId: string) => { rejected.add(contentId); return undefined; };
    const normalize = (node: Obj, source: SourceKind, number: unknown) => {
      if (!sources.includes(source)) return;
      const contentId = node.id;
      if (typeof node.body !== "string" || !str(contentId)) throw new GithubError("Incomplete GitHub content response");
      const root = source === "issue" || source === "pull_request";
      if (root && typeof node.title !== "string") throw new GithubError("Incomplete GitHub title response");
      const title = root && typeof node.title === "string" ? node.title : undefined;
      if (!root && !addressed(node.body)) return;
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
          unverified.add(contentId);
          return;
        }
        published = timestamp(explicit) && (!timestamp(submitted) || Date.parse(explicit) >= Date.parse(submitted)) ? explicit : submitted;
      }
      if (!timestamp(published) || !timestamp(node.createdAt) || Date.parse(published) < Date.parse(node.createdAt) ||
          !str(node.url) || !numberValid(number)) throw new GithubError("Incomplete GitHub publication metadata");
      const publicationTime = Date.parse(published);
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
        if (editTime >= publicationTime) revision = { id: "edit:" + edit.id, sender, triggeredAt: edit.editedAt, trigger: { kind: "edited", editId: edit.id } };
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
          if (ambiguous) ambiguousRevisions.add(contentId);
        }
      }
      const kind: IncomingMessage["thread"]["kind"] = source === "issue" || source === "issue_comment" ? "issue" : source.startsWith("discussion") ? "discussion" : "pull_request";
      const snapshot = { contentId, repository: repo, source, thread: { repositoryId: id, kind, number },
        url: node.url, body: node.body, ...(title !== undefined ? { title } : {}) };
      const author = user(node.author);
      const action: IncomingMessage | undefined = revision ? { ...snapshot, ...revision } : author ? {
        ...snapshot, id: contentId, sender: author, triggeredAt: published, trigger: { kind: "published" },
      } : undefined;
      return { snapshot, action: !ambiguous && addressed(node.body, title) ? action : undefined, publicationTime,
        revisionTime };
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

    if (group === "reviews" || group === "discussions") {
      if (group === "discussions" && !current.discussionsEnabled) return { messages: [], rejectedEdits: 0 };
      const clock = paused?.clock ?? { epoch: 0 };
      const observed = new Map<string, number>();
      const tree = group === "reviews" ? reviewConnections(sources) : discussionConnections(sources);
      // Independent widths cap the ordinary query at 8 × 2 × 2 leaf objects.
      // Retry the same cursor with one object per connection on CLI output overflow.
      function* walk(parentId: string, spec: Connection, thread: unknown, initial?: Obj, epoch = 0): Generator<PageRequest, void, Obj> {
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
            const source = spec.source;
            if (source && sources.includes(source)) {
              let candidate = node;
              if (str(node.body) && addressed(node.body) && timestamp(node.lastEditedAt) && obj(node.editor) &&
                  node.state !== "PENDING" && !(source === "review" && node.submittedAt === null)) {
                // Query history only for edited candidates; the second query must
                // describe the same body, timestamp and editor as the connection.
                const [type, fields] = refreshFields[source as keyof typeof refreshFields];
                const page: Obj = yield () => ({ query: "query($id:ID!) { node(id:$id) { id __typename ... on " + type +
                  " { " + markdownFields + " " + fields + " " + edits + " } } }", vars: { id: node.id as string } });
                const fresh = obj(page.node);
                if (fresh?.id !== node.id || fresh?.__typename !== type || fresh.body !== node.body ||
                    fresh.lastEditedAt !== node.lastEditedAt || obj(fresh.editor)?.id !== obj(node.editor)?.id || !inThread(fresh, source, number)) {
                  reject(node.id);
                } else {
                  candidate = fresh;
                }
              }
              if (!rejected.has(node.id)) {
                const accepted = accept(node.id, normalize(candidate, source, number));
                if (accepted) observed.set(accepted.id, epoch);
              }
            }
            if (spec.next && !(spec.field === "reviews" && (!timestamp(node.submittedAt) || node.state === "PENDING"))) {
              yield* walk(node.id, spec.next, number, node, epoch);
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
        for (const source of Object.keys(refreshFields) as (keyof typeof refreshFields)[]) {
          const matching = stale.filter(message => message.source === source);
          const [type, fields] = refreshFields[source];
          const fragment = "... on " + type + " { " + markdownFields + " " + edits + " " + fields + " }";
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
              if (nodes[index] === null) continue; // Removed or no longer visible.
              const node = required(nodes[index]);
              if (node.id !== previous.contentId) throw new GithubError("GitHub provenance refresh identity mismatch");
              if (node.__typename !== type) continue;
              if (!inThread(node, source, previous.thread.number)) continue;
              const fresh = normalize(node, source, previous.thread.number)?.action;
              if (fresh && sameAction(previous, fresh)) messages.set(previous.id, previous);
              else if (node.lastEditedAt !== null || node.editor !== null || node.body !== previous.body) reject(previous.contentId);
            }
          }
        }
        return result(snapshot);
      }
      return this.#drive(paused?.iterator ?? sweep(), clock, signal, paused, key, scope);
    } else {
      const clock = paused?.clock ?? { epoch: 0 };
      const checkpointAt = new Date().toISOString();
      const github = this;
      const types = REST_TYPES[group];
      function* sweep(): Sweep {
        const path = group === "issues" ? "issues" : group === "issue_comments" ? "issues/comments" : "pulls/comments";
        const fragments = types.map(type => "... on " + type + " { " + markdownFields + " " + edits +
          " repository { id } " + restFields[type] + " }").join(" ");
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
              const { labels, unverifiable } = yield* github.#labelHistory(nameWithOwner, number, handle, labelSince);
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
                  const actors = yield* github.#labelActors(valid, snapshot.contentId, node.__typename, id);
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
          if (!next) break;
          after = next.after;
        }
        // REST addresses a mutable name, including pages with no hydrated candidates.
        const [owner, repoName] = nameParts(nameWithOwner);
        const final: Obj = yield () => ({ query: "query($owner:String!,$repo:String!) { repository(owner:$owner,name:$repo) { " + repositoryFields + " } }",
          vars: { owner, repo: repoName } });
        if (repoInfo(final.repository).id !== id) throw new GithubError("GitHub repository identity changed");
        if (group === "issues" && clock.epoch) {
          // Pack by unique GraphQL node IDs, not action count: labels sharing
          // a target need only one copy of that target in the query.
          const batches: { actions: IncomingMessage[]; ids: Set<string> }[] = [];
          for (const action of result().messages) {
            const event = labelProofs.get(action.id);
            const needed = event ? [action.contentId, event.nodeId] : [action.contentId];
            const last = batches.at(-1);
            const fits = last && last.actions.length < 30 && last.ids.size + needed.filter(nodeId => !last.ids.has(nodeId)).length <= 30;
            const batch = fits ? last : { actions: [], ids: new Set<string>() };
            if (!fits) batches.push(batch);
            batch.actions.push(action);
            for (const nodeId of needed) batch.ids.add(nodeId);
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
            const { actions: batch, ids: batchIds } = batches[offset];
            const ids = [...batchIds];
            if (!Array.isArray(nodes) || nodes.length !== ids.length) throw new GithubError("Incomplete GitHub issue refresh");
            const fresh = new Map(ids.map((nodeId, index) => [nodeId, nodes[index]]));
            for (const action of batch) {
              const raw = fresh.get(action.contentId);
              const node = obj(raw);
              if (raw !== null && node?.id !== action.contentId) throw new GithubError("GitHub issue refresh identity mismatch");
              const type = action.source === "issue" ? "Issue" : "PullRequest";
              const normalized = node && node.__typename === type && obj(node.repository)?.id === id &&
                node.number === action.thread.number ? normalize(node, action.source, node.number) : undefined;
              const event = labelProofs.get(action.id);
              const matches = action.trigger.kind === "labeled" ? normalized && event && labelEndorses(event, normalized) &&
                action.title === normalized.snapshot.title && action.body === normalized.snapshot.body && action.url === normalized.snapshot.url &&
                github.#labelActor(fresh.get(event.nodeId), event, action.contentId, type, id)?.id === action.sender.id :
                normalized?.action && sameAction(normalized.action, action);
              if (!matches) invalid.add(action.id);
            }
          }
          for (const actionId of invalid) rejectedActions.add(actionId);
        }
        return group === "issues" && clock.epoch ? { ...result(), checkpointAt } : result();
      }
      return this.#drive(paused?.iterator ?? sweep(), clock, signal, paused, group === "issues" ? key : undefined, scope);
    }
  }
}
