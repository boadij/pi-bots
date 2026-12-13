import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Github, GithubDestinationRejected, GithubError, GithubWriteRejected, validateReplyBody } from "../extensions/github/github.ts";

import { Inbox } from "../extensions/core/inbox.ts";
import { isGitHubRecord, type GitHubState } from "../extensions/core/model.ts";
import { GitHubContextIndex } from "../extensions/github/context.ts";
import { githubAttachmentReference, githubAttachmentReferences, githubFiles, isGitHubContext, validateGitHubRecord, validSource } from "../extensions/github/model.ts";
import type { ContextBudget } from "../extensions/github/github.ts";
import type { IncomingMessage, SourceKind, ReactionTarget } from "../extensions/github/model.ts";

interface Response {
  stdinVariables?: Record<string, string>;
  args?: string[];
  exactArgs?: string[];
  env?: Record<string, string | null>;
  value: unknown;
  status?: number;
  headers?: string[];
  plain?: boolean;
  exit?: number;
  queryParts?: string[];
  excludes?: string[];
  queryDocument?: string;
  refreshType?: string;
  overflow?: boolean;
  raw?: string;
  stderr?: string;
  token?: string;
}
async function fixtureDirectory(t: TestContext, responses: Response[]) {
  const dir = await mkdtemp(join(tmpdir(), "pi bots gh-"));
  t.after(async () => {
    try { assert.deepEqual(JSON.parse(await readFile(join(dir, "responses.json"), "utf8")), []); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  await writeFile(join(dir, "responses.json"), JSON.stringify(responses));
  await writeFile(join(dir, "gh.cjs"), [
    'const fs = require("node:fs");',
    'const queue = JSON.parse(fs.readFileSync("responses.json", "utf8"));',
    'const response = queue.shift();',
    'const args = process.argv.slice(2);',
    'if (!response || (response.exactArgs ? JSON.stringify(args) !== JSON.stringify(response.exactArgs) : !response.args?.every(arg => args.includes(arg)))) process.exit(90);',
    'if (Object.entries(response.env ?? {}).some(([key, value]) => (process.env[key] ?? null) !== value)) process.exit(97);',
    'if (response.stdinVariables) {',
    '  const { query, variables } = JSON.parse(fs.readFileSync(0, "utf8"));',
    '  if (!require("node:util").isDeepStrictEqual(variables, response.stdinVariables) || Object.values(variables).some(value => process.argv.includes(value))) process.exit(94);',
    '  if (!response.queryParts.every(part => query.includes(part)) || (variables.body && query.includes(variables.body))) process.exit(95);',
    '  const normalize = value => value.trim().replace(/\\s+/g, " ");',
    '  if (response.queryDocument && normalize(query) !== normalize(response.queryDocument)) process.exit(96);',
    '}',
    'if (response.token !== undefined && ((process.env.GH_TOKEN ?? "") !== response.token || process.argv.includes(response.token))) process.exit(93);',
    'if (!response.stdinVariables && response.queryParts && !response.queryParts.every(part => process.argv.some(arg => arg.startsWith("query=") && arg.includes(part)))) process.exit(91);',
    'if (response.excludes?.some(part => args.some(arg => arg.includes(part)))) process.exit(98);',
    'if (response.refreshType) {',
    '  const query = process.argv.find(arg => arg.startsWith("query=")) ?? "";',
    '  const types = query.split("... on ").slice(1).map(fragment => fragment.split(" ")[0]).filter(type => type !== "User");',
    '  if (types.length !== 1 || types[0] !== response.refreshType) process.exit(92);',
    '}',
    'fs.writeFileSync("responses.json", JSON.stringify(queue));',
    'if (!response.plain) console.log(["HTTP/2 " + (response.status ?? 200) + " OK", ...(response.headers ?? []), ""].join("\\r\\n"));',
    'console.log(response.raw ?? JSON.stringify(response.value));',
    'if (response.stderr) console.error(response.stderr);',
    'if (response.overflow) process.stdout.write(Buffer.alloc(33 * 1024 * 1024, 97));',
    'process.exitCode = response.exit ?? 0;',
  ].join("\n"));
  return dir;
}

async function fixture(t: TestContext, responses: Response[]) {
  return new Github(await fixtureDirectory(t, responses), [process.execPath, "gh.cjs"]);
}

const repo = { id: "R_canonical", nameWithOwner: "example/project" };
const repository = { ...repo, hasDiscussionsEnabled: true };
const gql = (data: unknown, ...args: string[]): Response => ({
  value: { data }, args: ["--hostname", "github.com", "graphql", "X-Github-Next-Global-ID: 1", ...args],
});
const verified = () => gql({ repository }, "owner=example", "repo=project");
const date = "2026-11-30T12:00:00Z";
const later = "2026-11-30T12:30:00Z";
const body = "@bot\n\n# Original \u{1f680}\r\n";
const content = (id: string, extra: Record<string, unknown> = {}) => ({
  id, body, createdAt: date, publishedAt: null, url: "https://github.com/example/project", lastEditedAt: null, editor: null,
  author: { __typename: "User", login: "sender", id: "U_sender" }, repository: { id: repo.id }, ...extra,
});
const conn = (nodes: unknown[], next?: string) => ({ nodes, pageInfo: { hasNextPage: !!next, endCursor: next ?? null } });
const rest = (path: string, page: number, ids: string[], next = false, ...args: string[]): Response => ({
  args: ["--hostname", "github.com", "--method", "GET", "repos/example/project/" + path, "page=" + page, ...args],
  value: ids.map(node_id => ({ node_id, body, ...(path === "issues" ? { title: "Issue", number: node_id === "legacy-pr" ? 3 : 2 } : {}), ...(node_id === "legacy-pr" ? { pull_request: {} } : {}) })),
  headers: next ? ['Link: <https://api.github.com/resource?page=2>; rel="next"'] : [],
});

const events = (number: number, value: unknown[] = [], page = 1, next = false): Response => ({
  ...rest("issues/" + number + "/events", page, [], next), value,
});

test("account, discovery and author use canonical GraphQL IDs", async t => {
  const gh = await fixture(t, [
    { args: ["user", "--hostname", "github.com"], value: { login: "Sender" } },
    gql({ viewer: { id: "U_sender", login: "sender" } }),
    { args: ["repo", "view", "id,nameWithOwner,url"], plain: true, value: { ...repo, id: "legacy-repo", url: "https://github.com/example/project" } },
    gql({ node: repository }, "id=legacy-repo"),
    gql({ user: { id: "U_other", login: "other" } }, "login=other"),
  ]);
  assert.deepEqual(await gh.account(), { id: "U_sender", login: "sender" });
  assert.deepEqual(await gh.discover(), repo);
  assert.deepEqual(await gh.author("other"), { id: "U_other", login: "other" });
});

test("REST pages hydrate issue, PR and timeline comments with exact Markdown", async t => {
  const gh = await fixture(t, [verified(),
    rest("issues", 1, ["legacy-issue"], true, "state=all", "since=" + date),
    events(2), gql({ nodes: [content("I_new", { __typename: "Issue", number: 2, title: "Issue", issueRenames: conn([]) })] }, "ids[]=legacy-issue"),
    rest("issues", 2, ["legacy-pr"], false, "state=all"),
    events(3), gql({ nodes: [content("PR_new", { __typename: "PullRequest", number: 3, title: "PR", pullRenames: conn([]) })] }, "ids[]=legacy-pr"), verified(),
    verified(), rest("issues/comments", 1, ["legacy-comment", "legacy-pr-comment"]),
    gql({ nodes: [content("IC_new", { __typename: "IssueComment", issue: { number: 2 }, pullRequest: null }),
      content("PRC_new", { __typename: "IssueComment", issue: { number: 3 }, pullRequest: { number: 3 } })] }, "ids[]=legacy-comment", "ids[]=legacy-pr-comment"), verified(),
  ]);
  const a = await gh.scan(repo, "issues", { handle: "@bot", since: date, sources: ["issue", "pull_request"] });
  const b = await gh.scan(repo, "issue_comments", { handle: "@bot", sources: ["issue_comment", "pull_request_comment"] });
  assert.deepEqual([...a.messages, ...b.messages].map(m => [m.id, m.source, m.thread, m.body, m.sender.id]), [
    ["I_new", "issue", { repositoryId: repo.id, kind: "issue", number: 2 }, body, "U_sender"],
    ["PR_new", "pull_request", { repositoryId: repo.id, kind: "pull_request", number: 3 }, body, "U_sender"],
    ["IC_new", "issue_comment", { repositoryId: repo.id, kind: "issue", number: 2 }, body, "U_sender"],
    ["PRC_new", "pull_request_comment", { repositoryId: repo.id, kind: "pull_request", number: 3 }, body, "U_sender"],
  ]);
});

test("rejects edited and unverifiable candidates and ignores non-user authors", async t => {
  const base = { __typename: "Issue", number: 2, title: "Issue", issueRenames: conn([]) };
  const gh = await fixture(t, [verified(), rest("issues", 1, ["a", "b", "c", "d"]), events(2), events(2), events(2), events(2), gql({ nodes: [
    content("a", { ...base, lastEditedAt: later }), content("b", { ...base, lastEditedAt: undefined }),
    content("c", { ...base, editor: undefined }), content("d", { ...base, author: { __typename: "Bot", id: "B", login: "sender" } }),
  ] }), verified()]);
  assert.deepEqual(await gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] }), { messages: [], rejectedEdits: 3,
    targets: [{ contentId: "d", repository: repo, source: "issue", thread: { repositoryId: repo.id, kind: "issue", number: 2 } }] });
});

test("review sweep paginates old PRs and reviews, admits delayed inline publication, and excludes pending content", async t => {
  const submitted = { state: "COMMENTED", submittedAt: later };
  const inline = content("line", { state: "SUBMITTED", pullRequestReview: submitted });
  const gh = await fixture(t, [verified(), gql({ node: { id: repo.id, pullRequests: conn([
    { id: "PR_old", number: 10, reviews: conn([content("pending-review", { state: "PENDING", submittedAt: null })], "review-cursor") },
  ], "pr-cursor") } }, "id=" + repo.id),
  gql({ node: { id: "PR_old", reviews: conn([content("review", { ...submitted, comments: conn([
    content("pending-line", { state: "PENDING", pullRequestReview: submitted }),
  ], "line-cursor") })]) } }, "after=review-cursor", "id=PR_old"),
  gql({ node: { id: "review", comments: conn([inline]) } }, "after=line-cursor", "id=review"),
  gql({ node: { id: repo.id, pullRequests: conn([]) } }, "after=pr-cursor"),
  verified(), rest("pulls/comments", 1, ["legacy-line"]), gql({ nodes: [
    { ...inline, __typename: "PullRequestReviewComment", pullRequest: { number: 10 } },
  ] }), verified()]);
  const result = await gh.scan(repo, "reviews", { handle: "@bot", sources: ["review", "review_comment"] });
  assert.deepEqual(result.messages.map(m => [m.id, m.source, m.thread.number, m.triggeredAt]), [
    ["review", "review", 10, later], ["line", "review_comment", 10, later],
  ]);
  assert.deepEqual((await gh.scan(repo, "review_comments", { handle: "@bot", sources: ["review_comment"] })).messages, [result.messages[1]]);
});

test("discussion and nested pages preserve the reply's own author and thread", async t => {
  const gh = await fixture(t, [verified(), gql({ node: { id: repo.id, discussions: conn([
    content("topic", { number: 8, comments: conn([content("comment", { replies: conn([], "reply-cursor") })], "comment-cursor") }),
  ], "discussion-cursor") } }),
  gql({ node: { id: "comment", replies: conn([content("reply", { author: { __typename: "User", login: "other", id: "U_other" } })]) } }, "after=reply-cursor"),
  gql({ node: { id: "topic", comments: conn([]) } }, "after=comment-cursor"),
  gql({ node: { id: repo.id, discussions: conn([]) } }, "after=discussion-cursor"),
  ]);
  const result = await gh.scan(repo, "discussions", { handle: "@bot", sources: ["discussion", "discussion_comment"] });
  assert.deepEqual(result.messages.map(m => [m.source, m.id, m.sender.id, m.thread.number]), [
    ["discussion", "topic", "U_sender", 8], ["discussion_comment", "comment", "U_sender", 8], ["discussion_comment", "reply", "U_other", 8],
  ]);
});

