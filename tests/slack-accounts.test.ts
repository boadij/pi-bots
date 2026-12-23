import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SlackAccounts, slackConfig, verifySlackAccess, verifySlackSender } from '../extensions/slack/accounts.ts';
import { SlackClient } from '../extensions/slack/slack.ts';
import { BotStorageError } from '../extensions/core/bot-ownership.ts';

const key = 'T1-A1', botToken = 'xoxb-fixture', appToken = 'xapp-fixture';
const expected = { teamId: 'T1', appId: 'A1' };
const account = { ...expected, botId: 'B1', userId: 'U1', name: 'Orbit' };
const operatorId = 'U2';
const destination = { sessionId: 'one' };
const dm = { id: 'D1', is_im: true, is_archived: false, user: operatorId };
const human = { id: operatorId, team_id: 'T1', deleted: false, is_bot: false, is_app_user: false };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-slack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accounts = new SlackAccounts(dir);
  const native = {
    auth: { team_id: 'T1', bot_id: 'B1', user_id: 'U1' },
    bot: { id: 'B1', app_id: 'A1', user_id: 'U1', deleted: false, name: 'Orbit' },
    channels: [] as unknown[], channel: { ...dm } as Record<string, unknown>, user: { ...human }, hello: 'A1', stopped: 0,
  };
  t.mock.method(SlackClient.prototype, 'request', (async (method, options) => {
    options.fence();
    switch (method) {
      case 'auth.test': return native.auth;
      case 'bots.info': assert.equal(options.body?.bot, native.auth.bot_id); return { bot: native.bot };
      case 'users.info': return { user: native.user };
      case 'files.info': return { file: { id: 'F1', name: 'a', size: 2, ims: [dm.id],
        url_private_download: 'https://files.slack.com/files-pri/T1-F1/download/a' } };
      case 'conversations.open': return { channel: { id: dm.id } };
      case 'conversations.list': return { channels: native.channels, response_metadata: { next_cursor: 'more' } };
      case 'conversations.info': return { channel: native.channel };
      default: throw new Error('Unexpected request');
    }
  }) satisfies SlackClient['request']);
  let socket: Parameters<SlackClient['socket']>[0];
  t.mock.method(SlackClient.prototype, 'socket', (async options => {
    options.fence();
    if (options.appId !== native.hello) throw new Error('Wrong hello');
    socket = options;
    return { async stop() { native.stopped++; } };
  }) satisfies SlackClient['socket']);
  async function register() {
    assert.deepEqual(await accounts.importTokens(botToken, appToken, { expected }), account);
    return accounts.bindingSnapshot(key);
  }
  return { dir, accounts, native, register, socket: () => socket };
}

test('Slack registration joins exact auth, bot and app hello identities before private storage', async t => {
  const { dir, accounts, native, register } = fixture(t);
  await assert.rejects(accounts.importTokens('xoxp-manager', appToken));
  await assert.rejects(accounts.importTokens(botToken, appToken, { expected: { ...expected, teamId: 'T2' } }));
  native.bot.user_id = 'U2';
  await assert.rejects(register());
  native.bot.user_id = 'U1';
  native.hello = 'A2';
  await assert.rejects(register(), /Wrong hello/);
  assert.deepEqual(accounts.staleLocks(), []);
  assert.deepEqual(accounts.list(), []);
  native.hello = 'A1';
  const snapshot = await register();
  assert.equal(native.stopped, 1);
  assert.equal(snapshot.configuration.policy, undefined);
  assert.deepEqual(accounts.list(), [account]);
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture/);
  assert.throws(() => accounts.bindingSnapshot('../T1-A1'));
  await assert.rejects(register(), /already registered/);
  if (process.platform !== 'win32') {
    chmodSync(join(dir, 'pi-bots', 'slack', 'account-' + key), 0o644);
    assert.throws(() => accounts.list(), /storage/);
  }
});

