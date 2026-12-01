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
  value: ids.map(node_id => ({ node_id, body, ...(node_id === "legacy-pr" ? { pull_request: {} } : {}) })),
  headers: next ? ['Link: <https://api.github.com/resource?page=2>; rel="next"'] : [],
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
    gql({ nodes: [content("I_new", { __typename: "Issue", number: 2 })] }, "ids[]=legacy-issue"),
    rest("issues", 2, ["legacy-pr"], false, "state=all"),
    gql({ nodes: [content("PR_new", { __typename: "PullRequest", number: 3 })] }, "ids[]=legacy-pr"), verified(),
    verified(), rest("issues/comments", 1, ["legacy-comment", "legacy-pr-comment"]),
    gql({ nodes: [content("IC_new", { __typename: "IssueComment", issue: { number: 2 }, pullRequest: null }),
      content("PRC_new", { __typename: "IssueComment", issue: { number: 3 }, pullRequest: { number: 3 } })] }, "ids[]=legacy-comment", "ids[]=legacy-pr-comment"), verified(),
  ]);
  const a = await gh.scan(repo, "issues", { since: date, sources: ["issue", "pull_request"], candidate: b => b.includes("@bot") });
  const b = await gh.scan(repo, "issue_comments", { sources: ["issue_comment", "pull_request_comment"] });
  assert.deepEqual([...a.messages, ...b.messages].map(m => [m.id, m.source, m.thread, m.body, m.author.id]), [
    ["I_new", "issue", { repositoryId: repo.id, kind: "issue", number: 2 }, body, "U_sender"],
    ["PR_new", "pull_request", { repositoryId: repo.id, kind: "pull_request", number: 3 }, body, "U_sender"],
    ["IC_new", "issue_comment", { repositoryId: repo.id, kind: "issue", number: 2 }, body, "U_sender"],
    ["PRC_new", "pull_request_comment", { repositoryId: repo.id, kind: "pull_request", number: 3 }, body, "U_sender"],
  ]);
});

test("rejects edited and unverifiable candidates and ignores non-user authors", async t => {
  const base = { __typename: "Issue", number: 2 };
  const gh = await fixture(t, [verified(), rest("issues", 1, ["a", "b", "c", "d"]), gql({ nodes: [
    content("a", { ...base, lastEditedAt: later }), content("b", { ...base, lastEditedAt: undefined }),
    content("c", { ...base, editor: undefined }), content("d", { ...base, author: { __typename: "Bot", id: "B", login: "sender" } }),
  ] }), verified()]);
  assert.deepEqual(await gh.scan(repo, "issues", { sources: ["issue"] }), { messages: [], rejectedEdits: 3 });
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
  const result = await gh.scan(repo, "reviews", { sources: ["review", "review_comment"] });
  assert.deepEqual(result.messages.map(m => [m.id, m.source, m.thread.number, m.publishedAt]), [
    ["review", "review", 10, later], ["line", "review_comment", 10, later],
  ]);
  assert.deepEqual((await gh.scan(repo, "review_comments", { sources: ["review_comment"] })).messages, [result.messages[1]]);
});

test("discussion and nested pages preserve the reply's own author and thread", async t => {
  const gh = await fixture(t, [verified(), gql({ node: { id: repo.id, discussions: conn([
    content("topic", { number: 8, comments: conn([content("comment", { replies: conn([], "reply-cursor") })], "comment-cursor") }),
  ], "discussion-cursor") } }),
  gql({ node: { id: "comment", replies: conn([content("reply", { author: { __typename: "User", login: "other", id: "U_other" } })]) } }, "after=reply-cursor"),
  gql({ node: { id: "topic", comments: conn([]) } }, "after=comment-cursor"),
  gql({ node: { id: repo.id, discussions: conn([]) } }, "after=discussion-cursor"),
  ]);
  const result = await gh.scan(repo, "discussions", { sources: ["discussion", "discussion_comment"] });
  assert.deepEqual(result.messages.map(m => [m.source, m.id, m.author.id, m.thread.number]), [
    ["discussion", "topic", "U_sender", 8], ["discussion_comment", "comment", "U_sender", 8], ["discussion_comment", "reply", "U_other", 8],
  ]);
});