test("rejects partial GraphQL and REST scans; respects retry-after and sanitizes errors", async t => {
  const gh = await fixture(t, [verified(), rest("issues", 1, ["one"], true), events(2),
    gql({ nodes: [content("one", { number: 2, __typename: "Issue", title: "Issue", issueRenames: conn([]) })] }),
    { args: ["page=2"], value: { message: "private-token" }, headers: ["Retry-After: 30"], status: 429, exit: 1 },
    verified(), { ...gql({ node: { id: repo.id, discussions: conn([]) } }), value: { data: {}, errors: [{ message: "private-body" }] } },
  ]);
  const start = Date.now();
  await assert.rejects(gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] }), (e: unknown) =>
    e instanceof GithubError && e.status === 429 && (e.retryAt ?? 0) >= start + 30_000 && !e.message.includes("private"));
  await assert.rejects(gh.scan(repo, "discussions", { handle: "@bot", sources: ["discussion"] }), /incomplete results/i);
});

test("rejects a repository name rebound to a different ID and foreign hydrated content", async t => {
  const gh = await fixture(t, [gql({ repository: { ...repository, id: "different" } }),
    verified(), rest("issues", 1, ["wrong-repo"]), events(2), gql({ nodes: [content("wrong", { __typename: "Issue", repository: { id: "different" } })] }),
  ]);
  await assert.rejects(gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] }), /repository identity changed/i);
  await assert.rejects(gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] }), /candidate repository identity mismatch/i);
});

test("stalled nested cursors and aborted scans cannot return successful empty results", async t => {
  const stalled = { node: { id: repo.id, discussions: conn([], "same-cursor") } };
  const gh = await fixture(t, [verified(), gql(stalled), gql(stalled, "after=same-cursor")]);
  await assert.rejects(gh.scan(repo, "discussions", { handle: "@bot", sources: ["discussion"] }), /cursor did not advance/i);
  const signal = AbortSignal.abort(new Error("session stopped"));
  await assert.rejects(gh.scan(repo, "discussions", { handle: "@bot", sources: ["discussion"], signal }), /session stopped/i);
});

test("nested queries bound parent and child widths and retry oversized output from the same cursor", async t => {
  const gh = await fixture(t, [verified(), {
    ...gql({ node: { id: repo.id, discussions: conn([content("first", { number: 1, comments: conn([]) })], "root-next") } }),
    queryParts: ["discussions(first:8)", "comments(first:2)", "replies(first:2)"],
  }, {
    ...gql({}, "after=root-next"), queryParts: ["discussions(first:8, after:$after)"], overflow: true,
  }, {
    ...gql({ node: { id: repo.id, discussions: conn([content("second", { number: 2, comments: conn([]) })]) } }, "after=root-next"),
    queryParts: ["discussions(first:1, after:$after)", "comments(first:1)", "replies(first:1)"],
  }]);
  const result = await gh.scan(repo, "discussions", { handle: "@bot", sources: ["discussion", "discussion_comment"] });
  assert.deepEqual(result.messages.map(m => m.id), ["first", "second"]);
});

const limited = (...args: string[]): Response => ({ args, value: {}, status: 429, headers: ["Retry-After: 3600"], exit: 1 });
const initialDiscussion = () => gql({ node: { id: repo.id, discussions: conn([
  content("topic", { number: 3, comments: conn([content("first", { replies: conn([]) })], "comments-next") }),
]) } }, "id=" + repo.id);
const refreshedTopic = (id = "topic") => content(id, { __typename: "Discussion", number: 3 });
const refreshedComment = (id: string, extra: Record<string, unknown> = {}) => content(id, {
  __typename: "DiscussionComment", discussion: { number: 3, repository: { id: repo.id } }, ...extra,
});
const refresh = (refreshType: string, nodes: unknown[], ...ids: string[]): Response => ({
  ...gql({ nodes }, ...ids.map(id => "ids[]=" + id)), refreshType,
});

test("nested rate limit yields immediately, retains completed pages privately, and retries the interrupted cursor", { timeout: 5000 }, async t => {
  const gh = await fixture(t, [verified(), initialDiscussion(), limited("id=topic", "after=comments-next"),
    verified(), gql({ node: { id: "topic", comments: conn([content("second", { replies: conn([]) })]) } }, "id=topic", "after=comments-next"),
    refresh("Discussion", [refreshedTopic()], "topic"), refresh("DiscussionComment", [refreshedComment("first")], "first"),
  ]);
  const signal = new AbortController().signal;
  const options = () => ({ handle: "@bot", signal, sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[] });
  await assert.rejects(gh.scan(repo, "discussions", options()), (e: unknown) => e instanceof GithubError && e.status === 429 && e.retryAt !== undefined);
  assert.deepEqual((await gh.scan(repo, "discussions", options())).messages.map(m => m.id), ["topic", "first", "second"]);
});

test("resumed sweep excludes edits, deletions and mismatches, including pre-cooldown buffered siblings", async t => {
  const root = gql({ node: { id: repo.id, discussions: conn([
    content("topic", { number: 3, comments: conn([
      content("edited", { replies: conn([], "reply-next") }),
      content("deleted", { replies: conn([]) }),
      content("moved", { replies: conn([]) }),
    ]) }),
  ]) } });
  const gh = await fixture(t, [verified(), root, limited("after=reply-next"), verified(),
    gql({ node: { id: "edited", replies: conn([content("fresh")]) } }, "after=reply-next"),
    refresh("Discussion", [refreshedTopic()], "topic"),
    refresh("DiscussionComment", [refreshedComment("edited", { body: "handle removed", lastEditedAt: later }), null,
      refreshedComment("moved", { discussion: { number: 4, repository: { id: repo.id } } }),
    ], "edited", "deleted", "moved"),
  ]);
  const options = { handle: "@bot", signal: new AbortController().signal,
    sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[] };
  await assert.rejects(gh.scan(repo, "discussions", options), GithubError);
  const result = await gh.scan(repo, "discussions", options);
  assert.deepEqual(result.messages.map(m => m.id), ["topic", "fresh"]);
  assert.equal(result.rejectedEdits, 1);
});

test("partial provenance refresh rejects the whole scan rather than resuming refresh batches", async t => {
  const gh = await fixture(t, [verified(), initialDiscussion(), limited("after=comments-next"), verified(),
    gql({ node: { id: "topic", comments: conn([]) } }, "after=comments-next"),
    refresh("Discussion", [refreshedTopic()], "topic"),
    { ...refresh("DiscussionComment", [null], "first"), value: { data: { nodes: [null] }, errors: [{ message: "partial" }] } },
    verified(), gql({ node: { id: repo.id, discussions: conn([]) } }, "id=" + repo.id),
  ]);
  const options = { handle: "@bot", signal: new AbortController().signal, sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[] };
  await assert.rejects(gh.scan(repo, "discussions", options), GithubError);
  await assert.rejects(gh.scan(repo, "discussions", options), /incomplete results/i);
  assert.deepEqual((await gh.scan(repo, "discussions", options)).messages, []);
});

test("review refresh separates concrete types with incompatible GraphQL state enums", async t => {
  const submitted = { state: "COMMENTED", submittedAt: later };
  const summary = content("summary", { ...submitted, __typename: "PullRequestReview", pullRequest: { number: 10 } });
  const inline = content("inline", { state: "SUBMITTED", pullRequestReview: submitted,
    __typename: "PullRequestReviewComment", pullRequest: { number: 10 } });
  const gh = await fixture(t, [verified(), gql({ node: { id: repo.id, pullRequests: conn([
    { id: "pr", number: 10, reviews: conn([{ ...summary, comments: conn([inline], "inline-next") }]) },
  ]) } }), limited("id=summary", "after=inline-next"), verified(),
  gql({ node: { id: "summary", comments: conn([]) } }, "id=summary", "after=inline-next"),
  { ...refresh("PullRequestReview", [summary], "summary"), queryParts: ["submittedAt state"] },
  { ...refresh("PullRequestReviewComment", [inline], "inline"), queryParts: ["state pullRequestReview { submittedAt state }"] },
  ]);
  const options = { handle: "@bot", signal: new AbortController().signal, sources: ["review", "review_comment"] as ("review" | "review_comment")[] };
  await assert.rejects(gh.scan(repo, "reviews", options), GithubError);
  assert.deepEqual((await gh.scan(repo, "reviews", options)).messages.map(message => message.id), ["summary", "inline"]);
});

test("nested retry progress is discarded on scope change or poll abort", async t => {
  const empty = gql({ node: { id: repo.id, discussions: conn([]) } }, "id=" + repo.id);
  const gh = await fixture(t, [verified(), initialDiscussion(), limited("after=comments-next"), verified(), empty,
    verified(), initialDiscussion(), limited("after=comments-next"), verified(), empty,
  ]);
  const controller = new AbortController();
  const options = { handle: "@bot", signal: controller.signal, sources: ["discussion_comment"] as "discussion_comment"[] };
  await assert.rejects(gh.scan(repo, "discussions", options), GithubError);
  assert.deepEqual((await gh.scan(repo, "discussions", { ...options, handle: "@other" })).messages, []);
  await assert.rejects(gh.scan(repo, "discussions", options), GithubError);
  controller.abort(new Error("poll stopped"));
  await assert.rejects(gh.scan(repo, "discussions", options), /poll stopped/);
  assert.deepEqual((await gh.scan(repo, "discussions", { ...options, signal: new AbortController().signal })).messages, []);
});

test("only authoritative publication admits null-parent inline comments; ambiguous matching content is diagnosed", async t => {
  const entries = [
    content("explicit", { state: "SUBMITTED", pullRequestReview: null, publishedAt: later }),
    content("ambiguous", { state: "SUBMITTED", pullRequestReview: null }),
    content("pending", { state: "PENDING", pullRequestReview: null }),
    content("unmatched", { state: "SUBMITTED", pullRequestReview: null, body: "not a match" }),
    content("contradictory", { state: "SUBMITTED", pullRequestReview: { state: "PENDING", submittedAt: null }, publishedAt: later }),
  ];
  const gh = await fixture(t, [verified(), rest("pulls/comments", 1, entries.map(e => e.id)), gql({ nodes: entries.map(entry => ({
    ...entry, __typename: "PullRequestReviewComment", pullRequest: { number: 20 },
  })) }), verified()]);
  const result = await gh.scan(repo, "review_comments", { handle: "@bot", sources: ["review_comment"] });
  assert.deepEqual(result.messages.map(m => [m.id, m.triggeredAt]), [["explicit", later]]);
  assert.equal(result.unverifiedPublications, 2);
  assert.equal(result.rejectedEdits, 0);
});