test('Slack replacement preserves the complete native identity, policy and assignment but fences old credentials', async t => {
  const { accounts, native, register } = fixture(t);
  const s = await register();
  const policy = await accounts.pair(s, operatorId);
  const replace = await accounts.claimBinding(s, destination, policy);
  const { authority } = accounts.connect(replace);
  native.auth.bot_id = native.bot.id = 'B2';
  await assert.rejects(accounts.importTokens(botToken, appToken, { replace }));
  native.auth.bot_id = native.bot.id = 'B1';
  native.auth.user_id = native.bot.user_id = 'U3';
  await assert.rejects(accounts.importTokens(botToken, appToken, { replace }));
  native.auth.user_id = native.bot.user_id = 'U1';
  authority.fence();
  await accounts.importTokens('xoxb-new', 'xapp-new', { replace });
  assert.throws(authority.fence);
  const current = accounts.bindingSnapshot(key);
  assert.notEqual(current.generation, replace.generation);
  assert.deepEqual(current.configuration, replace.configuration);
  assert.deepEqual(current.reservation, replace.reservation);
  assert.doesNotMatch(JSON.stringify(slackConfig(current)), /xapp|xoxb/);
});

test('Slack revisions, session-file changes and confirmed moves fence listeners and stale cleanup', async t => {
  const { accounts, register, dir } = fixture(t);
  const s = await register();
  const policy = await accounts.pair(s, operatorId);
  const claim = await accounts.claimBinding(s, destination, policy);
  const bound = await accounts.bindSessionFile(claim, { ...claim.reservation!, sessionFile: join(dir, 'session') });
  await assert.rejects(accounts.open(claim));
  const runtime = await accounts.open(bound);
  assert.equal(runtime.fence(), true);
  await assert.rejects(accounts.importTokens(botToken, appToken, { replace: bound }));
  await assert.rejects(accounts.release(bound));
  await assert.rejects(accounts.claimBinding(bound, { sessionId: 'two' }, policy));
  const saved = await accounts.savePolicy(bound, { ...policy, writesEnabled: false });
  assert.equal(runtime.fence(), false);
  await assert.rejects(accounts.withAuthority(bound, () => assert.fail()));
  const moved = await accounts.claimBinding(saved, { sessionId: 'two' }, policy);
  assert.notEqual(moved.reservation?.assignmentId, saved.reservation?.assignmentId);
  const next = await accounts.open(moved);
  await runtime.close();
  assert.equal(next.fence(), true);
  await next.close();
  await assert.rejects(accounts.release(saved));
  await accounts.release(moved);
  await accounts.remove(accounts.bindingSnapshot(key));
  assert.deepEqual(accounts.list(), []);
});

