import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Inbox } from '../extensions/core/inbox.ts';
import { RegistryBusy } from '../extensions/core/bot-ownership.ts';
import { TelegramAccounts } from '../extensions/telegram/accounts.ts';
import { TelegramMailbox } from '../extensions/telegram/mailbox.ts';
import { drainTelegramMailbox, runSharedReceiver, waitingTelegramTopics } from '../extensions/telegram/receiver.ts';
import { mailboxScope, topicScope } from '../extensions/telegram/topics.ts';

const yes = () => true;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

function stopAfter(mailbox: TelegramMailbox, count: number) {
  const stop = new AbortController();
  const retire = mailbox.retire.bind(mailbox);
  mailbox.retire = (...args) => {
    retire(...args);
    if (!--count) stop.abort();
  };
  return stop.signal;
}
const bot = { id: 100, is_bot: true, first_name: 'Test', username: 'test_bot',
  has_topics_enabled: true, can_join_groups: true, can_read_all_group_messages: false };
const from = { id: 20, first_name: 'Operator', is_bot: false };
const message = (id: number, topic: number) => ({
  message_id: id, date: Math.ceil(Date.now() / 1000) + 1, chat: { id: 20, type: 'private' },
  from, is_topic_message: true, message_thread_id: topic, text: 'request',
});
const event = (id: number, topic: number) => ({ update_id: id, message: message(id, topic) });
const ok = (result: unknown) => Response.json({ ok: true, result });

async function fixture(t: TestContext, poll: (offset?: number) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-receiver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const methods: string[] = [];
  const accounts = new TelegramAccounts(dir, async (input, init) => {
    const method = String(input).split('/').at(-1)!;
    methods.push(method);
    if (method === 'getMe') return ok(bot);
    if (method === 'getWebhookInfo') return ok({ url: '' });
    if (method === 'answerCallbackQuery') return ok(true);
    if (method === 'getUpdates') return ok(await poll(JSON.parse(String(init?.body)).offset));
    throw new Error('Unexpected request');
  });
  const mailbox = new TelegramMailbox(dir);
  const { topics } = accounts;
  const botId = '100';
  await accounts.importToken('100:fixture', { mode: 'shared' });
  await topics.pair(topics.snapshot(botId), '20', yes);
  const snapshot = () => topics.snapshot(botId);
  const { generation } = snapshot();
  const controller = new AbortController();
  const options = { accounts, mailbox, botId, generation, signal: controller.signal, fence: yes };
  async function connect(topicId: number) {
    const transition = { session: { sessionId: 's' + topicId, sessionFile: join(dir, topicId + '.jsonl') }, fence: yes };
    const link = await topics.prepare(snapshot(), transition, 'Work', {
      async verify() {}, async create() { return { topicId }; },
    });
    return topics.activate(snapshot(), transition, link);
  }
  function count(topicId: number) {
    const state = snapshot();
    return waitingTelegramTopics(accounts, mailbox, state, state.links.find(l => l.topicId === topicId)!);
  }
  return { dir, topics, mailbox, controller, options, snapshot, count, connect, methods };
}