test("pinned requests use only the operation token and recheck observes independent active credentials", async t => {
  const ambient = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "synthetic-ambient";
  t.after(() => { if (ambient === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = ambient; });
  const token = (raw: string): Response => ({ exactArgs: ["auth", "token", "--hostname", "github.com"], token: "synthetic-ambient", value: null, plain: true, raw });
  const who = { id: "U_sender", login: "sender" };
  const gh = await fixture(t, [
    token("synthetic-A"), { args: ["user"], token: "synthetic-A", value: { login: who.login } },
    { ...gql({ viewer: who }), token: "synthetic-A" },
    { ...verified(), token: "synthetic-A" }, { ...rest("issues", 1, []), token: "synthetic-A" }, { ...verified(), token: "synthetic-A" },
    token("synthetic-A"), token("synthetic-B"),
    { args: ["user"], token: "synthetic-B", value: { login: "other" } },
    { ...gql({ viewer: { id: "U_other", login: "other" } }), token: "synthetic-B" },
    { ...token("synthetic-secret"), exit: 1, stderr: "synthetic-secret" },
  ]);
  const op = await gh.pin();
  assert.deepEqual(await op.account(), who);
  await op.scan(repo, "issues", { handle: "@bot", sources: ["issue"] });
  assert.equal(await op.recheck(who), "same");
  let fenced = false;
  assert.equal(await op.recheck(who, undefined, () => { fenced = true; }), "changed");
  assert.equal(fenced, true);
  assert.equal(process.env.GH_TOKEN, "synthetic-ambient");
  await assert.rejects(gh.pin(), { message: "GitHub CLI active credential could not be obtained" });
});

function ambientCredentials(t: TestContext) {
  const env = { GH_TOKEN: "synthetic-ambient-gh", GITHUB_TOKEN: "synthetic-ambient-github", GH_DEBUG: "api" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  return env;
}

const storedEnv = { GH_TOKEN: null, GITHUB_TOKEN: null, GH_DEBUG: "" };

test("account discovery uses structured status without exposing ambient credentials or raw CLI output", async t => {
  const ambient = ambientCredentials(t);
  const status = (value: unknown): Response => ({ exactArgs: ["auth", "status", "--hostname", "github.com", "--json", "hosts", "--jq",
    '(.hosts["github.com"] // []) | map({login, state, active})'], env: storedEnv, value, plain: true });
  const accounts = [{ login: "bot-42", state: "success", active: true }, { login: "other", state: "error", active: false }];
  const gh = await fixture(t, [status(accounts), status([]), status([{ login: "not a login", state: "success", active: true }]),
    status([{ login: "other", state: "error", active: "false" }]), { ...status(null), raw: "synthetic-secret" },
    { ...status(null), exit: 1, stderr: "unknown flag: --json\nsynthetic-secret" }]);
  assert.deepEqual(await gh.listAccounts(), accounts);
  assert.deepEqual(await gh.listAccounts(), []);
  for (let i = 0; i < 3; i++) await assert.rejects(gh.listAccounts(), /returned invalid account status/);
  await assert.rejects(gh.listAccounts(), { message: "Could not list stored GitHub accounts; use a GitHub CLI version that supports gh auth status --json hosts" });
  for (const [key, value] of Object.entries(ambient)) assert.equal(process.env[key], value);
});

test("named pins and rechecks use the same stored locator independently of active credentials", async t => {
  ambientCredentials(t);
  const token = (raw: string): Response => ({ exactArgs: ["auth", "token", "--hostname", "github.com", "--user", "Bot-42"],
    env: storedEnv, value: null, plain: true, raw });
  const who = { id: "U_selected", login: "bot-42" };
  const account = (credential: string, value: typeof who): Response[] => {
    const env = { GH_TOKEN: credential, GITHUB_TOKEN: "", GH_DEBUG: "" };
    return [{ args: ["user"], env, value: { login: value.login } }, { ...gql({ viewer: value }), env }];
  };
  const gh = await fixture(t, [token("selected-A"), ...account("selected-A", who), token("selected-A"),
    token("selected-B"), ...account("selected-B", who),
    token("selected-C"), ...account("selected-C", { ...who, id: "U_reassigned" }),
    { ...token("synthetic-secret"), exit: 1, stderr: "no oauth token found for github.com account synthetic-secret" },
    token("wrong"), ...account("wrong", { ...who, login: "other" }), token("invalid token")]);
  const op = await gh.pin(undefined, "Bot-42");
  assert.deepEqual(await op.account(), who);
  // The fake CLI requires --user on every lookup, even after ambient inputs change.
  process.env.GH_TOKEN = "different-ambient-account";
  let fences = 0;
  const recheck = () => op.recheck(who, undefined, () => { fences++; });
  assert.equal(await recheck(), "same");
  assert.equal(await recheck(), "rotated");
  assert.equal(await recheck(), "changed");
  assert.equal(fences, 2);
  await assert.rejects(recheck(), { message: "GitHub CLI stored account credential could not be obtained", status: 401 });
  await assert.rejects((await gh.pin(undefined, "Bot-42")).account(), { message: "GitHub credential does not match the selected stored account login", status: 401 });
  await assert.rejects(gh.pin(undefined, "Bot-42"), { status: 401 });
  await assert.rejects(gh.pin(undefined, "--user"), /Invalid stored GitHub account login/);
});

test("child-process debug logging refuses gh before spawn without disclosing credentials", async t => {
  const token = "synthetic-child-debug-token";
  const viewer = { id: "U_sender", login: "sender" };
  const cwd = await fixtureDirectory(t, [
    { args: ["auth", "token"], value: null, plain: true, raw: token },
    { args: ["user"], value: viewer, token },
    { ...gql({ viewer }), token },
  ]);
  const script = [
    "import { Github, GithubError, GithubWriteRejected, validateReplyBody } from " + JSON.stringify(new URL("../extensions/github/github.ts", import.meta.url).href),
    "try { console.log((await (await new Github(process.argv[1], [process.execPath, 'gh.cjs']).pin()).account()).id); }",
    "catch (error) { console.error(error instanceof GithubError ? error.message : 'Unexpected error'); process.exitCode = 1; }",
  ].join(String.fromCharCode(10));
  for (const mode of ["CHILD_PROCESS", "http,child_*"]) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, cwd], {
      encoding: "utf8", env: { ...process.env, NODE_DEBUG: mode, GH_TOKEN: token },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(token), false, "stderr must not contain the synthetic credential");
    assert.equal(result.stderr.trim(), "GitHub CLI disabled while Node child-process debug logging is enabled");
  }
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, cwd], {
    encoding: "utf8", env: { ...process.env, NODE_DEBUG: "http" },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), viewer.id);
  assert.equal(result.stderr, "");
});

test("a nested cursor cannot resume under a different pinned credential on the same signal", async t => {
  const token = (raw: string): Response => ({ args: ["auth", "token"], value: null, plain: true, raw });
  const gh = await fixture(t, [
    token("synthetic-A"), { ...verified(), token: "synthetic-A" }, { ...initialDiscussion(), token: "synthetic-A" },
    { ...limited("after=comments-next"), token: "synthetic-A" },
    token("synthetic-B"), { ...verified(), token: "synthetic-B" },
    { ...gql({ node: { id: repo.id, discussions: conn([]) } }, "id=" + repo.id), token: "synthetic-B" },
  ]);
  const options = { handle: "@bot", signal: new AbortController().signal, sources: ["discussion", "discussion_comment"] as const };
  const scanOptions = { ...options, sources: [...options.sources] };
  await assert.rejects((await gh.pin()).scan(repo, "discussions", scanOptions), (e: unknown) => e instanceof GithubError && e.status === 429);
  assert.deepEqual((await (await gh.pin()).scan(repo, "discussions", scanOptions)).messages, []);
});

const editor = { __typename: "User", login: "editor", id: "U_editor" };
const labeler = { __typename: "User", login: "labeler", id: "U_labeler" };
const edited = (id: string, at = later, extra: Record<string, unknown> = {}) => ({
  lastEditedAt: at, editor, userContentEdits: { nodes: [{ id, editedAt: at, deletedAt: null, editor, ...extra }] },
});
const renamed = (id: string, title: string, createdAt = later, actor = editor) => ({
  nodes: [{ id, currentTitle: title, createdAt, actor }],
});
const root = (number: number, extra: Record<string, unknown> = {}) =>
  ({ ...content("I_" + number), __typename: "Issue", number, title: "Issue", issueRenames: { nodes: [] }, ...extra });
const roots = (...nodes: ReturnType<typeof root>[]): Response => ({
  ...rest("issues", 1, []), value: nodes.map(node => ({ node_id: node.id, number: node.number, title: node.title,
    body: node.body === "" ? null : node.body, labels: [], ...(node.__typename === "PullRequest" ? { pull_request: {} } : {}) })),
});
const labeled = (id: number, at: string, name = "@bot", type = "User") => ({
  id, node_id: "LE_" + id, event: "labeled", created_at: at, label: { name, color: "ededed" },
  actor: { id: 36, node_id: "legacy-labeler", type },
});
const newest = "2026-11-30T12:45:00Z";
const labelNode = (target: ReturnType<typeof root>, event: ReturnType<typeof labeled>) => ({
  __typename: "LabeledEvent", id: "LE_canonical_" + event.id,
  labelAt: event.created_at, actor: { ...labeler, databaseId: event.actor.id },
  labelable: { __typename: target.__typename, id: target.id, repository: target.repository },
});
const labelNodes = (target: ReturnType<typeof root>, ...events: ReturnType<typeof labeled>[]) => ({
  ...gql({ nodes: events.map(event => labelNode(target, event)) }, ...events.map(event => "ids[]=" + event.node_id)),
  queryParts: ["... on LabeledEvent", "labelable", "databaseId"],
});

test("root snapshots select latest ordered change, support empty bodies and reject ambiguous title/body saves", async t => {
  const title = "please @bot review";
  const nodes = [
    root(1, { title, body: "" }),
    root(2, { title, body: "", issueRenames: renamed("R2", title) }),
    root(3, { title, issueRenames: renamed("R3", title), ...edited("E3", newest) }),
    root(4, { title, issueRenames: renamed("R4", title, newest), ...edited("E4") }),
    root(5, { title, issueRenames: renamed("R5", title), ...edited("E5") }),
    root(6, { title, issueRenames: renamed("R6", title, later, labeler), ...edited("E6") }),
    root(7, { title, issueRenames: renamed("R7", "stale title") }),
    root(8, { title, __typename: "PullRequest", pullRenames: renamed("R8", title), body: "" }),
  ];
  const laterLabel = labeled(5, newest);
  const gh = await fixture(t, [verified(), roots(...nodes), ...nodes.map(node =>
    events(node.number, node.number === 5 ? [labeled(4, later), laterLabel] : [])),
    { ...gql({ nodes }), queryParts: ["userContentEdits(first:1)", "issueRenames:timelineItems(last:1", "pullRenames:timelineItems(last:1"] },
    labelNodes(nodes[4], laterLabel), verified()]);
  const result = await gh.scan(repo, "issues", { handle: "@bot", sources: ["issue", "pull_request"] });
  assert.deepEqual(result.messages.map(m => [m.id, m.sender.id, m.title, m.body, m.trigger.kind]), [
    ["I_1", "U_sender", title, "", "published"], ["rename:R2", editor.id, title, "", "renamed"],
    ["edit:E3", editor.id, title, body, "edited"], ["rename:R4", editor.id, title, body, "renamed"],
    ["label:5", labeler.id, title, body, "labeled"], ["rename:R8", editor.id, title, "", "renamed"],
  ]);
  assert.equal(result.rejectedEdits, 4);
});

test("complete REST event history discovers historical exact labels without current membership", async t => {
  const left = root(8, { body: "" });
  const changed = root(9, { body: "new body", ...edited("E9") });
  const simultaneous = root(10, { body: "no mention", issueRenames: renamed("R10", "Issue") });
  const independentlyAddressed = root(11);
  const gh = await fixture(t, [verified(), roots(left, changed, simultaneous, independentlyAddressed),
    events(8, [labeled(1, date), labeled(2, later), { ...labeled(3, later), event: "unlabeled" }, labeled(4, later, "@Bot")], 1, true),
    events(8, [labeled(5, newest), labeled(6, newest, "@bot", "Bot")], 2),
    events(9, [labeled(7, "2026-11-30T12:15:00Z"), labeled(8, later), labeled(9, newest)]),
    events(10, [labeled(10, later)]), events(11, [labeled(11, later)]),
    gql({ nodes: [left, changed, simultaneous, independentlyAddressed] }),
    labelNodes(left, labeled(2, later), labeled(5, newest)), labelNodes(changed, labeled(9, newest)),
    labelNodes(independentlyAddressed, labeled(11, later)), verified(),
  ]);
  const result = await gh.scan(repo, "issues", { since: "2026-11-30T12:10:00Z", handle: "@bot", sources: ["issue"] });
  assert.equal(result.rejectedEdits, 4); // Bot, newer body, equal-second body edit, equal-second rename.
  assert.deepEqual(result.messages.map(m => [m.id, m.contentId, m.trigger, m.sender.id, m.body]), [
    ["label:2", "I_8", { kind: "labeled", eventId: "2", label: "@bot" }, labeler.id, ""],
    ["label:5", "I_8", { kind: "labeled", eventId: "5", label: "@bot" }, labeler.id, ""],
    ["label:9", "I_9", { kind: "labeled", eventId: "9", label: "@bot" }, labeler.id, "new body"],
    ["I_11", "I_11", { kind: "published" }, "U_sender", body],
    ["label:11", "I_11", { kind: "labeled", eventId: "11", label: "@bot" }, labeler.id, body],
  ]);
});

test("interrupted event pagination cannot produce a partial successful scan", async t => {
  const node = root(5, { body: "no mention" });
  const gh = await fixture(t, [verified(), roots(node), events(5, [labeled(2, later)], 1, true),
    limited("repos/example/project/issues/5/events", "page=2"),
    verified(), roots(node), events(5, [labeled(2, later)], 1, true), events(5, [labeled(3, newest)], 2),
    gql({ nodes: [node] }), labelNodes(node, labeled(2, later), labeled(3, newest)), verified(),
  ]);
  const options = { handle: "@bot", sources: ["issue"] as "issue"[] };
  await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
  assert.deepEqual((await gh.scan(repo, "issues", options)).messages.map(m => m.id), ["label:2", "label:3"]);
});

test("latest comment edit IDs survive identical text and deleted or conflicting evidence fails closed", async t => {
  const comment = (id: string, extra: Record<string, unknown>) => content(id, { __typename: "IssueComment", issue: { number: 2 }, pullRequest: null, ...extra });
  const original = comment("C", {});
  const entries = [comment("C", edited("E1", date)), comment("deleted", edited("ED", later, { deletedAt: newest })),
    comment("mismatch", { ...edited("EM"), editor: labeler }), comment("stale", { ...edited("ES"), lastEditedAt: newest })];
  const gh = await fixture(t, [verified(), rest("issues/comments", 1, ["C"]), gql({ nodes: [original] }), verified(),
    verified(), rest("issues/comments", 1, entries.map(n => n.id)), gql({ nodes: entries }), verified(),
    verified(), rest("issues/comments", 1, ["C"]), gql({ nodes: [comment("C", edited("E2", date))] }), verified(),
  ]);
  const options = { handle: "@bot", sources: ["issue_comment"] as "issue_comment"[] };
  assert.equal((await gh.scan(repo, "issue_comments", options)).messages[0].id, "C");
  const r = await gh.scan(repo, "issue_comments", options);
  assert.deepEqual(r.messages.map(m => [m.id, m.sender.id, m.triggeredAt]), [["edit:E1", editor.id, date]]);
  assert.equal(r.rejectedEdits, 3);
  assert.equal((await gh.scan(repo, "issue_comments", options)).messages[0].id, "edit:E2");
});

