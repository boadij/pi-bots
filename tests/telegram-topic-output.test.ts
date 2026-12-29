import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TelegramAccounts } from '../extensions/telegram/accounts.ts';
import { TopicBudget, TopicOutput, TopicRenamer, topicColor, topicLink, topicTitle } from '../extensions/telegram/topic-output.ts';
import { TelegramError, telegramTopicColors } from '../extensions/telegram/telegram.ts';

const yes = () => true;
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'topic-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  const state = { enabled: true, webhook: '', writer: true, flood: false, after: (_method: string) => {} };
  const accounts = new TelegramAccounts(dir, async url => {
    const method = String(url).split('/').at(-1)!;
    requests.push(method);
    state.after(method);
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 100, is_bot: true, first_name: 'Sample',
      username: 'SampleBot', has_topics_enabled: state.enabled, can_join_groups: true, can_read_all_group_messages: false } });
    if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: state.webhook } });
    if (state.flood) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, { status: 429 });
    return Response.json({ ok: true, result: true });
  });
  const { topics } = accounts;
  await accounts.importToken('100:fixture', { mode: 'shared' });
  await topics.pair(topics.snapshot('100'), '20', yes);
  const target = topics.snapshot('100');
  const transition = { session: { sessionId: 'session', sessionFile: join(dir, 'session.jsonl') }, fence: yes };
  const prepared = await topics.prepare(target, transition, 'Work', {
    async verify() {}, async create() { return { topicId: 42 }; },
  });
  const scope = await topics.activate(target, transition, prepared);
  requests.length = 0;
  const output = new TopicOutput(dir, accounts, scope, () => state.writer);
  return { dir, output, scope, state, topics, requests, accounts };
}

test('topic titles use only project and native name; preserve graphemes, collision suffix and verified route', () => {
  assert.equal(topicTitle('/private/project'), 'project');
  assert.equal(topicTitle('/private/project', 'Project'), 'project');
  assert.equal(topicTitle('/private/project', undefined, ['PROJECT']), 'project · 2');
  assert.equal(topicTitle('C:\\private\\Project', '  New\nname '), 'New name · Project');
  assert.equal(topicTitle('/', '/private/path'), 'Pi');
  assert.equal(topicTitle('/work', 'f92ab41e-0ca5-4486-a129-0b7ae08cfbba'), 'work');
  const long = '👨‍👧'.repeat(60);
  const first = topicTitle('/work', long);
  const second = topicTitle('/work', long, [first]);
  assert.equal(first, '👨‍👧'.repeat(25));
  assert.equal(second, '👨‍👧'.repeat(24) + ' · 2');
  assert.equal(topicTitle('/work', long, [first, second]), '👨‍👧'.repeat(24) + ' · 3');
  assert.equal(topicTitle('/work', 'a'.repeat(125)), 'a'.repeat(125));
  assert.equal(topicTitle('/work', 'a'.repeat(124)), 'a'.repeat(124) + ' · w');
  assert.ok(second.length <= 128);
  assert.ok(telegramTopicColors.includes(topicColor('a')));
  assert.equal(topicLink('ExampleBot', 42), 'https://t.me/ExampleBot/42');
  assert.throws(() => topicLink('example/x', 42));
  assert.throws(() => topicLink('ExampleBot', 1));
});

test('pinned assignment, writer, capability and webhook are checked independently of receiver', async t => {
  const { output, state, scope, topics, requests } = await fixture(t);
  assert.ok(output.fence('send'));
  assert.ok(!output.fence('typing') && !output.fence('upload'));
  const refused = () => assert.rejects(output.run('send', async () => assert.fail()), { definitive: true });
  state.enabled = false;
  await refused();
  state.enabled = true;
  state.webhook = 'https://example.test';
  await refused();
  state.webhook = '';
  state.after = () => { state.writer = false; };
  requests.length = 0;
  await refused();
  assert.deepEqual(requests, ['getMe']);
  state.writer = true;
  const revised = await topics.update(scope, { uploadsEnabled: true }, yes);
  Object.assign(scope, revised);
  assert.ok(!output.fence('send'));
});

