import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TelegramAccounts } from '../extensions/telegram/accounts.ts';
import { TopicBudget, TopicDeferred, TopicOutput, TopicPreflightError, TopicRenamer, topicColor, topicLink, topicTitle } from '../extensions/telegram/topic-output.ts';
import { TelegramError, telegramTopicColors } from '../extensions/telegram/telegram.ts';

const yes = () => true;

test('off/on while upload is queued invalidates only the pinned file consent', async t => {
  const { topics, output, requests } = await fixture(t);
  const files = (enabled: boolean) => topics.configure(topics.snapshot('100'), undefined, 'files', enabled, yes);
  await files(true);
  await assert.rejects(output.run('upload', async (_client, fence) => {
    assert.ok(fence());
    await files(false);
    await files(true);
    assert.ok(output.fence('send'));
    assert.equal(fence(), false);
    throw new TelegramError('conflict', true);
  }));
  assert.ok(!requests.includes('sendDocument'));
});
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'topic-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  const actions: unknown[] = [];
  const state = { enabled: true, webhook: '', writer: true, flood: false, retryAfter: 60 as number | undefined, after: (_method: string) => {} };
  const accounts = new TelegramAccounts(dir, async (url, init) => {
    const method = String(url).split('/').at(-1)!;
    requests.push(method);
    if (method === 'sendChatAction') actions.push(JSON.parse(String(init?.body)));
    state.after(method);
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 100, is_bot: true, first_name: 'Sample',
      username: 'SampleBot', has_topics_enabled: state.enabled, can_join_groups: true, can_read_all_group_messages: false } });
    if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: state.webhook } });
    if (state.flood) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: state.retryAfter } }, { status: 429 });
    return Response.json({ ok: true, result: true });
  });
  const { topics } = accounts;
  await accounts.importToken('100:fixture', { mode: 'shared' });
  await topics.pair(topics.snapshot('100'), '20', yes);
  const connect = async (sessionId: string, topicId: number) => {
    const target = topics.snapshot('100');
    const transition = { session: { sessionId, sessionFile: join(dir, sessionId + '.jsonl') }, fence: yes };
    const prepared = await topics.prepare(target, transition, 'Work', {
      async verify() {}, async create() { return { topicId }; },
    });
    return topics.activate(target, transition, prepared);
  };
  const scope = await connect('session', 42);
  const optedIn = async (current: typeof scope) =>
    new TopicOutput(dir, accounts, await topics.update(current, { typingEnabled: true }, yes), () => state.writer);
  requests.length = 0;
  const output = new TopicOutput(dir, accounts, scope, () => state.writer);
  return { dir, output, scope, state, topics, requests, accounts, actions, connect, optedIn };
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

test('same-bot topics type independently of each other and write slots, without cadence persistence', async t => {
  const { dir, scope, requests, actions, connect, optedIn } = await fixture(t);
  const first = await optedIn(scope);
  const second = await optedIn(await connect('sibling', 43));
  const signal = new AbortController().signal;
  const pulse = () => Promise.all([first.typing(yes, signal), second.typing(yes, signal)]);
  const path = join(dir, 'pi-bots', 'telegram', 'output-100');
  const budget = new TopicBudget(dir, '100');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await pulse();
  assert.ok(!existsSync(path));
  await budget.reserve('rename', yes);
  await assert.rejects(budget.reserve('rename', yes), TopicDeferred);
  await budget.reserve('send', yes); // Rename did not take the send slot.
  t.mock.timers.tick(3999);
  await budget.reserve('send', yes);
  await budget.reserve('feedback', yes);
  const persisted = readFileSync(path, 'utf8');
  t.mock.timers.tick(1);
  await pulse(); // The recent send and feedback did not defer either topic.
  assert.equal(readFileSync(path, 'utf8'), persisted);
  const action = (topic: number) => ({ chat_id: 20, message_thread_id: topic, action: 'typing' });
  assert.deepEqual(actions, [action(42), action(43), action(42), action(43)]);
  assert.deepEqual(requests, Array(4).fill('sendChatAction'));
});

for (const retryAfter of [7, undefined]) {
  test('typing observes sibling-wide flood cooldown even when cancelled at submission, retry_after=' + retryAfter, async t => {
    const { scope, requests, actions, state, connect, optedIn } = await fixture(t);
    const first = await optedIn(scope);
    const second = await optedIn(await connect('sibling', 43));
    const controller = new AbortController();
    const signal = new AbortController().signal;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    state.flood = true;
    state.retryAfter = retryAfter;
    state.after = () => controller.abort();
    await assert.rejects(first.typing(yes, controller.signal), { kind: 'rate_limited', retryAfter });
    state.flood = false;
    t.mock.timers.tick((retryAfter ?? 60) * 1000 - 1);
    for (const output of [first, second]) await assert.rejects(output.typing(yes, signal), TopicDeferred);
    await assert.rejects(second.run('send', async () => assert.fail()), TopicDeferred);
    assert.deepEqual(requests, ['sendChatAction']);
    t.mock.timers.tick(1);
    await Promise.all([first.typing(yes, signal), second.typing(yes, signal)]);
    assert.deepEqual(actions, [42, 42, 43].map(topic => ({ chat_id: 20, message_thread_id: topic, action: 'typing' })));
    assert.deepEqual(requests, Array(3).fill('sendChatAction'));
  });
}