test("edited inline comment resolves to the same action via REST and nested scans", async t => {
  const submitted = { state: "COMMENTED", submittedAt: later };
  const line = content("line", { __typename: "PullRequestReviewComment", state: "SUBMITTED", publishedAt: later,
    pullRequest: { number: 10 }, pullRequestReview: submitted, ...edited("E_line", newest) });
  const summary = content("review", { ...submitted, comments: conn([line]) });
  const gh = await fixture(t, [verified(), rest("pulls/comments", 1, ["legacy-line"]), gql({ nodes: [line] }), verified(),
    verified(), gql({ node: { id: repo.id, pullRequests: conn([{ id: "P", number: 10, reviews: conn([summary]) }]) } }),
    { ...gql({ node: line }, "id=line"), queryParts: ["userContentEdits(first:1)"] },
  ]);
  const options = { handle: "@bot", sources: ["review_comment"] as "review_comment"[] };
  const restMessages = (await gh.scan(repo, "review_comments", options)).messages;
  assert.equal(restMessages[0].id, "edit:E_line");
  assert.deepEqual((await gh.scan(repo, "reviews", options)).messages, restMessages);
});

test("Discussion title-only edits do not address; retry refresh uses content ID and drops an obsolete edit", async t => {
  const topic = content("topic", { number: 3, title: "@bot", body: "no mention" });
  const old = refreshedComment("C", { ...edited("E1"), replies: conn([], "more") });
  const fresh = refreshedComment("C", { ...edited("E2") });
  const gh = await fixture(t, [verified(), gql({ node: { id: repo.id, discussions: conn([{ ...topic, comments: conn([old]) }]) } }),
    gql({ node: old }, "id=C"), limited("id=C", "after=more"), verified(),
    gql({ node: { id: "C", replies: conn([]) } }, "id=C", "after=more"),
    refresh("DiscussionComment", [fresh], "C"),
  ]);
  const options = { handle: "@bot", signal: new AbortController().signal,
    sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[] };
  await assert.rejects(gh.scan(repo, "discussions", options), GithubError);
  const result = await gh.scan(repo, "discussions", options);
  assert.deepEqual(result.messages, []);
  assert.equal(result.rejectedEdits, 1);
});

test("review edits before submission address once as publication; equal-second edits are ambiguous", async t => {
  const submitted = { __typename: "PullRequestReview", state: "COMMENTED", submittedAt: later, pullRequest: { number: 10 } };
  const before = content("before", { ...submitted, ...edited("E_before", date) });
  const tie = content("tie", { ...submitted, ...edited("E_tie", later) });
  const after = content("after", { ...submitted, ...edited("E_after", newest) });
  const gh = await fixture(t, [verified(), gql({ node: { id: repo.id, pullRequests: conn([
    { id: "P", number: 10, reviews: conn([before, tie, after]) },
  ]) } }), ...[before, tie, after].map(node => gql({ node }, "id=" + node.id))]);
  const result = await gh.scan(repo, "reviews", { handle: "@bot", sources: ["review"] });
  assert.deepEqual(result.messages.map(m => [m.id, m.sender.id, m.triggeredAt]), [
    ["before", "U_sender", later], ["edit:E_after", editor.id, newest],
  ]);
  assert.equal(result.rejectedEdits, 1);
});

test("rejects a REST label event from a different canonical target even though both repo checks pass", async t => {
  const node = root(8, { body: "unaddressed" });
  const event = labeled(1, later);
  const wrongTarget = { ...node, id: "other-root", repository: { id: "other-repo" } };
  const gh = await fixture(t, [verified(), roots(node), events(8, [event]), gql({ nodes: [node] }), labelNodes(wrongTarget, event), verified()]);
  const result = await gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] });
  assert.deepEqual(result, { messages: [], rejectedEdits: 1 });
});

test("second root observation invalidates a label when a newer edit is found", async t => {
  const initial = root(8, { body: "unaddressed" });
  const changed = root(8, { body: "changed", ...edited("E", newest) });
  const event = labeled(1, later);
  const gh = await fixture(t, [verified(), { ...roots(initial), headers: ['Link: <https://api.github.com/resource?page=2>; rel="next"'] },
    events(8, [event]), gql({ nodes: [initial] }), labelNodes(initial, event),
    { ...roots(changed), args: ["page=2"] }, events(8, [event]), gql({ nodes: [changed] }), verified(),
  ]);
  assert.deepEqual(await gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] }), { messages: [], rejectedEdits: 1 });
});

test("newest-first traversal keeps an older unchanged root and invalidates a repeated unaddressed action", async t => {
  // Initially A, B, C. After reading A, B moves ahead of A. Descending
  // offsets repeat A rather than skipping the older unchanged C.
  const a = root(8);
  const noMention = root(8, { body: "handle removed", ...edited("E", newest) });
  const c = root(7);
  const next = ['Link: <https://api.github.com/resource?after=cursor%2B%2F%3D&page=2>; rel="next"'];
  const gh = await fixture(t, [verified(), { ...roots(a), args: ["page=1", "direction=desc"], headers: next }, events(8), gql({ nodes: [a] }),
    { ...roots(noMention, c), args: ["page=2", "direction=desc", "after=cursor+/="] }, events(8), events(7),
    gql({ nodes: [noMention, c] }, "ids[]=I_8", "ids[]=I_7"), verified(),
  ]);
  const result = await gh.scan(repo, "issues", { since: date, handle: "@bot", sources: ["issue"] });
  assert.deepEqual(result.messages.map(m => m.id), ["I_7"]);
  assert.equal(result.rejectedEdits, 1);
});

test("rediscovered root can recover a label older than the updated-root lookback", async t => {
  const a = root(8);
  const moved = root(9, { body: "unaddressed" });
  const changed = root(10, { body: "changed after label", ...edited("E10", newest) });
  const removed = { ...labeled(12, newest), event: "unlabeled" };
  const older = labeled(11, later);
  const expired = labeled(10, date);
  const labelSince = "2026-11-30T12:15:00Z";
  const nextSince = "2026-11-30T12:40:00Z";
  const gh = await fixture(t, [verified(), { ...roots(a), headers: ['Link: <https://api.github.com/resource?after=cursor&page=2>; rel="next"'] },
    events(8), gql({ nodes: [a] }), { ...roots(), args: ["page=2", "after=cursor"] }, verified(),
    verified(), { ...roots(moved, changed), args: ["page=1", "since=" + nextSince] },
    events(9, [expired, older, removed]), events(10, [labeled(13, later)]),
    gql({ nodes: [moved, changed] }), labelNodes(moved, older), verified(),
  ]);
  const options = { handle: "@bot", sources: ["issue"] as "issue"[], labelSince };
  // Unlabeling moves #9 ahead of the first sweep's cursor before page 2.
  assert.deepEqual((await gh.scan(repo, "issues", { ...options, since: date })).messages.map(m => m.id), ["I_8"]);
  const recovered = await gh.scan(repo, "issues", { ...options, since: nextSince });
  assert.deepEqual(recovered.messages.map(m => m.id), ["label:11"]);
  assert.equal(recovered.rejectedEdits, 1);
});

test("issues resume successive quota windows across root pages, history pages and exact refresh", async t => {
  const a = root(8, { body: "label only" });
  const b = root(9);
  const changed = root(8, { body: a.body, ...edited("E8", newest) });
  const c = root(10, { body: "not addressed" });
  const keep = Array.from({ length: 29 }, (_, i) => labeled(20 + i, later));
  const retained = labeled(50, later);
  const next = ['Link: <https://api.github.com/resource?after=roots&page=2>; rel="next"'];
  const gh = await fixture(t, [
    verified(), { ...roots(a, b), headers: next }, events(8, keep, 1, true), limited("repos/example/project/issues/8/events", "page=2"),
    verified(), events(8, [{ ...keep[0], event: "unlabeled" }], 2), events(9, [retained]),
    gql({ nodes: [a, b] }), labelNodes(a, ...keep), labelNodes(b, retained), limited("page=2", "after=roots"),
    verified(), { ...roots(c), args: ["page=2", "after=roots"] }, events(10), verified(), limited("ids[]=I_8", "ids[]=LE_20"),
    verified(), { ...gql({ nodes: [a, ...keep.map(event => labelNode(a, event))] }, "ids[]=I_8", "ids[]=LE_20"),
      queryParts: ["labelAt:createdAt", "issueRenames:timelineItems"] }, limited("ids[]=I_9", "ids[]=LE_50"),
    // Batch one was validated in the previous epoch, but its root was edited during cooldown.
    verified(), gql({ nodes: [changed, ...keep.map(event => labelNode(a, event))] }, "ids[]=I_8", "ids[]=LE_20"),
    limited("ids[]=I_9", "ids[]=LE_50"),
    verified(), gql({ nodes: [changed, ...keep.map(event => labelNode(a, event))] }, "ids[]=I_8", "ids[]=LE_20"),
    gql({ nodes: [b, labelNode(b, retained)] }, "ids[]=I_9", "ids[]=LE_50"),
  ]);
  const options = { handle: "@bot", sources: ["issue"] as "issue"[], signal: new AbortController().signal };
  const before = Date.now();
  await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
  const after = Date.now();
  for (let attempt = 0; attempt < 4; attempt++) {
    await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
  }
  const result = await gh.scan(repo, "issues", options);
  assert.deepEqual(result.messages.map(m => m.id), ["I_9", "label:50"]);
  assert.equal(result.rejectedEdits, keep.length);
  assert.ok(Date.parse(result.checkpointAt ?? "") >= before && Date.parse(result.checkpointAt ?? "") <= after);
});

test("resumed issue sweep rewinds final verification when locator-only hydration is throttled", async t => {
  const a = root(8);
  const b = root(9);
  const locator = root(10, { author: null });
  const changed = root(8, { body: "handle removed", ...edited("E8", newest) });
  const labels = Array.from({ length: 28 }, (_, i) => labeled(20 + i, later));
  const next = ['Link: <https://api.github.com/resource?after=roots&page=2>; rel="next"'];
  const gh = await fixture(t, [
    verified(), { ...roots(a, b, locator), headers: next }, events(8), events(9, labels), events(10),
    gql({ nodes: [a, b, locator] }), labelNodes(b, ...labels), limited("page=2", "after=roots"),
    verified(), { ...roots(), args: ["page=2", "after=roots"] }, verified(),
    gql({ nodes: [a, b, ...labels.map(event => labelNode(b, event))] }, "ids[]=I_8", "ids[]=I_9", "ids[]=LE_20"),
    limited("ids[]=I_10"),
    // Retry must not replay REST or release A's action from the previous epoch.
    verified(), gql({ nodes: [changed, b, ...labels.map(event => labelNode(b, event))] }, "ids[]=I_8", "ids[]=I_9", "ids[]=LE_20"),
    gql({ nodes: [locator] }, "ids[]=I_10"),
  ]);
  const options = { handle: "@bot", sources: ["issue"] as "issue"[], signal: new AbortController().signal };
  const before = Date.now();
  await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
  const after = Date.now();
  await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
  const result = await gh.scan(repo, "issues", options);
  assert.deepEqual(result.messages.map(m => m.id), ["I_9", ...labels.map(event => "label:" + event.id)]);
  assert.deepEqual(result.targets?.map(target => target.contentId), ["I_9", "I_10"]);
  assert.ok(Date.parse(result.checkpointAt ?? "") >= before && Date.parse(result.checkpointAt ?? "") <= after);
});

for (const hasAction of [true, false]) {
  test("resumed issue sweep rejects contradictory hydration for " + (hasAction ? "an action" : "a locator-only target"), async t => {
    const node = root(8, hasAction ? {} : { author: null });
    const next = ['Link: <https://api.github.com/resource?after=roots&page=2>; rel="next"'];
    const gh = await fixture(t, [
      verified(), { ...roots(node), headers: next }, events(8), gql({ nodes: [node] }), limited("page=2", "after=roots"),
      verified(), { ...roots(), args: ["page=2", "after=roots"] }, verified(),
      gql({ nodes: [{ ...node, number: 9 }] }, "ids[]=I_8"),
      verified(), roots(), verified(),
    ]);
    const options = { handle: "@bot", sources: ["issue"] as "issue"[], signal: new AbortController().signal };
    await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
    await assert.rejects(gh.scan(repo, "issues", options), /refresh identity mismatch/);
    assert.equal((await gh.scan(repo, "issues", options)).checkpointAt, undefined);
  });
}

