import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BotRegistry } from "../extensions/core/bot-ownership.ts";
import { GitHubAccounts } from "../extensions/github/accounts.ts";
import { type GitHubRegistration, isGitHubUuid } from "../extensions/github/model.ts";

const draft: Omit<GitHubRegistration, "botId" | "revision"> = {
  displayName: "@bot",
  account: { id: "stable-account", login: "operator" },
  accountLogin: "operator",
  policy: {
    handle: "@bot",
    repositories: [{ id: "repository", nameWithOwner: "owner/repo" }],
    authors: [{ id: "stable-account", login: "operator" }],
    sources: ["issue_comment"],
    writesEnabled: false,
    contextEnabled: false,
    pollIntervalSeconds: 30,
    receiptLabelSuffix: "exact",
  },
};
const owner = (sessionId: string) => ({ sessionId, assignmentId: randomUUID() });
const live = () => {};

function fixture(t: TestContext) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-bots-gh-registry-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  return { accounts: new GitHubAccounts(agentDir), store: new BotRegistry(agentDir, "github", isGitHubUuid) };
}

test("identical GitHub registrations have distinct owners and exact revision and operation fences", async t => {
  const { accounts } = fixture(t);
  const a = await accounts.createVerified(draft);
  const b = await accounts.createVerified(draft);
  assert.notEqual(a.registration.botId, b.registration.botId);
  assert.equal(accounts.list().length, 2);
  assert.deepEqual(a.registration.policy, draft.policy);
  const first = await accounts.claimBinding(a, owner("a"), live);
  await assert.rejects(accounts.claimBinding(b, owner("a"), live), /already has another/);
  const second = await accounts.claimBinding(b, owner("b"), live);
  await assert.rejects(accounts.claimBinding(second, owner("other"), live), /changed/);
  const operation = await accounts.open(first, live);
  assert.equal(operation.fence(), true);
  await assert.rejects(accounts.release(first, live), /changed/);
  await operation.close();
  assert.equal(operation.fence(), false);
  const edited = await accounts.savePolicy(first, { ...draft, displayName: "New name" }, live);
  assert.notEqual(edited.registration.revision, first.registration.revision);
  await assert.rejects(accounts.open(first, live), /changed/);
  await assert.rejects(accounts.removeRegistration(edited), /changed/);
  await accounts.release(edited, live);
  const disconnected = accounts.bindingSnapshot(a.registration.botId);
  assert.equal(disconnected.reservation, undefined);
  assert.equal(disconnected.registration.displayName, "New name");
  await accounts.removeRegistration(disconnected);
  assert.deepEqual(accounts.list(), [second]);
});

test("adoption resumes after the exact owner write, never overwriting a mismatch", async t => {
  const { accounts, store } = fixture(t);
  const registration = { ...draft, botId: randomUUID(), revision: randomUUID() };
  const expected = owner("legacy");
  store.mutate(() => store.prepareClaim(registration.botId, expected, {})());
  assert.throws(() => accounts.bindingSnapshot(registration.botId), /changed/);
  await assert.rejects(accounts.adopt(registration, owner("legacy"), live), /changed/);
  const adopted = await accounts.adopt(registration, expected, live);
  assert.deepEqual(await accounts.adopt(registration, expected, live), adopted);
  await assert.rejects(accounts.adopt({ ...registration, revision: randomUUID() }, expected, live), /changed/);
  assert.deepEqual(accounts.bindingSnapshot(registration.botId), adopted);
});

test("registry recovery leaves a partial adoption intact and refuses a live or replaced lock", async t => {
  const { accounts, store } = fixture(t);
  const registration = { ...draft, botId: randomUUID(), revision: randomUUID() };
  const expected = owner("legacy");
  store.mutate(() => store.prepareClaim(registration.botId, expected, {})());
  const pid = 0x7ffffffe;
  store.write("registry.lock", { nonce: randomUUID(), pid });
  const [observed] = accounts.staleLocks();
  assert.ok(observed);
  assert.throws(() => store.mutate(() => assert.fail("busy registry admitted a writer")), /registry is busy/);
  assert.deepEqual(store.reservation(registration.botId), expected);
  assert.equal(store.read("config-" + registration.botId), undefined);

  store.write("registry.lock", { nonce: randomUUID(), pid: process.pid }, true);
  assert.throws(() => accounts.recoverLock(observed), /changed/);
  const [liveLock] = accounts.staleLocks();
  assert.ok(liveLock);
  assert.throws(() => accounts.recoverLock(liveLock), /changed/);
  assert.deepEqual(accounts.registryLock(), liveLock);

  store.write("registry.lock", { nonce: randomUUID(), pid }, true);
  const [stoppedLock] = accounts.staleLocks();
  assert.ok(stoppedLock);
  accounts.recoverLock(stoppedLock);
  assert.equal(accounts.registryLock(), undefined);
  assert.deepEqual(store.reservation(registration.botId), expected);
  assert.equal(store.read("config-" + registration.botId), undefined);
  assert.deepEqual((await accounts.adopt(registration, expected, live)).reservation, expected);
  assert.deepEqual(store.reservations(), [{ botId: registration.botId, reservation: expected }]);
});

test("registry discovery uses UUIDs and invalid profile evidence fails closed", async t => {
  const { accounts, store } = fixture(t);
  const snapshot = await accounts.createVerified(draft);
  const botId = snapshot.registration.botId;
  store.write("owner-123", owner("foreign"));
  store.write("owner-" + botId.replaceAll("-", ""), owner("noncanonical"));
  assert.equal(isGitHubUuid(botId + "\n"), false);
  assert.deepEqual(store.reservations(), []);
  const assigned = await accounts.claimBinding(snapshot, owner("original"), live);
  assert.deepEqual(store.reservations(), [{ botId, reservation: assigned.reservation }]);
  assert.throws(() => store.operationLock("runtime-123"), /Invalid bot lock name/);
  const invalidPolicy = { ...draft.policy, contextSince: "2026-01-01T00:00:00.000Z" };
  await assert.rejects(accounts.createVerified({ ...draft, policy: invalidPolicy }), /storage is invalid/);
  writeFileSync(join(store.root, "config-" + botId), "{");
  assert.throws(() => accounts.bindingSnapshot(botId), /storage is invalid/);
  assert.deepEqual(store.reservations(), [{ botId, reservation: assigned.reservation }]);
});
