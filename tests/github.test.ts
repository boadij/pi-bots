import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Github, GithubError } from "../extensions/github.ts";

interface Response {
  args?: string[];
  value: unknown;
  status?: number;
  headers?: string[];
  plain?: boolean;
  exit?: number;
  queryParts?: string[];
  refreshType?: string;
  overflow?: boolean;
  raw?: string;
  stderr?: string;
  token?: string;
}
async function fixture(t: TestContext, responses: Response[]) {
  const dir = await mkdtemp(join(tmpdir(), "pi-bots-gh-"));
  const previous = process.env.PATH;
  process.env.PATH = dir + delimiter + previous;
  t.after(async () => {
    process.env.PATH = previous;
    try { assert.deepEqual(JSON.parse(await readFile(join(dir, "responses.json"), "utf8")), []); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  await writeFile(join(dir, "responses.json"), JSON.stringify(responses));
  await writeFile(join(dir, "gh"), [
    "#!" + process.execPath,
    'const fs = require("node:fs");',
    'const queue = JSON.parse(fs.readFileSync("responses.json", "utf8"));',
    'const response = queue.shift();',
    'if (!response || !response.args?.every(arg => process.argv.slice(2).includes(arg))) process.exit(90);',
    'if (response.token !== undefined && ((process.env.GH_TOKEN ?? "") !== response.token || process.argv.includes(response.token))) process.exit(93);',
    'if (response.queryParts && !response.queryParts.every(part => process.argv.some(arg => arg.startsWith("query=") && arg.includes(part)))) process.exit(91);',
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
  ].join("\n"), { mode: 0o700 });
  return new Github(dir);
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
  assert.deepEqual(await gh.scan(repo, "issues", { handle: "@bot", sources: ["issue"] }), { messages: [], rejectedEdits: 3 });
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
  const token = (raw: string): Response => ({ args: ["auth", "token", "--hostname", "github.com"], token: "synthetic-ambient", value: null, plain: true, raw });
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

test("child-process debug logging refuses gh before spawn without disclosing credentials", async t => {
  const token = "synthetic-child-debug-token";
  const viewer = { id: "U_sender", login: "sender" };
  await fixture(t, [
    { args: ["auth", "token"], value: null, plain: true, raw: token },
    { args: ["user"], value: viewer, token },
    { ...gql({ viewer }), token },
  ]);
  const script = [
    "import { Github, GithubError } from " + JSON.stringify(new URL("../extensions/github.ts", import.meta.url).href),
    "try { console.log((await (await new Github(process.argv[1]).pin()).account()).id); }",
    "catch (error) { console.error(error instanceof GithubError ? error.message : 'Unexpected error'); process.exitCode = 1; }",
  ].join(String.fromCharCode(10));
  const path = process.env.PATH!;
  const cwd = path.split(delimiter)[0];
  for (const mode of ["CHILD_PROCESS", "http,child_*"]) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, cwd], {
      encoding: "utf8", env: { PATH: path, NODE_DEBUG: mode, GH_TOKEN: token },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(token), false, "stderr must not contain the synthetic credential");
    assert.equal(result.stderr.trim(), "GitHub CLI disabled while Node child-process debug logging is enabled");
  }
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, cwd], {
    encoding: "utf8", env: { PATH: path, NODE_DEBUG: "http" },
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