test("issue continuation cannot survive a label scope or abort change", async t => {
  const node = root(8, { body: "not addressed" });
  const gh = await fixture(t, [
    verified(), roots(node), events(8, [], 1, true), limited("page=2"),
    verified(), roots(node), events(8, [], 1, true), limited("page=2"),
    verified(), roots(), verified(),
  ]);
  const controller = new AbortController();
  const options = { handle: "@bot", sources: ["issue"] as "issue"[], since: date, signal: controller.signal };
  await assert.rejects(gh.scan(repo, "issues", options), GithubError);
  const changed = { ...options, labelSince: later };
  await assert.rejects(gh.scan(repo, "issues", changed), GithubError);
  controller.abort(new Error("poll stopped"));
  await assert.rejects(gh.scan(repo, "issues", changed), /poll stopped/);
  assert.deepEqual((await gh.scan(repo, "issues", { ...changed, signal: new AbortController().signal })).messages, []);
});

test("issue continuation cannot resume under another pinned credential", async t => {
  const node = root(8, { body: "not addressed" });
  const auth = (token: string): Response => ({ args: ["auth", "token"], value: null, plain: true, raw: token });
  const gh = await fixture(t, [
    auth("synthetic-A"), { ...verified(), token: "synthetic-A" }, { ...roots(node), token: "synthetic-A" },
    { ...events(8, [], 1, true), token: "synthetic-A" }, { ...limited("page=2"), token: "synthetic-A" },
    auth("synthetic-B"), { ...verified(), token: "synthetic-B" }, { ...roots(), token: "synthetic-B" },
    { ...verified(), token: "synthetic-B" },
  ]);
  const options = { handle: "@bot", sources: ["issue"] as "issue"[], signal: new AbortController().signal };
  await assert.rejects((await gh.pin()).scan(repo, "issues", options), GithubError);
  const result = await (await gh.pin()).scan(repo, "issues", options);
  assert.deepEqual(result, { messages: [], rejectedEdits: 0 });
});

for (const endpoint of ["roots", "history"] as const) {
  test("rejects a nonadjacent REST cursor cycle in " + endpoint + " across cooldown", async t => {
    const node = root(8, { body: "not addressed" });
    const cursorPage = (page: number, after: string, next: string): Response => ({
      ...(endpoint === "roots" ? roots() : events(8)),
      args: [endpoint === "roots" ? "repos/example/project/issues" : "repos/example/project/issues/8/events", "page=" + page,
        ...(after ? ["after=" + after] : [])],
      headers: ['Link: <https://api.github.com/resource?after=' + next + '&page=' + (page + 1) + '>; rel="next"'],
    });
    const gh = await fixture(t, [verified(), ...(endpoint === "history" ? [roots(node)] : []),
      cursorPage(1, "", "A"), cursorPage(2, "A", "B"), limited("page=3", "after=B"),
      verified(), cursorPage(3, "B", "A"),
    ]);
    const options = { handle: "@bot", sources: ["issue"] as "issue"[], signal: new AbortController().signal };
    await assert.rejects(gh.scan(repo, "issues", options), (e: unknown) => e instanceof GithubError && e.status === 429);
    await assert.rejects(gh.scan(repo, "issues", options), /REST cursor did not advance/);
  });
}

const platform = "https://github.com/example/project";
const issueThread = { repositoryId: repo.id, kind: "issue", number: 2 } as const;
const pullThread = { ...issueThread, kind: "pull_request" } as const;
const discussionThread = { ...issueThread, kind: "discussion" } as const;
const issueRoot = { id: "issue-root", __typename: "Issue", number: 2, repository: { id: repo.id } };
const pullRoot = { ...issueRoot, id: "pull-root", __typename: "PullRequest" };
const discussionRoot = { ...issueRoot, id: "discussion-root", __typename: "Discussion" };
const reactionActor = { __typename: "User", id: "U_reactor", login: "reactor" };
const reaction = (id: string, backref: string, createdAt = later, overrides: Record<string, unknown> = {}) =>
  ({ id, reactable: { id: backref }, createdAt, content: "THUMBS_UP", user: reactionActor, ...overrides });
const pullReaction = (id: string, backref = pullRoot.id, createdAt = later) =>
  reaction(id, backref, createdAt, { reactable: { __typename: "PullRequest", id: backref } });

const floor = "2020-11-30T12:00:00Z";
const recent = (nodes: unknown[], hasPreviousPage = false) => ({ nodes, pageInfo: { hasPreviousPage } });
const issueComment = (id: string, extra: Record<string, unknown> = {}) => content(id, {
  __typename: "IssueComment", issue: issueRoot, pullRequest: null, ...extra,
});
const issueAction = (id: string, triggeredAt = date): IncomingMessage => ({
  id, contentId: id, repository: repo, source: "issue_comment", thread: issueThread, sender: reactionActor,
  body, url: platform, triggeredAt, trigger: { kind: "published" },
  snapshot: { rootId: issueRoot.id, publishedAt: triggeredAt, author: { id: reactionActor.id, login: reactionActor.login, kind: "user" } },
});
const contextOptions = (...sources: SourceKind[]) => ({ sources, budget: { calls: 0, byConversation: new Map() } as ContextBudget, signal: new AbortController().signal });

test("context: complete Discussion discovery reuses exact root and bot comment, never promotes them", async t => {
  const topic = content(discussionRoot.id, { number: 2, title: "@bot title only", body: "root", comments: conn([
    content("a", { body: "context", author: { __typename: "Bot", login: "peer", id: "B" }, replies: conn([]) }),
    content("b", { replies: conn([]) }),
  ]) });
  const page = gql({ node: { id: repo.id, discussions: conn([topic]) } });
  const gh = await fixture(t, [verified(), page, verified(), page]);
  const options = contextOptions("discussion", "discussion_comment");
  const scan = (wanted: boolean) => gh.scan(repo, "discussions", { handle: "@bot", sources: options.sources, wantsContext: () => wanted });
  assert.equal((await scan(false)).contextHints, undefined);
  const { messages, contextHints } = await scan(true);
  assert.deepEqual(messages.map(x => x.id), ["b"]);
  const group = await gh.acquireContext(messages, { ...options, hints: contextHints });
  assert.deepEqual(group.candidates.map(c => [c.contentId, c.title, c.snapshot.author.kind]), [
    [discussionRoot.id, "@bot title only", "user"], ["a", undefined, "bot"],
  ]);
  assert.equal(options.budget.calls, 0);
  assert.deepEqual(group.coverage, { status: "bounded", rootId: discussionRoot.id });
});

test("context: one shared issue baseline, then metadata and exclusive delta with a single batched hydration", async t => {
  const issue = content(issueRoot.id, { ...issueRoot, body: "root", title: "Issue", issueRenames: conn([]) });
  const baseline = gql({ node: { ...issue, comments: recent([issueComment("a"), issueComment("b"), issueComment("c")], true) } }, "id=" + issueRoot.id);
  const gh = await fixture(t, [
    { ...baseline, queryParts: ["comments(last:16)", "hasPreviousPage", "issueRenames:", "userContentEdits(first:1)", "... on Bot"] },
    { ...gql({ node: { ...issue, body: undefined } }), excludes: [" body ", "comments("] },
    { ...rest("issues/2/comments", 1, ["d", "e", "f"], false, "since=2020-11-30T11:55:00.000Z", "per_page=30"), excludes: ["sort=", "direction="] },
    { ...gql({ issue_comment: [issueComment("d"), issueComment("e")] }, "issue_comment[]=d", "issue_comment[]=e"), excludes: ["issue_comment[]=f"] },
  ]);
  const options = contextOptions("issue", "issue_comment");
  const initial = await gh.acquireContext([issueAction("b"), issueAction("c")], options);
  assert.deepEqual(initial.candidates.map(c => c.contentId), [issueRoot.id, "a"]);
  assert.equal(initial.coverage.historicalPartial, true);
  assert.equal(Buffer.byteLength(JSON.stringify(baseline.value)), 1719);
  assert.equal(initial.candidates.reduce((n, c) => n + Buffer.byteLength(c.body), 0), 27);
  assert.ok(initial.coverage.commentsThrough);
  assert.equal(options.budget.calls, 1);
  const followup = await gh.acquireContext([issueAction("f")], { ...options, through: floor, knownRoot: initial.candidates[0] });
  assert.deepEqual(followup.candidates.map(c => c.contentId), ["d", "e"]);
  assert.equal(followup.coverage.commentsFrom, floor);
  assert.equal(options.budget.calls, 4);
});

