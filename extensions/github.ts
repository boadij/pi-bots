import { execFile } from "node:child_process";
import { debuglog } from "node:util";
import type { GitHubIdentity, IncomingMessage, Repository, SourceKind } from "./inbox.ts";

const childProcessDebug = debuglog("child_process");

export type ScanGroup = "issues" | "issue_comments" | "review_comments" | "reviews" | "discussions";
export interface ScanOptions {
  since?: string;
  sources: SourceKind[];
  /** Reuse the same signal for retries; abort it when the reception scope changes. */
  signal?: AbortSignal;
  candidate?: (body: string) => boolean;
}
export interface ScanResult { messages: IncomingMessage[]; rejectedEdits: number; unverifiedPublications?: number }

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
const markdownFields = "id body url createdAt publishedAt lastEditedAt editor { __typename } author { __typename ... on User { id login } }";
const inlineFields = "state pullRequestReview { submittedAt state }";
const restFields = {
  Issue: "number",
  PullRequest: "number",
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
type PageRequest = (narrow: boolean) => { query: string; vars: Record<string, string | string[]>; refresh?: true };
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

  async preflight(repo: Repository, sources: SourceKind[], signal?: AbortSignal): Promise<{ discussionsEnabled: boolean; degraded: string[] }> {
    await this.account(signal);
    const current = await this.#verify(repo, signal);
    const degraded: string[] = [];
    for (const group of Object.keys(GROUPS) as ScanGroup[]) {
      if (!GROUPS[group].some(source => sources.includes(source)) || (group === "discussions" && !current.discussionsEnabled)) continue;
      try { await this.#scan(current, group, { sources, signal }, true); }
      catch (error) {
        if (!(error instanceof GithubError) || error.retryAt !== undefined || (error.status !== 403 && error.status !== 404 && error.status !== 410)) throw error;
        degraded.push(group + " unavailable (HTTP " + error.status + ")");
      }
    }
    return { discussionsEnabled: current.discussionsEnabled, degraded };
  }

  async scan(repo: Repository, group: ScanGroup, options: ScanOptions): Promise<ScanResult> {
    const { signal, sources } = options;
    signal?.throwIfAborted();
    const key = JSON.stringify([repo.id, group]);
    const scope = JSON.stringify([repo.nameWithOwner, [...new Set(sources)].sort()]);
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
      return await this.#scan(current, group, options, false, paused, key, scope);
    } catch (error) {
      if (!(error instanceof GithubError) || error.retryAt === undefined) paused?.clear();
      throw error;
    }
  }

  async #drive(iterator: Sweep, clock: SweepClock, probe: boolean, signal?: AbortSignal, paused?: PausedSweep, key?: string, scope?: string): Promise<ScanResult> {
    let next: IteratorResult<PageRequest, ScanResult> = paused ? { done: false, value: paused.request } : iterator.next();
    let narrow = paused?.narrow ?? probe;
    while (!next.done) {
      signal?.throwIfAborted();
      const request = next.value;
      const { query, vars, refresh } = request(narrow);
      let page: Obj;
      try {
        page = await this.#graphql(query, vars, signal);
      } catch (error) {
        if (!refresh && error instanceof ResponseTooLarge && !narrow) {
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

  async #scan(current: Repository & { discussionsEnabled: boolean }, group: ScanGroup, options: ScanOptions, probe = false, paused?: PausedSweep, key?: string, scope?: string): Promise<ScanResult> {
    const { id, nameWithOwner } = current;
    const repo = { id, nameWithOwner };
    const { sources, signal, candidate, since } = options;
    const messages = new Map<string, IncomingMessage>();
    const rejected = new Set<string>();
    const unverified = new Set<string>();
    const result = (snapshot?: IncomingMessage[]): ScanResult => ({
      messages: snapshot ? snapshot.flatMap(({ id }) => messages.get(id) ?? []) : [...messages.values()], rejectedEdits: rejected.size,
      ...(unverified.size ? { unverifiedPublications: unverified.size } : {}) });
    const accept = (node: Obj, source: SourceKind, number: unknown) => {
      if (!sources.includes(source)) return;
      if (typeof node.body !== "string" || !str(node.id)) throw new GithubError("Incomplete GitHub content response");
      if (candidate && !candidate(node.body)) return;
      let published = node.publishedAt ?? node.createdAt;
      if (source === "review") {
        if (node.state === "PENDING" || node.submittedAt === null) return;
        published = node.submittedAt;
      } else if (source === "review_comment") {
        const review = obj(node.pullRequestReview);
        if (node.state === "PENDING") return;
        const submitted = review?.submittedAt;
        const explicit = node.publishedAt;
        // SUBMITTED plus the comment's own publishedAt is sufficient even if GitHub
        // cannot resolve the nullable review. Never use creation time for inline comments.
        if (node.state !== "SUBMITTED" || review?.state === "PENDING" || (!timestamp(explicit) && !timestamp(submitted))) {
          unverified.add(node.id);
          messages.delete(node.id);
          return;
        }
        published = timestamp(explicit) && (!timestamp(submitted) || Date.parse(explicit) >= Date.parse(submitted)) ? explicit : submitted;
      }
      const author = identity(node.author);
      if (!author || obj(node.author)?.__typename !== "User") return;
      if (!timestamp(published) || !str(node.url) || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
        throw new GithubError("Incomplete GitHub publication metadata");
      }
      if (node.lastEditedAt !== null || node.editor !== null) {
        rejected.add(node.id);
        messages.delete(node.id);
        return;
      }
      if (rejected.has(node.id) || unverified.has(node.id)) return;
      const kind = source === "issue" || source === "issue_comment" ? "issue" : source.startsWith("discussion") ? "discussion" : "pull_request";
      messages.set(node.id, { id: node.id, repository: repo, source, thread: { repositoryId: id, kind, number },
        author, url: node.url, body: node.body, publishedAt: published, lastEditedAt: null, editorId: null });
    };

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
            if (spec.source) {
              const previous = messages.get(node.id);
              accept(node, spec.source, number);
              const current = messages.get(node.id);
              if (current && current !== previous) observed.set(node.id, epoch);
            }
            if (spec.next && !(spec.field === "reviews" && (!timestamp(node.submittedAt) || node.state === "PENDING"))) {
              yield* walk(node.id, spec.next, number, node, epoch);
            }
          }
          if (!info.hasNextPage || probe) break;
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
          const fragment = "... on " + type + " { " + markdownFields + " " + fields + " }";
          for (let offset = 0; offset < matching.length; offset += 16) {
            const batch = matching.slice(offset, offset + 16);
            const { nodes }: Obj = yield () => ({ refresh: true,
              query: "query($ids:[ID!]!) { nodes(ids:$ids) { id __typename " + fragment + " } }",
              vars: { ids: batch.map(message => message.id) },
            });
            // Do not resume a failed refresh: that would make earlier refresh batches
            // stale again and could repeatedly extend validation without a result.
            if (!Array.isArray(nodes) || nodes.length !== batch.length) throw new GithubError("Incomplete GitHub provenance refresh");
            for (const [index, previous] of batch.entries()) {
              messages.delete(previous.id);
              if (nodes[index] === null) continue; // Removed or no longer visible.
              const node = required(nodes[index]);
              if (node.id !== previous.id) throw new GithubError("GitHub provenance refresh identity mismatch");
              if (node.__typename !== type) continue;
              const thread = source === "discussion" ? node : obj(source === "discussion_comment" ? node.discussion : node.pullRequest);
              const repository = source === "discussion_comment" ? thread?.repository : node.repository;
              if (obj(repository)?.id !== id || thread?.number !== previous.thread.number) continue;
              if (node.lastEditedAt !== null || node.editor !== null || node.body !== previous.body) {
                rejected.add(previous.id);
                continue;
              }
              accept(node, source, thread.number);
              const fresh = messages.get(previous.id);
              if (fresh && (fresh.author.id !== previous.author.id || fresh.publishedAt !== previous.publishedAt)) messages.delete(previous.id);
            }
          }
        }
        return result(snapshot);
      }
      return this.#drive(paused?.iterator ?? sweep(), clock, probe, signal, paused, key, scope);
    } else {
      const path = group === "issues" ? "issues" : group === "issue_comments" ? "issues/comments" : "pulls/comments";
      const types = REST_TYPES[group];
      const fragments = types.map(type => "... on " + type + " { " + markdownFields + " repository { id } " + restFields[type] + " }").join(" ");
      for (let page = 1; ; page++) {
        const args = ["--method", "GET", "repos/" + nameWithOwner + "/" + path, "-f", "page=" + page,
          "-f", "per_page=" + (probe ? 1 : 30), "-f", "sort=updated", "-f", "direction=asc"];
        if (group === "issues") args.push("-f", "state=all");
        if (since) args.push("-f", "since=" + since);
        const { value, headers } = await this.#api(args, signal);
        if (!Array.isArray(value)) throw new GithubError("Invalid GitHub REST page");
        const ids = new Set<string>();
        for (const row of value) {
          const { node_id, body, pull_request } = required(row);
          if (!str(node_id) || (typeof body !== "string" && body !== null)) throw new GithubError("Incomplete GitHub REST candidate");
          if (group === "issues" && !sources.includes(pull_request ? "pull_request" : "issue")) continue;
          if (typeof body === "string" && (!candidate || candidate(body))) ids.add(node_id);
        }
        if (ids.size) {
          const { nodes } = await this.#graphql("query($ids:[ID!]!) { nodes(ids:$ids) { __typename " + fragments + " } }", { ids: [...ids] }, signal);
          if (!Array.isArray(nodes) || nodes.length !== ids.size) throw new GithubError("Incomplete GitHub candidate hydration");
          for (const raw of nodes) {
            const node = required(raw);
            if (obj(node.repository)?.id !== id) throw new GithubError("GitHub candidate repository identity mismatch");
            switch (node.__typename) {
              case "Issue": accept(node, "issue", node.number); break;
              case "PullRequest": accept(node, "pull_request", node.number); break;
              case "IssueComment": {
                const pr = node.pullRequest === null ? null : required(node.pullRequest);
                accept(node, pr ? "pull_request_comment" : "issue_comment", (pr ?? required(node.issue)).number);
                break;
              }
              case "PullRequestReviewComment": accept(node, "review_comment", obj(node.pullRequest)?.number); break;
              default: throw new GithubError("Unexpected GitHub candidate type");
            }
          }
        }
        if (probe || !/;\s*rel="next"/i.test(headers.get("link") ?? "")) break;
      }
      // REST addresses a mutable name, including pages with no hydrated candidates.
      if (!probe) await this.#verify(repo, signal);
    }
    signal?.throwIfAborted();
    return result();
  }
}