test("rejects partial GraphQL and REST scans; respects retry-after and sanitizes errors", async t => {
  const gh = await fixture(t, [verified(), rest("issues", 1, ["one"], true),
    gql({ nodes: [content("one", { number: 2, __typename: "Issue" })] }),
    { args: ["page=2"], value: { message: "private-token" }, headers: ["Retry-After: 30"], status: 429, exit: 1 },
    verified(), { ...gql({ node: { id: repo.id, discussions: conn([]) } }), value: { data: {}, errors: [{ message: "private-body" }] } },
  ]);
  const start = Date.now();
  await assert.rejects(gh.scan(repo, "issues", { sources: ["issue"] }), (e: unknown) =>
    e instanceof GithubError && e.status === 429 && (e.retryAt ?? 0) >= start + 30_000 && !e.message.includes("private"));
  await assert.rejects(gh.scan(repo, "discussions", { sources: ["discussion"] }), /incomplete results/i);
});

test("rejects a repository name rebound to a different ID and foreign hydrated content", async t => {
  const gh = await fixture(t, [gql({ repository: { ...repository, id: "different" } }),
    verified(), rest("issues", 1, ["wrong-repo"]), gql({ nodes: [content("wrong", { __typename: "Issue", repository: { id: "different" } })] }),
  ]);
  await assert.rejects(gh.scan(repo, "issues", { sources: ["issue"] }), /repository identity changed/i);
  await assert.rejects(gh.scan(repo, "issues", { sources: ["issue"] }), /candidate repository identity mismatch/i);
});

test("preflight probes enabled groups and distinguishes disabled discussions from permission failures", async t => {
  const gh = await fixture(t, [
    { args: ["user"], value: { login: "sender" } }, gql({ viewer: { login: "sender", id: "U_sender" } }),
    gql({ repository: { ...repository, hasDiscussionsEnabled: false } }),
    { args: ["repos/example/project/issues", "per_page=1"], value: {}, status: 403, exit: 1 },
  ]);
  assert.deepEqual(await gh.preflight(repo, ["issue", "discussion"]), { discussionsEnabled: false, degraded: ["issues unavailable (HTTP 403)"] });
});

test("stalled nested cursors and aborted scans cannot return successful empty results", async t => {
  const stalled = { node: { id: repo.id, discussions: conn([], "same-cursor") } };
  const gh = await fixture(t, [verified(), gql(stalled), gql(stalled, "after=same-cursor")]);
  await assert.rejects(gh.scan(repo, "discussions", { sources: ["discussion"] }), /cursor did not advance/i);
  const signal = AbortSignal.abort(new Error("session stopped"));
  await assert.rejects(gh.scan(repo, "discussions", { sources: ["discussion"], signal }), /session stopped/i);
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
  const result = await gh.scan(repo, "discussions", { sources: ["discussion", "discussion_comment"] });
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
  const options = () => ({ signal, sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[], candidate: (value: string) => value.includes("@bot") });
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
  const options = { signal: new AbortController().signal,
    sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[], candidate: (value: string) => value.includes("@bot") };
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
  const options = { signal: new AbortController().signal, sources: ["discussion", "discussion_comment"] as ("discussion" | "discussion_comment")[] };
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
  const options = { signal: new AbortController().signal, sources: ["review", "review_comment"] as ("review" | "review_comment")[] };
  await assert.rejects(gh.scan(repo, "reviews", options), GithubError);
  assert.deepEqual((await gh.scan(repo, "reviews", options)).messages.map(message => message.id), ["summary", "inline"]);
});

test("nested retry progress is discarded on scope change or poll abort", async t => {
  const empty = gql({ node: { id: repo.id, discussions: conn([]) } }, "id=" + repo.id);
  const gh = await fixture(t, [verified(), initialDiscussion(), limited("after=comments-next"), verified(), empty,
    verified(), initialDiscussion(), limited("after=comments-next"), verified(), empty,
  ]);
  const controller = new AbortController();
  const options = { signal: controller.signal, sources: ["discussion_comment"] as "discussion_comment"[] };
  await assert.rejects(gh.scan(repo, "discussions", options), GithubError);
  assert.deepEqual((await gh.scan(repo, "discussions", { ...options, sources: ["discussion"] })).messages, []);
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
  const result = await gh.scan(repo, "review_comments", { sources: ["review_comment"], candidate: b => b.includes("@bot") });
  assert.deepEqual(result.messages.map(m => [m.id, m.publishedAt]), [["explicit", later]]);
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
  await op.scan(repo, "issues", { sources: ["issue"] });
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
  const options = { signal: new AbortController().signal, sources: ["discussion", "discussion_comment"] as const };
  const scanOptions = { ...options, sources: [...options.sources] };
  await assert.rejects((await gh.pin()).scan(repo, "discussions", scanOptions), (e: unknown) => e instanceof GithubError && e.status === 429);
  assert.deepEqual((await (await gh.pin()).scan(repo, "discussions", scanOptions)).messages, []);
});