test("context: the ledger caps new records after ordering a root and full comment window", async t => {
  const comments = Array.from({ length: 15 }, (_, i) => issueComment("before-" + i, {
    createdAt: new Date(Date.parse(date) + i * 1000).toISOString(), ...(i === 14 && edited("revision", newest)),
  }));
  const issue = { ...root(2), id: issueRoot.id, comments: recent([...comments, issueComment("after", { createdAt: newest })]) };
  const gh = await fixture(t, [gql({ node: issue })]);
  const options = contextOptions("issue", "issue_comment");
  const action = issueAction("request", later);
  const { candidates, coverage } = await gh.acquireContext([action], options);
  assert.equal(options.budget.calls, 1);
  assert.equal(candidates.length, 17);
  assert.deepEqual(candidates.map(c => c.contentId), [issueRoot.id, ...comments.map(c => c.id).reverse(), "after"]);
  assert.equal(candidates[1].snapshot.edit?.id, "revision");
  assert.ok(coverage.commentsThrough);

  const dir = await mkdtemp(join(tmpdir(), "pi-bots-window-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const contextSince = new Date(floor).toISOString();
  const account = { id: "A", login: "account" };
  const group = { candidates, coverage: { ...coverage, accountId: account.id, contextSince } };
  const state: GitHubState = { version: 6, sessionId: "window", sessionFile: join(dir, "session.jsonl"), messages: {}, replies: {}, reactionTargets: {},
    github: { active: true, activatedAt: contextSince, account, checkpoints: {}, config: {
      handle: "@bot", contextSince, sources: options.sources, repositories: [repo], authors: [action.sender], pollIntervalSeconds: 30, writesEnabled: false,
    } } };
  const inbox = new Inbox(dir, state.sessionId, state.sessionFile);
  await inbox.acceptGitHubBatch(state, [action], [group]);
  const contexts = () => Object.values(state.messages).filter(isGitHubRecord).filter(isGitHubContext);
  assert.deepEqual(contexts().map(c => c.source.contentId), candidates.slice(0, 16).map(c => c.contentId));
  assert.equal(new GitHubContextIndex(state).commentsThrough(issueRoot.id), undefined);
  // With the first 16 reserved, the last candidate must still be available.
  await inbox.acceptGitHubBatch(state, [issueAction("followup", newest)], [group]);
  assert.equal(contexts().length, 17);
  assert.equal(contexts().at(-1)?.source.contentId, "after");
  assert.equal(new GitHubContextIndex(state).commentsThrough(issueRoot.id), coverage.commentsThrough);
});

test("context: complete REST discovery delta reuses the active snapshot, hydrates only same-thread hints", async t => {
  const rows = ["a", "b", "other"].map(node_id => ({ node_id, body: node_id === "b" ? body : "unaddressed",
    issue_url: "https://api.github.com/repos/example/project/issues/" + (node_id === "other" ? 3 : 2) }));
  const gh = await fixture(t, [verified(), { ...rest("issues/comments", 1, []), value: rows }, gql({ nodes: [issueComment("b")] }), verified(),
    { ...gql({ issue_comment: [issueComment("a")] }, "issue_comment[]=a"), excludes: ["issue_comment[]=b", "issue_comment[]=other"] },
  ]);
  const options = contextOptions("issue_comment");
  const { messages, contextHints } = await gh.scan(repo, "issue_comments", {
    since: "2020-11-30T11:55:00Z", sources: options.sources, handle: "@bot", wantsContext: () => true,
  });
  const group = await gh.acquireContext(messages, { ...options, hints: contextHints, through: floor });
  assert.deepEqual(group.candidates.map(c => c.contentId), ["a"]);
  assert.ok(group.coverage.commentsThrough);
  assert.equal(options.budget.calls, 1);
});

test("context: PR review and exact inline parent use separate typed batches, with submitted code evidence", async t => {
  const submission = { state: "COMMENTED", submittedAt: date };
  const review = content("summary", { ...submission, __typename: "PullRequestReview", pullRequest: pullRoot });
  const inline = content("line", { __typename: "PullRequestReviewComment", pullRequest: pullRoot, state: "SUBMITTED",
    pullRequestReview: { ...submission, id: review.id }, path: "test.ts", diffHunk: "@@ -1 +1 @@", replyTo: null });
  const gh = await fixture(t, [
    { ...gql({ node: { ...pullRoot, reviews: recent([{ ...review, id: "draft", state: "PENDING" }]) } }), queryParts: ["reviews(last:4)"], excludes: ["comments(", "pullRenames"] },
    { ...gql({ review: [review], review_comment: [inline] }), queryParts: ["review:nodes", "review_comment:nodes", "replyTo { id } path diffHunk"] },
  ]);
  const options = contextOptions("review_comment", "review");
  const action = issueAction("reply");
  const result = await gh.acquireContext([{ ...action, source: "review_comment", thread: pullThread,
    snapshot: { ...action.snapshot!, rootId: pullRoot.id, reviewId: review.id, parentId: inline.id } }], options);
  assert.deepEqual(result.candidates.map(c => c.contentId), [inline.id, review.id]);
  assert.equal(result.candidates[0].snapshot.diffHunk, "@@ -1 +1 @@");
  assert.equal(result.candidates[0].snapshot.reviewId, review.id);
  assert.equal(options.budget.calls, 2);
});

test("context: Discussion replies use only the verified parent window and retain exact authors", async t => {
  const comment = (id: string, parent?: string) => content(id, { __typename: "DiscussionComment", discussion: discussionRoot,
    replyTo: parent ? { id: parent } : null });
  const root = { ...discussionRoot, comments: recent([]) };
  const parent = { ...comment("parent"), replies: recent([comment("other", "parent"), comment("active", "parent")]) };
  const gh = await fixture(t, [
    { ...gql({ node: root }), queryParts: ["comments(last:16)"], excludes: [" title", "replies("] },
    { ...gql({ discussion_comment: [parent] }, "discussion_comment[]=parent"), queryParts: ["replies(last:8)", "replyTo { id }"] },
  ]);
  const action = issueAction("active");
  const options = contextOptions("discussion_comment");
  const group = await gh.acquireContext([{ ...action, thread: discussionThread, source: "discussion_comment",
    snapshot: { ...action.snapshot!, rootId: discussionRoot.id, parentId: "parent" } }], options);
  assert.deepEqual(group.candidates.map(c => [c.contentId, c.snapshot.parentId, c.snapshot.author.id]), [
    ["parent", undefined, "U_sender"], ["other", "parent", "U_sender"],
  ]);
  assert.equal(options.budget.calls, 2);
});

test("context: stale roots, unknown authors and oversize bodies cannot establish a delta baseline", async t => {
  const responses = [issueComment("wrong", { issue: { ...issueRoot, id: "other" } }), issueComment("gone", { author: null }),
    issueComment("huge", { body: "x".repeat(128 * 1024 + 1) })];
  const gh = await fixture(t, [...responses.map(row => gql({ node: { ...issueRoot, comments: recent([row]) } })),
    gql({ node: { ...issueRoot, repository: { id: "changed" } } }),
  ]);
  const options = contextOptions("issue_comment");
  for (const _row of responses) {
    const group = await gh.acquireContext([issueAction("active")], options);
    assert.deepEqual(group, { candidates: [], coverage: { rootId: issueRoot.id, status: "unavailable" } });
  }
  await assert.rejects(gh.acquireContext([issueAction("active")], options), /repository identity changed/);
});

test("context: caps, cancellation and rate limits do not advance delta coverage or retry", async t => {
  const responses = (number: number) => {
    const issue = { ...issueRoot, number, id: "root-" + number };
    const id = "comment-" + number;
    const pages = [1, 2, 3].map(i => ({ ...rest("issues/" + number + "/comments", i, [id], true),
      headers: ['Link: <https://api.github.com/resource?page=' + (i + 1) + '>; rel="next"'] }));
    return [...pages, gql({ issue_comment: [issueComment(id, { issue })] })];
  };
  const gh = await fixture(t, [...responses(2), ...responses(3), { ...gql({}), status: 429 }, { ...gql({}), status: 401 }]);
  const options = contextOptions("issue_comment");
  for (const [number, calls] of [[2, 4], [2, 4], [3, 8], [4, 8]]) {
    const action = issueAction("active-" + number);
    action.thread = { ...issueThread, number };
    action.snapshot = { ...action.snapshot!, rootId: "root-" + number };
    const before = options.budget.calls;
    const group = await gh.acquireContext([action], { ...options, through: floor });
    assert.equal(group.coverage.status, calls === before ? "unavailable" : "partial");
    assert.equal(group.coverage.commentsThrough, undefined);
    assert.equal(options.budget.calls, calls);
  }
  const fresh = contextOptions("issue_comment");
  const read = () => gh.acquireContext([issueAction("b")], fresh);
  await read();
  assert.ok(fresh.budget.retryAt);
  await read();
  assert.equal(fresh.budget.calls, 1);
  await gh.acquireContext([issueAction("b")], { ...contextOptions("issue_comment"), signal: AbortSignal.abort() });
  await assert.rejects(gh.acquireContext([issueAction("b")], contextOptions("issue_comment")), (e: GithubError) => e.status === 401);
});

const reactionCases: { target: ReactionTarget; fields: Record<string, unknown>; backref?: string }[] = [
  { target: { contentId: issueRoot.id, repository: repo, source: "issue", thread: issueThread }, fields: { ...issueRoot, title: "Issue", issueRenames: conn([]) } },
  { target: { contentId: "ic", repository: repo, source: "issue_comment", thread: issueThread }, fields: { __typename: "IssueComment", issue: issueRoot, pullRequest: null } },
  { target: { contentId: pullRoot.id, repository: repo, source: "pull_request", thread: pullThread }, fields: { ...pullRoot, title: "PR", pullRenames: conn([]) } },
  { target: { contentId: "pc", repository: repo, source: "pull_request_comment", thread: pullThread }, fields: { __typename: "IssueComment", pullRequest: pullRoot } },
  { target: { contentId: "review", repository: repo, source: "review", thread: pullThread }, fields: { __typename: "PullRequestReview", pullRequest: pullRoot, submittedAt: date, state: "APPROVED" }, backref: pullRoot.id },
  { target: { contentId: "inline", repository: repo, source: "review_comment", thread: pullThread }, fields: { __typename: "PullRequestReviewComment", pullRequest: pullRoot,
    publishedAt: date, state: "SUBMITTED", pullRequestReview: { submittedAt: date, state: "APPROVED" } }, backref: pullRoot.id },
  { target: { contentId: discussionRoot.id, repository: repo, source: "discussion", thread: discussionThread }, fields: discussionRoot },
  { target: { contentId: "dc", repository: repo, source: "discussion_comment", thread: discussionThread }, fields: { __typename: "DiscussionComment", discussion: discussionRoot, replyTo: null } },
];

test("all source locators verify reactions on their exact concrete connection", async t => {
  const gh = await fixture(t, reactionCases.map(({ target, fields, backref }) => ({
    ...gql({ nodes: [content(target.contentId, { ...fields, body: "No literal handle", reactions: conn([backref
      ? pullReaction("reaction-" + target.contentId, backref) : reaction("reaction-" + target.contentId, target.contentId)]) })] }, "ids[]=" + target.contentId),
    queryParts: ["... on " + fields.__typename, "reactions(first:20,orderBy:{field:CREATED_AT,direction:DESC})", "reactable { __typename id }"],
  })));
  for (const { target } of reactionCases) {
    const [page] = await gh.reactionPages([{ target, floor: date }]);
    assert.equal(page.status, "page");
    assert.equal(page.snapshot?.body, "No literal handle");
    assert.equal(page.snapshot?.sender?.id, "U_sender");
    assert.deepEqual(page.reactions, [{ id: "reaction-" + target.contentId, content: "THUMBS_UP", createdAt: later, sender: { id: "U_reactor", login: "reactor" } }]);
  }
});

test("batches all source kinds by concrete type and restores request order", async t => {
  const node = (index: number) => {
    const { target, fields, backref } = reactionCases[index];
    const id = "reaction-" + target.contentId;
    return content(target.contentId, { ...fields, reactions: conn([backref ? pullReaction(id, backref) : reaction(id, target.contentId)]) });
  };
  const data = { nodes6: [node(7)], nodes5: [node(6)], nodes4: [node(5)], nodes3: [node(4)],
    nodes2: [node(2)], nodes1: [node(1), node(3)], nodes: [node(0)] };
  const wire = gql(data, "ids[]=issue-root", "ids1[]=ic", "ids1[]=pc", "ids2[]=pull-root",
    "ids3[]=review", "ids4[]=inline", "ids5[]=discussion-root", "ids6[]=dc");
  const gh = await fixture(t, [
    { ...wire, queryParts: [
      "query($ids:[ID!]!,$ids1:[ID!]!,$ids2:[ID!]!,$ids3:[ID!]!,$ids4:[ID!]!,$ids5:[ID!]!,$ids6:[ID!]!)",
      "{ nodes(ids:$ids) { id __typename ... on Issue {",
      "nodes1:nodes(ids:$ids1) { id __typename ... on IssueComment {",
      "nodes2:nodes(ids:$ids2) { id __typename ... on PullRequest {",
      "nodes3:nodes(ids:$ids3) { id __typename ... on PullRequestReview {",
      "nodes4:nodes(ids:$ids4) { id __typename ... on PullRequestReviewComment {",
      "nodes5:nodes(ids:$ids5) { id __typename ... on Discussion {",
      "nodes6:nodes(ids:$ids6) { id __typename ... on DiscussionComment {",
      "issue { id number repository { id } } pullRequest { id number repository { id } }",
      "repository { id } submittedAt state userContentEdits",
      "state pullRequestReview { submittedAt state } userContentEdits",
      "reactable { __typename id }",
    ] },
    { ...wire, value: { data: { ...data, nodes1: [node(3)] } } },
    { ...wire, value: { data: { ...data, nodes1: [node(3), null] } } },
  ]);
  const batch = reactionCases.map(({ target }) => ({ target, floor: date }));
  const pages = await gh.reactionPages(batch);
  assert.deepEqual(pages.map(page => page.target), batch.map(({ target }) => target));
  assert.deepEqual(pages.map(page => page.reactions?.[0]?.id), batch.map(({ target }) => "reaction-" + target.contentId));
  await assert.rejects(gh.reactionPages(batch), /Incomplete GitHub reaction target batch/);
  assert.deepEqual((await gh.reactionPages(batch)).map(page => page.status),
    ["page", "incomplete", "page", "unresolved", "page", "page", "page", "page"]);
});

for (const { target, fields } of reactionCases.filter(({ backref }) => backref)) {
  test(target.source + " reaction pages require exact child identity and typed PR back-reference", async t => {
    const wrongChild = reactionCases[target.source === "review" ? 5 : 4].fields;
    const rejected = {
      "wrong child type with expected ID": content(target.contentId, { ...wrongChild, reactions: conn([pullReaction("wrong-child")]) }),
      "sibling connection on the same PR": content("sibling", { ...fields, reactions: conn([pullReaction("sibling")]) }),
      "root connection": content(pullRoot.id, { ...reactionCases[2].fields, reactions: conn([pullReaction("root-only")]) }),
      "wrong type with exact parent ID": content(target.contentId, { ...fields, reactions: conn([
        reaction("wrong-type", pullRoot.id, later, { reactable: { __typename: "Issue", id: pullRoot.id } }),
      ]) }),
      "missing back-reference type": content(target.contentId, { ...fields, reactions: conn([reaction("untyped", pullRoot.id)]) }),
      "wrong parent ID": content(target.contentId, { ...fields, reactions: conn([pullReaction("wrong-backref", "other-pr")]) }),
      "child back-reference": content(target.contentId, { ...fields, reactions: conn([pullReaction("child-self-ref", target.contentId)]) }),
      "wrong repository": content(target.contentId, { ...fields, pullRequest: { ...pullRoot, repository: { id: "different-repo" } }, reactions: conn([pullReaction("wrong-repo")]) }),
      "wrong thread": content(target.contentId, { ...fields, pullRequest: { ...pullRoot, number: 3 }, reactions: conn([pullReaction("wrong-thread")]) }),
      "pending child": content(target.contentId, { ...fields, state: "PENDING", reactions: conn([pullReaction("pending")]) }),
    };
    const gh = await fixture(t, [...Object.values(rejected),
      content(target.contentId, { ...fields, reactions: conn([pullReaction("equal-submission", pullRoot.id, date)]) }),
    ].map(node => gql({ nodes: [node] }, "ids[]=" + target.contentId)));
    for (const reason of Object.keys(rejected)) {
      assert.equal((await gh.reactionPages([{ target, floor: date }]))[0].status, "incomplete", reason);
    }
    assert.deepEqual((await gh.reactionPages([{ target, floor: date }]))[0].reactions, []);
  });
}

test("reaction pages include equal-floor records, reject nonprogress, and refresh revision proof", async t => {
  const { target, fields } = reactionCases[0];
  const node = (reactions: unknown) => content(target.contentId, { ...fields, reactions });
  const row = (id: string, time = later, extra = {}) => reaction(id, target.contentId, time, extra);
  const edit = { id: "edit", editedAt: later, deletedAt: null, editor: reactionActor };
  const rename = { id: "rename", createdAt: later, currentTitle: "Issue", actor: reactionActor };
  const repliesAt = "2026-11-30T12:31:00Z";
  const gh = await fixture(t, [
    gql({ nodes: [node(conn([row("a"), row("eyes", later, { content: "EYES" }), row("ghost", later, { user: null })], "cursor"))] }),
    gql({ nodes: [node(conn([row("b"), row("too-old", date)], "cursor2"))] }, "after=cursor"),
    gql({ nodes: [node(conn([row("backwards", repliesAt)], "cursor2"))] }, "after=cursor"),
    gql({ nodes: [node(conn([row("cycles")], "cursor"))] }, "after=cursor"),
    gql({ nodes: [{ ...node(conn([row("newer", repliesAt), row("equal"), row("older", date)])), lastEditedAt: later, editor: reactionActor,
      userContentEdits: conn([edit]), issueRenames: conn([rename]) }] }),
    gql({ nodes: [null] }), gql({ nodes: [node(conn([null]))] }),
    gql({ nodes: [node(conn([row("reaction:reserved", date)]))] }),
  ]);
  const request = { target, floor: later };
  const [first] = await gh.reactionPages([request]);
  assert.deepEqual(first.reactions?.map(x => x.id), ["a"]);
  assert.deepEqual(first.rawIds, ["a", "eyes", "ghost"]);
  assert.deepEqual(first.next, { after: "cursor", before: later });
  const [next] = await gh.reactionPages([{ ...request, ...first.next }]);
  assert.deepEqual(next.reactions?.map(x => x.id), ["b"]);
  assert.deepEqual(next.rawIds, ["b", "too-old"]);
  assert.equal(next.next, undefined);
  for (let i = 0; i < 2; i++) assert.equal((await gh.reactionPages([{ ...request, ...first.next }]))[0].status, "incomplete");
  const [edited] = await gh.reactionPages([request]);
  assert.deepEqual(edited.reactions?.map(x => x.id), ["newer"]);
  assert.equal(Date.parse(edited.snapshot?.revisionAt ?? ""), Date.parse(later));
  assert.deepEqual((await gh.reactionPages([request]))[0], { target, status: "unresolved", reason: "null node" });
  for (let i = 0; i < 2; i++) assert.equal((await gh.reactionPages([request]))[0].status, "incomplete");
});

const authToken = { args: ["auth", "token"], value: null, plain: true, raw: "pinned-only" };
const mockMutation = (operation: unknown, stdinVariables: Record<string, string>, ...queryParts: string[]): Response => ({
  ...gql({ operation }, "--input", "-"), stdinVariables, queryParts, token: "pinned-only",
});
const rootLookup = (root: typeof issueRoot): Response => gql({ repository: { id: repo.id, root } }, "owner=example", "repo=project", "number=2");
const actor = { id: "U_sender", login: "sender" };

// Match the complete documents sent to gh, not just fragments that can also occur in malformed GraphQL.
const issueCommentDocument = `
  mutation($id:ID!,$body:String!) { operation:addComment(input:{subjectId:$id,body:$body}) {
    subject { id } commentEdge { node {
      id __typename body url createdAt publishedAt author { __typename ... on User { id login } }
      repository { id } issue { id number repository { id } } pullRequest { id number repository { id } }
    } } }
  }
`;
const discussionDocument = (reply: boolean) => `
  mutation($id:ID!,$body:String!${reply ? ",$replyTo:ID!" : ""}) { operation:addDiscussionComment(input:{discussionId:$id,body:$body${reply ? ",replyToId:$replyTo" : ""}}) {
    comment {
      id __typename body url createdAt publishedAt author { __typename ... on User { id login } }
      discussion { id number repository { id } } replyTo { id }
    }
  } }
`;

test("verified issue destinations submit static stdin-only comments and verify the outcome", async t => {
  const replyBody = "@another\r\n\n### exact markdown 🚀";
  const url = platform + "/issues/2#issuecomment-99";
  const publication = { subject: { id: issueRoot.id }, commentEdge: { node: content("comment", { __typename: "IssueComment",
    issue: issueRoot, pullRequest: null, body: replyBody, url, publishedAt: later }) } };
  const gh = await (await fixture(t, [authToken, verified(), rootLookup(issueRoot),
    { ...mockMutation(publication, { id: issueRoot.id, body: replyBody }), queryDocument: issueCommentDocument },
    mockMutation({ ...publication, subject: { id: "foreign-root" } }, { id: issueRoot.id, body: replyBody }, "operation:addComment"),
    { ...mockMutation(publication, { id: issueRoot.id, body: replyBody }, "operation:addComment"), value: {
      data: { operation: publication }, errors: [{ type: "FORBIDDEN", path: ["operation", "commentEdge"], message: replyBody }],
    } },
    { ...mockMutation(null, { id: issueRoot.id, body: replyBody }, "operation:addComment"), value: {
      data: { operation: null }, errors: [{ type: "FORBIDDEN", path: ["operation"], message: replyBody }],
    } },
  ])).pin();
  const dest = await gh.resolveReply(platform + "/issues/2", [repo]);
  await assert.rejects(gh.publishReply(dest, '"@bot"', "@bot", actor), GithubWriteRejected);
  await assert.rejects(gh.publishReply({ ...dest }, replyBody, "@bot", actor), GithubWriteRejected);
  assert.deepEqual(await gh.publishReply(dest, replyBody, "@bot", actor), { contentId: "comment", source: "issue_comment", url, publishedAt: later });
  await assert.rejects(gh.publishReply(dest, replyBody, "@bot", actor), /outcome could not be verified/);
  await assert.rejects(gh.publishReply(dest, replyBody, "@bot", actor), err => err instanceof GithubError && !(err instanceof GithubWriteRejected) && !err.message.includes(replyBody));
  await assert.rejects(gh.publishReply(dest, replyBody, "@bot", actor), err => err instanceof GithubWriteRejected && err.status === 403 && !err.message.includes(replyBody));
});

test("strict destination and body checks reject malformed input without a CLI request", async t => {
  const gh = await fixture(t, []);
  for (const url of [platform + "/issues/02", platform + "/issues/1?", platform + "/issues/1#unknown",
    platform + "/pull/1/files", platform + "/issues/%32", platform + "/issues/9007199254740992", platform + "/issues/2\n",
    "https://github.com:443/example/project/issues/2", "https://github.com@evil.example/example/project/issues/2",
    "https://github.com/example/../issues/2", "http://github.com/example/project/issues/2", "https://github.com/other/project/issues/2"]) {
    await assert.rejects(gh.resolveReply(url, [repo]), GithubDestinationRejected);
  }
  for (const value of [" ", "\uD800", "\uDC00", "🌟".repeat(65_536) + "x", "quoted @bot"]) {
    assert.throws(() => validateReplyBody(value, "@bot"), GithubWriteRejected);
  }
  assert.doesNotThrow(() => validateReplyBody("🌟".repeat(65_536), "@bot"));
  assert.doesNotThrow(() => validateReplyBody("@bot:reviewer Review this.", "@bot"));
  assert.doesNotThrow(() => validateReplyBody("@bot:reviewer Review this.", "@bot:manager"));
  assert.throws(() => validateReplyBody("@bot:manager: Review this.", "@bot:manager"), GithubWriteRejected);
});

test("reply destination verification distinguishes contradictory identity from incomplete and HTTP responses", async t => {
  const gh = await fixture(t, [
    gql({ repository: { ...repository, id: "other-repo" } }, "owner=example", "repo=project"),
    verified(), rootLookup({ ...issueRoot, number: 3 }),
    verified(), rootLookup({ ...issueRoot, repository: { id: "" } }),
    verified(), { ...rootLookup(issueRoot), value: {}, status: 404 },
  ]);
  const resolve = () => gh.resolveReply(platform + "/issues/2", [repo]);
  await assert.rejects(resolve(), GithubDestinationRejected);
  await assert.rejects(resolve(), GithubDestinationRejected);
  await assert.rejects(resolve(), error => error instanceof GithubError && !(error instanceof GithubDestinationRejected) && error.status === undefined);
  await assert.rejects(resolve(), error => error instanceof GithubError && !(error instanceof GithubDestinationRejected) && error.status === 404);
});

test("Discussion reply destinations resolve unknown anchors inside the root and normalize a reply to its proven parent", async t => {
  const prefix = platform + "/discussions/2#discussioncomment-";
  const parent = content("top", { __typename: "DiscussionComment", discussion: discussionRoot, url: prefix + "10", replyTo: null, replies: { totalCount: 1 } });
  const child = content("reply", { ...parent, id: "reply", url: prefix + "11", replyTo: { id: parent.id } });
  const replyBody = "Another reply";
  const posted = { ...child, id: "published", url: prefix + "12", body: replyBody };
  const gh = await (await fixture(t, [authToken, verified(), rootLookup(discussionRoot),
    gql({ node: { ...discussionRoot, comments: conn([parent]) } }, "id=" + discussionRoot.id),
    gql({ node: { ...parent, replies: conn([child]) } }, "id=" + parent.id),
    gql({ node: child }, "id=" + child.id), gql({ node: parent }, "id=" + parent.id),
    { ...mockMutation({ comment: posted }, { id: discussionRoot.id, body: replyBody, replyTo: parent.id }), queryDocument: discussionDocument(true) },
    verified(), rootLookup(discussionRoot), gql({ node: { ...child, discussion: { ...discussionRoot, id: "other" } } }, "id=" + child.id),
    verified(), rootLookup(discussionRoot), gql({ node: { ...child, id: "other" } }, "id=" + child.id),
    verified(), rootLookup(discussionRoot), gql({ node: { ...child, url: null } }, "id=" + child.id),
    verified(), rootLookup(discussionRoot), gql({ node: { ...child, discussion: null } }, "id=" + child.id),
  ])).pin();
  const dest = await gh.resolveReply(child.url, [repo]);
  assert.equal(dest.destinationId, parent.id);
  assert.deepEqual(await gh.publishReply(dest, replyBody, "@bot", actor), {
    contentId: posted.id, source: "discussion_comment", url: posted.url, publishedAt: date,
  });
  const resolve = () => gh.resolveReply(child.url, [repo], [{ contentId: child.id, repository: repo, source: "discussion_comment", thread: discussionThread, url: child.url }]);
  await assert.rejects(resolve(), GithubDestinationRejected);
  await assert.rejects(resolve(), GithubDestinationRejected);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(resolve(), error => error instanceof GithubError && !(error instanceof GithubDestinationRejected));
  }
});

test("Discussion root destinations submit a complete top-level comment mutation", async t => {
  const url = platform + "/discussions/2#discussioncomment-12";
  const replyBody = "New top-level comment";
  const comment = content("published", { __typename: "DiscussionComment", discussion: discussionRoot, url, body: replyBody, replyTo: null });
  const gh = await (await fixture(t, [authToken, verified(), rootLookup(discussionRoot),
    { ...mockMutation({ comment }, { id: discussionRoot.id, body: replyBody }), queryDocument: discussionDocument(false) },
  ])).pin();
  const dest = await gh.resolveReply(platform + "/discussions/2", [repo]);
  assert.deepEqual(await gh.publishReply(dest, replyBody, "@bot", actor), {
    contentId: comment.id, source: "discussion_comment", url, publishedAt: date,
  });
});

for (const { target, fields } of reactionCases.filter(({ backref }) => backref)) {
  test(target.source + " EYES rejects wrong subjects and invalid enclosing PR back-references", async t => {
    const eyes = { ...pullReaction("eyes"), user: { __typename: "User", ...actor }, content: "EYES" };
    const payload = { subject: { id: target.contentId }, reaction: eyes };
    const rejected = {
      "sibling subject": { ...payload, subject: { id: "sibling" } },
      "root subject": { ...payload, subject: { id: pullRoot.id } },
      "wrong type with exact parent ID": { ...payload, reaction: { ...eyes, reactable: { __typename: "Issue", id: pullRoot.id } } },
      "missing back-reference type": { ...payload, reaction: { ...eyes, reactable: { id: pullRoot.id } } },
      "wrong parent ID": { ...payload, reaction: { ...eyes, reactable: { ...eyes.reactable, id: "other-pr" } } },
    };
    const mutation = (operation: unknown) => mockMutation(operation, { id: target.contentId }, "operation:addReaction", "reactable { __typename id }");
    const gh = await (await fixture(t, [authToken, verified(), gql({ node: content(target.contentId, fields) }),
      mutation(payload), ...Object.values(rejected).map(mutation),
    ])).pin();
    const dest = await gh.verifyTarget(target);
    await gh.ensureEyes(dest, actor);
    for (const reason of Object.keys(rejected)) {
      await assert.rejects(gh.ensureEyes(dest, actor), /outcome could not be verified/, reason);
    }
  });
}

test("PR conversation comment reactions still require the exact comment ID, not the PR ID", async t => {
  const { target, fields } = reactionCases[3];
  const node = content(target.contentId, fields);
  const eyes = { ...reaction("eyes", target.contentId, later, { reactable: { __typename: "IssueComment", id: target.contentId } }),
    user: { __typename: "User", ...actor }, content: "EYES" };
  const subject = { id: target.contentId };
  const gh = await (await fixture(t, [authToken,
    gql({ nodes: [{ ...node, reactions: conn([pullReaction("root-only")]) }] }, "ids[]=" + target.contentId),
    verified(), gql({ node }, "id=" + target.contentId),
    mockMutation({ subject, reaction: eyes }, { id: target.contentId }, "operation:addReaction"),
    mockMutation({ subject, reaction: { ...eyes, reactable: pullReaction("root-only").reactable } }, { id: target.contentId }, "operation:addReaction"),
  ])).pin();
  assert.equal((await gh.reactionPages([{ target, floor: date }]))[0].status, "incomplete");
  const dest = await gh.verifyTarget(target);
  await gh.ensureEyes(dest, actor);
  await assert.rejects(gh.ensureEyes(dest, actor), /outcome could not be verified/);
});

test("feedback verifies exact reaction subject and same-repository existing label IDs", async t => {
  const { target, fields } = reactionCases[4];
  const name = "pi-bots:received:bot";
  const labeledRoot = { ...pullRoot, labels: { nodes: [{ id: "L", name }] } };
  const payload = { subject: { id: target.contentId }, reaction: { ...pullReaction("eyes"), user: { __typename: "User", ...actor }, content: "EYES" } };
  const gh = await (await fixture(t, [authToken, verified(), gql({ node: content(target.contentId, fields) }),
    { ...mockMutation(payload, { id: target.contentId }), queryDocument: `
      mutation($id:ID!) { operation:addReaction(input:{subjectId:$id,content:EYES}) {
        subject { id } reaction { id content user { __typename id login } reactable { __typename id } }
      } }
    ` },
    mockMutation({ ...payload, subject: { id: pullRoot.id } }, { id: target.contentId }, "operation:addReaction"),
    gql({ repository: { id: "other-repo", label: { id: "L", name } } }, "name=" + name),
    gql({ repository: { id: repo.id, label: { id: "L", name } } }, "name=" + name),
    { ...mockMutation({ labelable: labeledRoot }, { id: pullRoot.id, label: "L" }), queryDocument: `
      mutation($id:ID!,$label:ID!) { operation:addLabelsToLabelable(input:{labelableId:$id,labelIds:[$label]}) {
        labelable { __typename ... on Issue { id number repository { id } labels(first:100) { nodes { id name } } }
          ... on PullRequest { id number repository { id } labels(first:100) { nodes { id name } } }
        } } }
    ` },
    mockMutation({ labelable: { ...pullRoot, labels: { nodes: [{ id: "other" }] } } }, { id: pullRoot.id, label: "L" }, "operation:addLabelsToLabelable"),
    mockMutation({ labelable: { ...labeledRoot, id: "other-root" } }, { id: pullRoot.id, label: "L" }, "operation:addLabelsToLabelable"),
  ])).pin();
  const dest = await gh.verifyTarget(target);
  await gh.ensureEyes(dest, actor);
  await assert.rejects(gh.ensureEyes(dest, actor), /outcome could not be verified/);
  await assert.rejects(gh.resolveReceiptLabel(dest, name), /not found or verified/);
  await assert.rejects(gh.ensureLabel(dest, "L"), GithubWriteRejected);
  const label = await gh.resolveReceiptLabel(dest, name);
  await gh.ensureLabel(dest, label);
  await assert.rejects(gh.ensureLabel(dest, label), /outcome could not be verified/);
  await assert.rejects(gh.ensureLabel(dest, label), /outcome could not be verified/);
});

test("isolates unavailable targets without converting a throttled reaction batch to coverage", async t => {
  const { target } = reactionCases[0];
  const { target: other, fields } = reactionCases[1];
  const forbidden = { ...gql({}, "ids[]=" + target.contentId), value: { errors: [{ type: "FORBIDDEN" }] } };
  const mixed = { ...forbidden, args: [...(forbidden.args ?? []), "ids1[]=" + other.contentId] };
  const gh = await fixture(t, [
    mixed, forbidden,
    gql({ nodes: [content(other.contentId, { ...fields, reactions: conn([reaction("ok", other.contentId)]) })] }, "ids[]=ic"),
    { ...mixed, status: 403, headers: ["retry-after: 5"] },
  ]);
  const batch = [{ target, floor: date }, { target: other, floor: date }];
  const pages = await gh.reactionPages(batch);
  assert.deepEqual(pages.map(page => page.status), ["unavailable", "page"]);
  assert.deepEqual(pages[0], { target, status: "unavailable", reason: "GitHub 403 / FORBIDDEN" });
  assert.deepEqual(pages[1].reactions?.map(item => item.id), ["ok"]);
  await assert.rejects(gh.reactionPages(batch), error => error instanceof GithubError && error.retryAt !== undefined);
});

test("reaction pages retain generic 404 failures and distinguish explicit null slots", async t => {
  const { target } = reactionCases[0];
  const { target: other, fields } = reactionCases[1];
  const request = { target, floor: date };
  const singleton = gql({ nodes: [null] }, "ids[]=" + target.contentId);
  // Model the status, exit code and node-level error observed in the baseline probe.
  const notFound = (path?: (string | number)[]): Response => ({
    ...singleton, value: { data: { nodes: [null] }, errors: [{ type: "NOT_FOUND", path }] }, exit: 1,
  });
  const sibling = content(other.contentId, { ...fields, reactions: conn([reaction("ok", other.contentId)]) });
  const mixed = gql({ nodes: [null], nodes1: [sibling] }, "ids[]=" + target.contentId, "ids1[]=" + other.contentId);
  const gh = await fixture(t, [
    { ...mixed, value: { data: { nodes: [null], nodes1: [sibling] }, errors: [{ type: "NOT_FOUND", path: ["nodes", 0] }] }, exit: 1 },
    notFound(["nodes", 0]),
    gql({ nodes: [sibling] }, "ids[]=" + other.contentId),
    notFound(["nodes", 0, "reactions"]), notFound(), notFound(["nodes", 1]),
    { ...notFound(["nodes", 0]), status: 404 },
    { ...singleton, value: { data: { nodes: [null] }, errors: { type: "NOT_FOUND" } } },
    gql({ nodes: [null] }), gql({ nodes: [{}] }),
    mixed,
  ]);
  const batch = [request, { target: other, floor: date }];
  const unavailable = { target, status: "unavailable", reason: "GitHub 404 / NOT_FOUND" };
  const pages = await gh.reactionPages(batch);
  assert.deepEqual(pages[0], { target, status: "unresolved", reason: "GitHub NOT_FOUND" });
  assert.deepEqual(pages[1].reactions?.map(item => item.id), ["ok"]);
  for (let i = 0; i < 4; i++) assert.deepEqual(await gh.reactionPages([request]), [unavailable]);
  await assert.rejects(gh.reactionPages([request]), /Invalid GitHub reaction error envelope/);
  await assert.rejects(gh.reactionPages(batch), /Incomplete GitHub reaction target batch/);
  assert.equal((await gh.reactionPages([request]))[0].status, "incomplete");
  const clean = await gh.reactionPages(batch);
  assert.deepEqual(clean[0], { target, status: "unresolved", reason: "null node" });
  assert.deepEqual(clean[1].reactions?.map(item => item.id), ["ok"]);
});

const nativeAsset = "https://github.com/user-attachments/assets/7ce934ba-433f-41a3-a075-6092987592da";
const nativeFiles = "https://github.com/user-attachments/files/12345/";

test("native attachments: recognize stable destinations in order, preserving filename punctuation and bounding distinct results", () => {
  const doc = nativeFiles + "report%20(final).pdf";
  const markdown = [
    "`" + nativeFiles + "example` and `` " + nativeAsset + " ``",
    "~~~md", nativeFiles + "example", "~~~", "```", nativeFiles + "example", "```",
    '![image](' + nativeAsset + ') [doc](' + nativeFiles + 'report%20\\(final\\).pdf)',
    '<img width="600" alt="Image" src="' + nativeFiles + 'fig.png" />',
    "<" + nativeFiles + "a!.zip> " + nativeAsset.replace("github.com", "GITHUB.COM:443") + ".",
    "[other](" + nativeFiles + "other.pdf), " + nativeFiles + "extra.csv " + nativeFiles + "other.pdf",
  ].join("\r\n");
  assert.deepEqual(githubAttachmentReferences(markdown), {
    urls: [nativeAsset, doc, nativeFiles + "fig.png", nativeFiles + "a!.zip"], omitted: 2,
  });
  assert.deepEqual(githubAttachmentReference(doc), { url: doc, fileName: "report_final_.pdf" });
  assert.deepEqual(githubAttachmentReference(nativeAsset), { url: nativeAsset, assetId: nativeAsset.split("/").at(-1) });
});

test("native attachments: distinguish filename punctuation from surrounding prose", () => {
  for (const suffix of ["!", ".", ";", ":", ","]) {
    const url = nativeFiles + "file" + suffix;
    for (const body of [`[file](${url} "title").`, `![image](${url}),`, `<${url}>.`, `<img src="${url}" />`, `see ${url}`]) {
      assert.deepEqual(githubAttachmentReferences(body).urls, [url], body);
    }
  }
  assert.deepEqual(githubAttachmentReferences("See " + nativeAsset + ", then (" + nativeFiles + "report.pdf).").urls,
    [nativeAsset, nativeFiles + "report.pdf"]);
});

test("native attachments: reject unsafe and non-native syntax before URL normalization", () => {
  for (const raw of [
    ...["http://github.com", "https://user@github.com", "https://github.com:444", "https://github.com.example",
      "https://github.com@other.example", "https://camo.githubusercontent.com", "https://github.com/a/..",
      "https://github.com/repo/releases"].map(host => nativeAsset.replace("https://github.com", host)),
    nativeAsset + "?token=x", nativeAsset + "#x", nativeAsset + "/", nativeAsset.slice(0, -1),
    nativeFiles.replace("12345", "0") + "a", nativeFiles.replace("12345", "-1") + "a",
    ...["", ".", "%2e.", "../a", "a/b", "a\\b", "a%2fb", "a%5Cb", "a%", "a%ff", "a%0Ab", "a\0b", "x?y", "x#y"].map(name => nativeFiles + name),
  ]) {
    assert.equal(githubAttachmentReference(raw), undefined, raw);
    assert.deepEqual(githubAttachmentReferences("[file](" + raw + ")").urls, [], raw);
  }
});

test("native attachments: only active persisted records may carry strictly bounded outcomes", () => {
  const { body: _body, ...message } = issueAction("attached");
  const artifact = { digest: "a".repeat(64), size: 10_000_001, fileName: "photo.png" };
  const available = { status: "available", url: nativeAsset, artifact } as const;
  const missing = { status: "unavailable", reason: "limit", url: nativeFiles + "a.pdf" } as const;
  const source = { ...message, provider: "github" as const, attachments: { accountId: "bot", items: [available, missing], omitted: 0 } };
  const check = (items: unknown[], omitted = 0, accountId = "bot") =>
    validateGitHubRecord({ source: { ...source, attachments: { accountId, items, omitted } } }, message.id, {});
  assert.equal(validSource(source, message.id), false);
  check(source.attachments.items);
  assert.deepEqual(githubFiles(source), [artifact]);
  assert.throws(() => check([available], 0, "reaction:fake"));
  assert.throws(() => check([], 0));
  assert.throws(() => check([available], 1));
  assert.throws(() => check([available, available]));
  assert.throws(() => check([available, { ...available, url: missing.url }]));
  assert.throws(() => check([{ ...available, artifact: { ...artifact, size: 0 } }]));
  assert.throws(() => check([{ ...missing, artifact }]));
  assert.throws(() => check([{ ...missing, reason: "unknown" }]));
  assert.throws(() => check([{ ...missing, url: nativeAsset + "?secret" }]));
});