test('a sibling receiver requires a fresh answer from the original prospective writer for every stage', async t => {
  const offsets: (number | undefined)[] = [];
  const f = await fixture(t, offset => {
    offsets.push(offset);
    if (offset) { f.controller.abort(); return []; }
    return [event(1, 11)];
  });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { Inbox } from './extensions/core/inbox.ts';
    import { TelegramAccounts } from './extensions/telegram/accounts.ts';
    import { join } from 'node:path';
    const dir = process.argv[1];
    const session = { sessionId: 'prospective', sessionFile: join(dir, 'new.jsonl') };
    const writer = await new Inbox(dir, session.sessionId, session.sessionFile).claimWriter();
    const transition = { session, provisional: writer.enableProof(), fence: writer.fence };
    const { topics } = new TelegramAccounts(dir);
    const target = topics.snapshot('100');
    const link = await topics.prepare(target, transition, 'Work', {
      async verify() {}, async create() { return { topicId: 11 }; },
    });
    await topics.activate(target, transition, link);
    process.once('message', () => process.exit(0));
    process.send('ready');
  `, f.dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  assert.equal((await Promise.race([once(child, 'message'), exited]))[0], 'ready');
  const snapshot = f.snapshot();
  const link = snapshot.links[0];
  const scope = topicScope(snapshot, link);
  const address = mailboxScope(snapshot, link);
  await assert.rejects(f.topics.retireProvisional(snapshot, link, yes));
  await runSharedReceiver({ ...f.options, onError(error) { throw error; } });
  assert.deepEqual(offsets, [undefined, 2]);
  assert.equal(f.mailbox.count(address), 1);
  await assert.rejects(drainTelegramMailbox({ ...f.options, signal: new AbortController().signal, scope,
    async admit() { assert.fail('sibling must not drain'); },
  }));
  child.send('crash');
  assert.deepEqual(await exited, [0, null]);
  const root = join(f.dir, 'pi-bots', 'sessions', scope.sessionId);
  const proof = link.assignment!.provisional!;
  const marker = join(root, 'writer.lock', proof.nonce);
  // Even a stranded nonce with a reused live PID cannot answer a fresh challenge.
  const reused = { ...proof, pid: process.pid };
  writeFileSync(marker, JSON.stringify(reused));
  const path = join(f.mailbox.root, 'topics-100');
  const { generation: _generation, ...state } = structuredClone(snapshot);
  state.links[0].assignment!.provisional = reused;
  state.attempts[0].provisional = reused;
  writeFileSync(path, JSON.stringify(state));
  await assert.rejects(f.topics.withReception(scope, new AbortController().signal, () => assert.fail()), /did not answer/);
  assert.ok(!readdirSync(root).some(name => name.startsWith('probe-')));
  await assert.rejects(f.topics.retireProvisional(snapshot, link, yes));
  state.links[0].assignment!.provisional = proof;
  state.attempts[0].provisional = proof;
  writeFileSync(path, JSON.stringify(state));
  await assert.rejects(f.topics.retireProvisional(snapshot, link, yes));
  writeFileSync(marker, JSON.stringify(proof));
  await f.topics.retireProvisional(snapshot, link, yes);
  assert.deepEqual(f.snapshot().links[0].retired, [scope.assignmentId]);
  assert.equal(f.mailbox.count(address), 1);
  assert.deepEqual(readdirSync(join(root, 'writer.lock')), [proof.nonce]);
});

test('poll stages paused and offline topics before ACK; cold drain preserves callback evidence and assignment order', async t => {
  const data = 'pb1:' + 'a'.repeat(43);
  const callback = { update_id: 7, callback_query: { id: 'opaque', from, chat_instance: 'chat', data,
    message: { ...message(90, 12), from: bot, reply_markup: { inline_keyboard: [[{ text: 'Go', callback_data: data }]] } } } };
  const offsets: (number | undefined)[] = [];
  const f = await fixture(t, offset => {
    offsets.push(offset);
    if (offsets.length > 1) { f.controller.abort(); return []; }
    return [{ update_id: 1, message: { ...message(1, 11), date: 1 } },
      { update_id: 2, message: { ...message(2, 11), is_topic_message: false } },
      { update_id: 3, message: { ...message(3, 11), chat: { id: 21, type: 'private' }, from: { ...from, id: 21 } } },
      event(4, 11), event(5, 12), event(6, 11), callback];
  });
  const a = await f.topics.update(await f.connect(11), { paused: true }, yes);
  const b = await f.connect(12);
  await runSharedReceiver({ ...f.options, onError(error) { throw error; } });
  assert.deepEqual(offsets, [undefined, 8]);
  assert.ok(f.methods.includes('answerCallbackQuery'));
  assert.equal(await f.count(11), 2);
  assert.equal(await f.count(12), 2);

  const seen: number[] = [];
  await drainTelegramMailbox({ ...f.options, signal: stopAfter(f.mailbox, 2), scope: b,
    onError(error) { throw error; },
    async admit(stage, update) {
      seen.push(update.updateId);
      if (update.kind === 'callback') assert.equal(update.observedAt, stage.observedAt);
      return 'retire';
    },
  });
  assert.equal(await f.count(12), 0);
  assert.deepEqual(seen, [5, 7]);
  const stale = f.snapshot();
  await f.topics.update(a, { paused: false }, yes);
  assert.equal(await f.count(11), 2);
  await assert.rejects(waitingTelegramTopics(f.options.accounts, f.mailbox, stale, stale.links[0]));
});

test('retired messages and callbacks cannot hold a sibling behind an uncertain replacement', async t => {
  const offsets: (number | undefined)[] = [];
  const data = 'pb1:' + 'a'.repeat(43);
  const f = await fixture(t, offset => {
    offsets.push(offset);
    if (!offset) return [event(1, 41), event(2, 42)];
    if (offset === 3) return [{ update_id: 3, callback_query: { id: 'opaque', from, chat_instance: 'chat', data,
      message: { ...message(90, 41), from: bot, reply_markup: { inline_keyboard: [[{ text: 'Go', callback_data: data }]] } } } }];
    f.controller.abort();
    return [];
  });
  await f.connect(41);
  await f.connect(42);
  const target = f.snapshot();
  const old = target.links[0];
  const { sessionId, sessionFile } = old;
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\n');
  const replace = { session: { sessionId, sessionFile }, fence: yes, replaceLink: old };
  const prepared = await f.topics.prepare(target, replace, old.title, {
    async verify() {}, async create() { return { topicId: 43 }; },
  });
  await f.topics.activate(target, replace, prepared);
  const current = f.snapshot();
  await assert.rejects(f.topics.prepare(current, { ...replace, replaceLink: current.links.find(l => l.topicId === 43)! },
    prepared.title, { async verify() {}, async create() { throw new Error('Lost response'); } }), /Lost response/);
  await runSharedReceiver({ ...f.options, onError(error) { throw error; } });
  assert.deepEqual(offsets, [undefined, 3, 4]);
  assert.equal(f.mailbox.count(mailboxScope(target, old)), 0);
  assert.equal(await f.count(42), 1);
  assert.equal(await f.count(43), 0);
});

test('unsupported requests stage warnings only for the current operator and exact topic', async t => {
  const widget = (id: number, topic: number) => ({ ...message(id, topic), widget: {} });
  const f = await fixture(t, offset => {
    if (offset) { f.controller.abort(); return []; }
    return [
      { ...widget(1, 41), from: { ...from, id: 21 } },
      { ...widget(2, 41), date: 1 },
      { ...widget(3, 41), is_topic_message: undefined, message_thread_id: undefined },
      widget(4, 42), widget(5, 41),
    ].map((item, index) => ({ update_id: index + 1, message: item }));
  });
  const scope = await f.connect(41);
  await f.connect(42);
  await runSharedReceiver({ ...f.options, onError(error) { throw error; } });
  assert.equal(await f.count(41), 1);
  assert.equal(await f.count(42), 1);
  const seen: number[] = [];
  await drainTelegramMailbox({ ...f.options, scope, signal: stopAfter(f.mailbox, 1),
    onError(error) { throw error; },
    async admit(stage, update) {
      assert.equal(stage.diagnosticOnly, true);
      assert.equal(update.kind, 'unsupported');
      seen.push(update.updateId);
      return 'retire';
    },
  });
  assert.deepEqual(seen, [5]);
  assert.equal(await f.count(42), 1);
});

test('sibling receiver preserves the prefix between successful create and ready assignment', async t => {
  const offsets: (number | undefined)[] = [];
  const f = await fixture(t, offset => {
    offsets.push(offset);
    if (offsets.length === 1) return [event(1, 11), event(2, 12), event(3, 11)];
    f.controller.abort();
    return [];
  });
  await f.connect(11);
  const session = { sessionId: 'new', sessionFile: join(f.dir, 'new.jsonl') };
  const writer = await new Inbox(f.dir, session.sessionId, session.sessionFile).claimWriter();
  t.after(() => writer.close());
  await f.topics.configure(f.snapshot(), undefined, 'startup', true, yes);
  const transition = { session, provisional: writer.enableProof(), fence: writer.fence,
    automatic: { choice: f.topics.selection()!, attemptId: randomUUID() } };
  const target = f.snapshot();
  const prepared = await f.topics.prepare(target, transition, 'Work', {
    async verify() {}, async create() { return { topicId: 12 }; },
  });
  const held: unknown[] = [];
  await runSharedReceiver({ ...f.options, onError: error => held.push(error) });
  assert.equal(held.length, 1);
  assert.deepEqual(offsets, [undefined, 2]);
  assert.equal(await f.count(11), 1);
  const scope = await f.topics.activate(target, transition, prepared);
  assert.equal(scope.topicId, 12);
  assert.equal(await f.count(12), 0);
});

test('failed staging acknowledges only the durable prefix and holds later topics', async t => {
  const offsets: (number | undefined)[] = [];
  const f = await fixture(t, offset => {
    offsets.push(offset);
    if (offsets.length > 1) { f.controller.abort(); return []; }
    return [event(1, 11), event(2, 12), event(3, 11)];
  });
  await f.connect(11);
  await f.connect(12);
  const stage = f.mailbox.stage.bind(f.mailbox);
  f.mailbox.stage = (scope, ...args) => {
    if (scope.topicId === 12) throw new Error('Storage unavailable');
    return stage(scope, ...args);
  };
  const held: unknown[] = [];
  await runSharedReceiver({ ...f.options, onError: error => held.push(error) });
  assert.equal(held.length, 1);
  assert.deepEqual(offsets, [undefined, 2]);
  assert.equal(await f.count(11), 1);
  assert.equal(await f.count(12), 0);
});

test('unresolved creation holds an unmapped topic; only an authored operator challenge supplies recovery evidence', async t => {
  const offsets: (number | undefined)[] = [];
  let code: string;
  const f = await fixture(t, offset => {
    offsets.push(offset);
    if (offsets.length === 1) return [event(1, 11), event(2, 12)];
    if (offsets.length === 2) { f.controller.abort(); return []; }
    const challenge = { ...message(4, 12), text: '/recover ' + code };
    if (offsets.length === 3) return [
      event(2, 12),
      { update_id: 3, message: { ...challenge, message_thread_id: 13,
        forward_origin: { type: 'user', date: 1, sender_user: from } } },
      { update_id: 4, message: challenge },
      { update_id: 5, message: { ...challenge, message_thread_id: 11 } },
      { update_id: 6, message: { ...message(6, 11), text: undefined, forum_topic_edited: { name: 'Manual' } } },
    ];
    stop.abort();
    return [];
  });
  const stop = new AbortController();
  await f.connect(11);
  const transition = { session: { sessionId: 'other', sessionFile: join(f.dir, 'other.jsonl') }, fence: yes };
  await assert.rejects(f.topics.prepare(f.snapshot(), transition, 'Work', {
    async verify() {}, async create() { throw new Error('Lost response'); },
  }), /Lost response/);
  const held: unknown[] = [];
  await runSharedReceiver({ ...f.options, onError: error => held.push(error) });
  assert.equal(held.length, 1);
  const attempt = f.snapshot().attempts.find(a => a.status === 'pending')!;
  const challenge = await f.topics.recover(f.snapshot(), transition, attempt.attemptId, 'challenge');
  assert.equal(typeof challenge, 'string');
  code = String(challenge);
  await runSharedReceiver({ ...f.options, signal: stop.signal, onError(error) { throw error; } });
  assert.deepEqual(offsets, [undefined, 2, undefined, 7]);
  const state = f.snapshot();
  assert.equal(state.attempts.find(a => a.attemptId === attempt.attemptId)?.challenge?.candidate, 12);
  assert.equal(state.links[0].managed, false);
  assert.equal(state.links[0].title, 'Manual');
  assert.equal(await f.count(11), 1);
});

test('worker hold leaves the exact head; a restart drains after a missed wake', async t => {
  const f = await fixture(t, () => []);
  const scope = await f.connect(11);
  const state = f.snapshot();
  const address = mailboxScope(state, state.links[0]);
  await f.topics.withAuthority(scope, () => f.mailbox.stage(address, event(1, 11), yes));
  await drainTelegramMailbox({ ...f.options, scope, async admit() { return 'hold'; },
    onError() { f.controller.abort(); } });
  assert.equal(await f.count(11), 1);
  await drainTelegramMailbox({ ...f.options, scope, signal: stopAfter(f.mailbox, 1),
    onError(error) { throw error; },
    async admit(stage) { assert.equal(stage.sequence, 1); return 'retire'; },
  });
  assert.equal(await f.count(11), 0);
});

test('a running worker wakes on staging and drains beyond a single bounded pass', { timeout: 30_000 }, async t => {
  const f = await fixture(t, () => []);
  const scope = await f.connect(11);
  const state = f.snapshot();
  const address = mailboxScope(state, state.links[0]);
  const checked = barrier();
  const pending = f.mailbox.pending.bind(f.mailbox);
  const batches: number[] = [];
  f.mailbox.pending = (...args) => {
    const batch = pending(...args);
    batches.push(batch.length);
    checked.resolve();
    return batch;
  };
  const seen: number[] = [];
  const worker = drainTelegramMailbox({ ...f.options, scope, signal: stopAfter(f.mailbox, 9),
    async admit(stage) { seen.push(stage.sequence); return 'retire'; },
    onError(error) { throw error; },
  });
  await checked.promise;
  await f.topics.withAuthority(scope, () => {
    for (let id = 1; id <= 9; id++) f.mailbox.stage(address, event(id, 11), yes);
  });
  await worker;
  assert.deepEqual(batches, [0, 8, 1]);
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('receiver re-contends after registry acquisition times out without taking the held lock', { timeout: 10_000 }, async t => {
  const f = await fixture(t, () => { f.controller.abort(); return []; });
  const scope = await f.connect(11);
  const release = barrier();
  const held = f.topics.withAuthority(scope, () => release.promise);
  const errors: unknown[] = [];
  try {
    await runSharedReceiver({ ...f.options, onError(error) {
      errors.push(error);
      assert.ok(error instanceof RegistryBusy);
      assert.ok(!f.methods.includes('getUpdates'));
      release.resolve();
    } });
  } finally {
    release.resolve();
    await held;
  }
  assert.equal(errors.length, 1);
  assert.equal(f.methods.filter(method => method === 'getUpdates').length, 1);
  assert.deepEqual(f.options.accounts.staleLocks(), []);
});

test('another process contends without polling and takes over only after old long poll settles', { timeout: 30_000 }, async t => {
  const started = barrier();
  const release = barrier();
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return [event(1, 11)]; });
  await f.connect(11);
  const receiver = runSharedReceiver(f.options);
  await started.promise;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { TelegramAccounts } from './extensions/telegram/accounts.ts';
    import { TelegramMailbox } from './extensions/telegram/mailbox.ts';
    import { runSharedReceiver } from './extensions/telegram/receiver.ts';
    const dir = process.argv[1];
    const stop = new AbortController();
    const accounts = new TelegramAccounts(dir, async input => {
      const method = String(input).split('/').at(-1);
      if (method === 'getUpdates') { process.send('poll'); stop.abort(); }
      return Response.json({ ok: true, result: method === 'getMe' ? ${JSON.stringify(bot)} :
        method === 'getWebhookInfo' ? { url: '' } : [] });
    });
    const open = accounts.openReceiver.bind(accounts);
    accounts.openReceiver = async (...args) => {
      try { return await open(...args); }
      catch (error) { process.send('contended'); throw error; }
    };
    await runSharedReceiver({ accounts, mailbox: new TelegramMailbox(dir), signal: stop.signal,
      botId: '100', generation: accounts.topics.snapshot('100').generation, fence: () => true });
  `, f.dir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill(); });
  assert.equal((await once(child, 'message'))[0], 'contended');
  const poll = once(child, 'message');
  f.controller.abort();
  assert.ok(f.options.accounts.staleLocks().some(l => l.name === 'runtime-100'));
  release.resolve();
  await receiver;
  assert.equal((await poll)[0], 'poll');
  assert.deepEqual(await exited, [0, null]);
  assert.equal(await f.count(11), 0);
  assert.deepEqual(f.options.accounts.staleLocks(), []);
});