test('typing refuses disabled, stale, cancelled, and dispatch-time denied authority or storage', async t => {
  const { dir, output, scope, state, requests, accounts, optedIn } = await fixture(t);
  const signal = new AbortController().signal;
  await assert.rejects(output.typing(yes, signal), { kind: 'conflict' });
  const enabled = await optedIn(scope);
  assert.throws(() => accounts.topics.current(scope));
  await assert.rejects(output.typing(yes, signal), { kind: 'conflict' });
  await assert.rejects(enabled.typing(yes, AbortSignal.abort()), TopicPreflightError);
  state.writer = false;
  await assert.rejects(enabled.typing(yes, signal), { kind: 'conflict' });
  state.writer = true;

  let change = () => {};
  const sharedClient = accounts.sharedClient.bind(accounts);
  t.mock.method(accounts, 'sharedClient', (botId: string, generation: string, fence: () => boolean) =>
    sharedClient(botId, generation, () => { change(); return fence(); }));
  let current = true;
  change = () => { current = false; };
  await assert.rejects(enabled.typing(() => current, signal), { kind: 'conflict', definitive: true });
  const path = join(dir, 'pi-bots', 'telegram', 'output-100');
  change = () => writeFileSync(path, JSON.stringify({ until: Date.now() + 10_000, nextSend: 0, nextCosmetic: 0 }));
  await assert.rejects(enabled.typing(yes, signal), TopicDeferred);
  rmSync(path);
  change = () => writeFileSync(path, 'invalid');
  await assert.rejects(enabled.typing(yes, signal), { kind: 'unavailable', definitive: true });
  await assert.rejects(enabled.typing(yes, signal), { kind: 'unavailable', definitive: true });
  assert.deepEqual(requests, []);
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
  renamer.schedule(() => output.rename('Work', 'Old', true), () => assert.fail());
  renamer.schedule(() => output.rename('Work', 'Latest', true), () => assert.fail());
  t.mock.timers.tick(4000);
  assert.ok(await completed);
  assert.equal(requests.filter(method => method === 'editForumTopic').length, 1);
  assert.equal(topics.snapshot('100').links[0].title, 'Latest');
  assert.ok(output.fence('send'));
});

test('a change during a confirmed edit uses its result and cannot supersede a manual title', async t => {
  const { output, topics, state, scope, requests } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const renamer = new TopicRenamer();
  let completed: Promise<boolean> | undefined;
  const schedule = (title: string) => renamer.schedule(() => {
    const link = topics.snapshot('100').links[0];
    return completed = output.rename(link.title, title, true);
  }, () => assert.fail());
  state.after = method => {
    if (method === 'editForumTopic') {
      state.after = () => {};
      schedule('Latest');
    }
  };
  schedule('First');
  t.mock.timers.tick(4000);
  assert.ok(await completed);
  t.mock.timers.tick(4000);
  assert.ok(await completed);
  assert.equal(topics.snapshot('100').links[0].title, 'Latest');
  const manual = await topics.beginRename(scope, 'Latest', 'Manual', false, yes);
  assert.ok(await topics.finishRename(scope, manual, yes));
  t.mock.timers.tick(4000);
  await assert.rejects(output.rename('Manual', 'Unwanted', true));
  assert.equal(topics.snapshot('100').links[0].title, 'Manual');
  assert.equal(requests.filter(method => method === 'editForumTopic').length, 2);
});

for (const outcome of ['latest', 'cancel', 'uncertain']) test('sibling defers managed name: ' + outcome, async t => {
  const { dir, output, topics, requests, state } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const renamer = new TopicRenamer();
  let title = 'Old';
  let completed: Promise<boolean> | undefined;
  const errors: unknown[] = [];
  renamer.schedule(() => completed = output.rename('Work', title, true), error => errors.push(error));
  t.mock.timers.tick(3000);
  await new TopicBudget(dir, '100').reserve('send', yes);
  t.mock.timers.tick(1000);
  await assert.rejects(completed!, TopicDeferred);
  assert.deepEqual(requests, []);
  title = 'Latest';
  if (outcome === 'cancel') renamer.cancel();
  if (outcome === 'uncertain') state.after = method => { if (method === 'editForumTopic') state.writer = false; };
  t.mock.timers.tick(2999);
  assert.deepEqual(requests, []);
  t.mock.timers.tick(1);
  if (outcome === 'latest') {
    assert.ok(await completed);
    assert.equal(topics.snapshot('100').links[0].title, title);
  } else if (outcome === 'uncertain') {
    await assert.rejects(completed!, { definitive: false });
    assert.ok(topics.snapshot('100').links[0].rename);
    state.writer = true;
  }
  const count = requests.length;
  t.mock.timers.tick(60_000);
  assert.equal(requests.length, count);
  assert.equal(errors.length, outcome === 'uncertain' ? 1 : 0);
  assert.equal(requests.filter(method => method === 'editForumTopic').length, outcome === 'cancel' ? 0 : 1);
});