test('Slack downloads use only the held bot credential under both runtime and caller authority', async t => {
  const { accounts, register } = fixture(t);
  const s = await register();
  const operation = await accounts.open(await accounts.claimBinding(s, destination, await accounts.pair(s, operatorId)));
  const input = { channelId: dm.id, id: 'F1', name: 'a', size: 2 };
  const caller = { signal: new AbortController().signal, fence() {} };
  const headers: unknown[] = [];
  t.mock.method(https, 'request', (options: https.RequestOptions) => {
    headers.push(options.headers);
    throw new Error('Simulated transport failure');
  });
  await assert.rejects(operation.download(input, 2, caller), /Slack request failed/);
  assert.deepEqual(headers, [{ Authorization: 'Bearer ' + botToken }]);
  await assert.rejects(operation.download(input, 2, { ...caller, fence() { throw new Error('revoked'); } }), /revoked/);
  await assert.rejects(operation.download(input, 2, { ...caller, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await operation.close();
  await assert.rejects(operation.download(input, 2, caller), /changed/);
  assert.equal(headers.length, 1);
});

test('Slack imported challenge accepts only the native human in the matching operator IM, without granting access', async t => {
  const { accounts, register, socket, native } = fixture(t);
  const s = await register();
  let acked = 0;
  const result = await accounts.pair(s, code => {
    const event = { type: 'message', user: operatorId, text: code, channel: dm.id, channel_type: 'im', ts: '1700000000.000001' };
    const body = { type: 'event_callback', event_id: 'Ev1', team_id: 'T1', api_app_id: 'A1', event };
    for (const candidate of [{ ...body, team_id: 'T2' }, { ...body, event: { ...event, text: 'wrong' } },
      { ...body, event: { ...event, bot_id: 'B2' } }, body]) {
      void socket().dispatch({ type: 'events_api', body: candidate, envelope_id: 'one', async ack() { acked++; } });
    }
  });
  assert.equal(acked, 1);
  assert.equal(native.stopped, 2);
  assert.equal(result.operatorId, operatorId);
  assert.deepEqual(result.channels, [{ channelId: dm.id, mode: 'addressed' }]);
  assert.deepEqual(accounts.bindingSnapshot(key), s);
  const controller = new AbortController();
  await assert.rejects(accounts.pair(s, () => controller.abort(), controller.signal), { name: 'AbortError' });
  assert.equal(native.stopped, 3);
  assert.deepEqual(accounts.staleLocks(), []);
  native.channel.user = 'U3';
  await assert.rejects(accounts.pair(s, operatorId));
  await assert.rejects(accounts.claimBinding(s, destination, result));
  assert.equal(accounts.reservation(key), undefined);
});

test('Slack channel pages expose only safe member channels and joinable public channels under current ownership', async t => {
  const { accounts, register, native } = fixture(t);
  const snapshot = await register();
  const signal = new AbortController().signal;
  await assert.rejects(accounts.listChannels(snapshot, '', signal), /assignment/);
  const policy = await accounts.pair(snapshot, operatorId);
  await accounts.claimBinding(snapshot, destination, policy);
  const bound = accounts.bindingSnapshot(key);
  const channel = { id: 'C1', name: 'projects', is_channel: true, is_private: false, is_im: false,
    is_archived: false, is_mpim: false, is_shared: false, is_member: false };
  native.channels = [dm, channel, { ...channel, id: 'G2', is_private: true, is_member: true },
    ...[{ is_member: undefined }, { is_private: true }, { is_shared: true }, { is_archived: true }, { is_mpim: true },
      { is_ext_shared: true }, { is_pending_ext_shared: true }, { context_team_id: 'T2' }, { id: 'G3' }, { id: 'D3' },
      { is_channel: false }, { is_im: true }].map(change => ({ ...channel, ...change }))];
  assert.deepEqual(await accounts.listChannels(bound, '', signal), { next: 'more', channels: [
    { id: 'C1', name: 'projects', private: false, join: true }, { id: 'G2', name: 'projects', private: true, join: false },
  ] });
  native.channels = [dm, { ...dm, id: 'D2', user: 'U3' }];
  const noDm = await accounts.savePolicy(bound, { ...policy, channels: [] });
  assert.deepEqual((await accounts.listChannels(noDm, '', signal)).channels.map(c => c.id), ['D1']);
  await accounts.release(noDm);
  await assert.rejects(accounts.listChannels(noDm, '', signal), /assignment/);
});

test('Slack native access fails closed for ambiguous peers, shared or inaccessible channels and damaged policy', async t => {
  const { accounts, register, native, dir } = fixture(t);
  const s = await register();
  const { bot, authority } = accounts.connect(s);
  native.user.is_app_user = true;
  assert.equal(await verifySlackSender(bot, s, { user: operatorId }, authority), undefined);
  native.user.is_app_user = false;
  const channel = { id: 'C1', is_im: false, is_archived: false, is_mpim: false, is_channel: true, is_shared: false, is_member: true };
  const check = () => verifySlackAccess(bot, { ...s, operatorId }, channel.id, authority);
  for (const change of [{ is_member: false }, { is_mpim: true }, { is_shared: true }, { context_team_id: 'T3' }, { is_archived: true }]) {
    native.channel = { ...channel, ...change };
    assert.equal(await check(), false);
  }
  native.channel = channel;
  assert.equal(await check(), true);
  unlinkSync(join(dir, 'pi-bots', 'slack', 'config-' + key));
  assert.throws(authority.fence);
  assert.throws(() => accounts.bindingSnapshot(key));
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
  assert.equal(existsSync(join(base, 'slack')), false);
  chmodSync(dir, 0o700);
  assert.deepEqual(accounts.list(), []);
  assert.equal(statSync(join(base, 'slack')).mode & 0o777, 0o700);
});