test('registry lock released before submission; late revocation is uncertain, not a definite failure', async t => {
  const { output, topics, scope } = await fixture(t);
  await assert.rejects(output.run('send', async () => {
    await topics.disconnect(scope, yes);
    return 42;
  }), { definitive: false });
});

test('native 429 is shared with another process, never retried, and shorter cooldowns cannot erase it', async t => {
  const { output, requests, dir, state } = await fixture(t);
  state.flood = true;
  await assert.rejects(output.run('send', client => client.editForumTopic('20', 42, 'New')), { retryAfter: 60 });
  assert.equal(requests.filter(method => method === 'editForumTopic').length, 1);
  await new TopicBudget(dir, '100').limited(1);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { TopicBudget } from './extensions/telegram/topic-output.ts';
    const budget = new TopicBudget(process.argv[1], '100');
    assert.throws(() => budget.check(), error => error.retryAfter > 1);
    new TopicBudget(process.argv[1], '101').check();
  `, dir]);
});

test('cosmetic reservations collapse and cannot delay a send', async t => {
  const { dir } = await fixture(t);
  const budget = new TopicBudget(dir, '100');
  await budget.reserve('typing', yes);
  await assert.rejects(budget.reserve('rename', yes), TelegramError);
  await budget.reserve('send', yes);
});

test('only definitive unavailable evidence from a current submission annotates the link without revoking it', async t => {
  const { output, state, scope, topics } = await fixture(t);
  const reject = (error: TelegramError, stale = false) => assert.rejects(output.run('feedback', async () => {
    state.writer = !stale;
    throw error;
  }), error);
  await reject(new TelegramError('rejected', true));
  await reject(new TelegramError('topic_unavailable', false));
  await reject(new TelegramError('topic_unavailable', true), true);
  assert.equal(topics.snapshot('100').links[0].unavailable, undefined);
  state.writer = true;
  await reject(new TelegramError('topic_unavailable', true));
  assert.equal(topics.snapshot('100').links[0].unavailable, true);
  assert.equal(topics.current(scope).paused, false);
});

test('explicit automatic naming sends one verified edit for the observed manual title', async t => {
  const { output, topics, scope, requests } = await fixture(t);
  const rename = await topics.beginRename(scope, 'Work', 'Manual', false, yes);
  assert.ok(await topics.finishRename(scope, rename, yes));
  const observed = topics.snapshot('100').links[0];
  assert.ok(await output.rename('Manual', 'Suggested', true, undefined, observed));
  assert.equal(requests.filter(method => method === 'editForumTopic').length, 1);
  const link = topics.snapshot('100').links[0];
  assert.equal(link.title, 'Suggested');
  assert.equal(link.managed, true);
});

test('revocation after rename submission leaves title ownership suspended', async t => {
  const { output, topics, state } = await fixture(t);
  state.after = method => { if (method === 'editForumTopic') state.writer = false; };
  await assert.rejects(output.rename('Work', 'Next', true), { definitive: false });
  const link = topics.snapshot('100').links[0];
  assert.ok(!link.managed && link.rename);
  assert.equal(link.title, 'Work');
});

test('coalesced managed rename commits once and leaves assignment authority unchanged', async t => {
  const { output, topics, requests } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const renamer = new TopicRenamer();
  let completed: Promise<boolean> | undefined;
  const rename = output.rename.bind(output);
  t.mock.method(output, 'rename', (...args: Parameters<typeof rename>) => {
    completed = rename(...args);
    return completed;
  });
  renamer.schedule(output, 'Work', 'Old', () => assert.fail());
  renamer.schedule(output, 'Work', 'Latest', () => assert.fail());
  t.mock.timers.tick(4000);
  assert.ok(await completed);
  assert.equal(requests.filter(method => method === 'editForumTopic').length, 1);
  assert.equal(topics.snapshot('100').links[0].title, 'Latest');
  assert.ok(output.fence('send'));
});
