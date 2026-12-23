import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DiscordAccounts, discordConfig, type DiscordVerify } from '../extensions/discord/accounts.ts';
import type { DiscordPolicy } from '../extensions/discord/model.ts';
import { BotStorageError } from '../extensions/core/bot-ownership.ts';

const botId = '18014398509481985';
const user = { id: botId, username: 'Orbit', bot: true };
const application = { id: '18014398509481986', bot: user, owner: { id: '123' }, flags: 1 << 19 };
const verify: DiscordVerify = async () => ({ user, application });
const policy: DiscordPolicy = { operatorId: '123', senderIds: [], channels: [{ channelId: '234', mode: 'addressed' }],
  writesEnabled: true, uploadsEnabled: false, activityEnabled: false };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-discord-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, accounts: new DiscordAccounts(dir), other: new DiscordAccounts(dir) };
}

test('Discord import checks native identities, never grants owner access and keeps credentials out of snapshots and errors', async t => {
  const { accounts } = fixture(t);
  const token = 'fixture-token';
  await assert.rejects(accounts.importToken(token, async () => { throw new Error(token); }), /Cannot verify Discord bot and application. Check the token and connection.$/);
  await assert.rejects(accounts.importToken(token, async () => ({ user, application: { ...application, bot: { id: '9' } } })), /matching/);
  await assert.rejects(accounts.importToken(token, async () => ({ user: { ...user, bot: false }, application })), /matching/);
  assert.deepEqual(accounts.list(), []);
  const identity = await accounts.importToken(token, verify);
  assert.equal(identity.ownerId, '123');
  assert.equal(identity.messageContent, true);
  const snapshot = accounts.bindingSnapshot(botId);
  assert.equal(snapshot.applicationId, application.id);
  assert.equal(snapshot.configuration.policy, undefined);
  assert.throws(() => discordConfig(snapshot));
  assert.doesNotMatch(JSON.stringify([snapshot, accounts.list(), identity]), /fixture-token/);
  const team = await accounts.inspect(snapshot, async () => ({ user, application: { ...application,
    flags: 0, team: {}, interactions_endpoint_url: 'https://example.invalid' } }));
  assert.equal(team.ownerId, undefined);
  assert.equal(team.messageContent, false);
  assert.equal(team.externalInteractions, true);
  await assert.rejects(accounts.importToken('new', async () => ({ user, application: { ...application, id: '3' } }), { replaceBotId: botId }), /changed/);
  assert.deepEqual(accounts.bindingSnapshot(botId), snapshot);
});

test('Discord reassignment, policy edits and credential rotation fence old operations across sessions', async t => {
  const { accounts, other } = fixture(t);
  await accounts.importToken('fixture', verify);
  const first = await accounts.claimBinding(accounts.bindingSnapshot(botId), { sessionId: 'one' }, policy);
  const operation = await accounts.open(first, verify);
  const canSubmit = operation.connect((_token, fence) => fence);
  assert.equal(canSubmit(), true);
  await assert.rejects(other.importToken('new', verify, { replaceBotId: botId }), /Stop/);
  await assert.rejects(other.claimBinding(first, { sessionId: 'two' }, policy), /operation changed/);
  const second = await other.claimBinding(other.bindingSnapshot(botId), { sessionId: 'two' }, policy);
  assert.notEqual(discordConfig(first).assignmentId, discordConfig(second).assignmentId);
  assert.deepEqual(second.configuration, first.configuration);
  assert.equal(canSubmit(), false);
  const next = await other.open(second, verify);
  await operation.close();
  assert.equal(next.fence(), true);
  await assert.rejects(accounts.release(first), /changed/);
  const edited = await other.savePolicy(second, { ...policy, writesEnabled: false });
  assert.equal(next.fence(), false);
  await next.close();
  const restored = await other.savePolicy(edited, policy);
  await assert.rejects(accounts.withAuthority(second, () => assert.fail('stale revision')), /changed/);
  await other.importToken('new', verify, { replaceBotId: botId });
  await assert.rejects(accounts.open(restored, verify), /changed/);
  const current = accounts.bindingSnapshot(botId);
  assert.deepEqual(current.configuration, restored.configuration);
  await accounts.release(current);
  await accounts.remove(accounts.bindingSnapshot(botId));
  await accounts.importToken('fixture', verify);
  assert.equal(accounts.bindingSnapshot(botId).configuration.policy, undefined);
});

test('only the idle matching Discord assignment can bind its first transcript without reassignment', async t => {
  const { dir, accounts, other } = fixture(t);
  await accounts.importToken('fixture', verify);
  const first = await accounts.claimBinding(accounts.bindingSnapshot(botId), { sessionId: 'one' }, policy);
  const owner = { sessionId: 'one', assignmentId: discordConfig(first).assignmentId, sessionFile: join(dir, 'one.jsonl') };
  const operation = await accounts.open(first, verify);
  await assert.rejects(other.bindSessionFile(first, owner), /changed/);
  await operation.close();
  await assert.rejects(other.bindSessionFile(first, { ...owner, sessionId: 'two' }), /changed/);
  await assert.rejects(other.bindSessionFile(first, { ...owner, assignmentId: first.generation }), /changed/);
  const bound = await accounts.bindSessionFile(first, owner);
  assert.deepEqual(other.reservation(botId), owner);
  assert.deepEqual(discordConfig(bound), discordConfig(first));
  await assert.rejects(other.open(first, verify), /changed/);
  await assert.rejects(other.bindSessionFile(bound, { ...owner, sessionFile: join(dir, 'other.jsonl') }), /changed/);
  await (await other.open(bound, verify)).close();
});

test('missing initialized Discord policy blocks a live operation and cannot silently reset access', async t => {
  const { dir, accounts } = fixture(t);
  await accounts.importToken('fixture', verify);
  const first = await accounts.claimBinding(accounts.bindingSnapshot(botId), { sessionId: 'one' }, policy);
  const operation = await accounts.open(first, verify);
  unlinkSync(join(dir, 'pi-bots', 'discord', 'config-' + botId));
  assert.equal(operation.fence(), false);
  await operation.close();
  await assert.rejects(accounts.importToken('new', verify, { replaceBotId: botId }), /storage/);
});

test('exposed pair fails closed before provider creation; a private parent accepts a broad owned base', { skip: process.platform === 'win32' }, t => {
  const { dir, accounts } = fixture(t);
  const base = join(dir, 'pi-bots');
  mkdirSync(base);
  chmodSync(base, 0o777);
  chmodSync(dir, 0o755);
  assert.throws(() => accounts.list(), (error: unknown) => {
    assert.ok(error instanceof BotStorageError);
    assert.equal(error.reason, 'exposed-base');
    assert.match(error.message, /allows other writers/);
    assert.ok(!error.message.includes(dir));
    return true;
  });
  assert.equal(existsSync(join(base, 'discord')), false);
  chmodSync(dir, 0o700);
  assert.deepEqual(accounts.list(), []);
  assert.equal(statSync(join(base, 'discord')).mode & 0o777, 0o700);
});
