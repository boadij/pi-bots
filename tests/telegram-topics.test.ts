import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotRegistry } from '../extensions/core/bot-ownership.ts';
import { Inbox, sessionTranscript } from '../extensions/core/inbox.ts';
import { TelegramAccounts } from '../extensions/telegram/accounts.ts';
import { TelegramMailbox } from '../extensions/telegram/mailbox.ts';
import { mailboxScope, topicScope, validateTopics, type TopicProvisioner, type TopicTransition } from '../extensions/telegram/topics.ts';

const yes = () => true;
const session = (sessionId: string): TopicTransition => ({ session: { sessionId, sessionFile: join(tmpdir(), sessionId + '.jsonl') }, fence: yes });
test('explicit shared grants override narrow bits without changing route or another bot; revisions fence ABA', async t => {
  const { topics, other, connect, register } = await fixture(t);
  const scope = await topics.update(await connect(a, 42), { uploadsEnabled: true }, yes);
  const sibling = await connect(b, 43);
  const snapshot = () => topics.snapshot('100');
  const stale = snapshot();
  const configure = (kind: 'typing' | 'files', enabled: boolean) => topics.configure(snapshot(), undefined, kind, enabled, yes);
  assert.equal(topics.current(sibling).uploadsEnabled, false);
  await configure('files', true);
  await assert.rejects(topics.configure(stale, undefined, 'files', false, yes));
  const first = topics.consent(scope, 'files');
  assert.ok(first);
  assert.equal(other.topics.consent(sibling, 'files'), first);
  await configure('typing', true);
  assert.equal(topics.consent(scope, 'files'), first);
  const typing = topics.consent(sibling, 'typing');
  await configure('files', false);
  assert.equal(topics.current(scope).uploadsEnabled, false);
  assert.equal(topics.consent(sibling, 'typing'), typing);
  assert.equal(snapshot().links[0].assignment!.uploadsEnabled, true);
  await configure('files', true);
  assert.notEqual(topics.consent(scope, 'files'), first);
  assert.equal(snapshot().links[1].assignment!.typingEnabled, false);
  assert.equal((await register('101')).files, undefined);
  const reset = await topics.revokeAccess(snapshot(), yes);
  assert.equal(reset.files, undefined);
  assert.equal(reset.typing, undefined);
});

test('one fresh target; concurrent reservations distinguish titles; opt-out preserves late results without activation', async t => {
  const { dir, topics, target } = await fixture(t);
  const snapshot = () => topics.snapshot('100');
  await topics.configure(target, undefined, 'startup', true, yes, true);
  const choice = topics.selection()!;
  const fresh = async (id: string) => {
    const session = { sessionId: id, sessionFile: join(dir, id + '.jsonl') };
    const writer = await new Inbox(dir, id, session.sessionFile).claimWriter();
    t.after(() => writer.close());
    return { session, provisional: writer.enableProof(), automatic: { choice, attemptId: randomUUID() }, fence: writer.fence };
  };
  const one = await fresh('one');
  const two = await fresh('two');
  const first = await topics.prepare(target, one, 'Project', provision(42));
  assert.equal(snapshot().links.length, 0);
  assert.equal(snapshot().attempts[0].result, 42);
  const second = await topics.prepare(target, two, 'Project', provision(43));
  assert.notEqual(first.title, second.title);
  const scope = await topics.activate(target, one, first);
  assert.equal(topics.current(scope).writesEnabled, false);
  await topics.configure(snapshot(), choice, 'startup', false, yes);
  await assert.rejects(topics.activate(target, two, second));
  assert.equal(snapshot().attempts[1].status, 'pending');
  assert.equal(snapshot().links.length, 1);
  assert.equal(topics.selection(), undefined);
});

test('continuous cleanup, exact dormant incarnation, irreversible intent and removed-chat exclusion', async t => {
  const { topics, accounts, target, register } = await fixture(t);
  const snapshot = () => topics.snapshot('100');
  await topics.configure(target, undefined, 'cleanup', true, yes);
  const before = snapshot();
  const link = await topics.prepare(before, a, 'Project', provision(42));
  const scope = await topics.activate(before, a, link);
  assert.equal(link.cleanup, before.cleanup);
  await assert.rejects(topics.beginDelete(snapshot(), link, yes));
  const dormant = await topics.disconnect(scope, yes, false, before.cleanup);
  assert.ok(dormant);
  const next = await topics.activate(snapshot(), a, dormant.link);
  await assert.rejects(topics.beginDelete(dormant.snapshot, dormant.link, yes));
  assert.equal(await topics.disconnect(next, yes, false, before.cleanup), undefined);
  const review = snapshot();
  const intent = await topics.beginDelete(review, review.links[0], yes);
  assert.ok(topics.deleting(review, intent));
  await assert.rejects(topics.activate(review, a, review.links[0]));
  await assert.rejects(topics.prepare(snapshot(), a, 'Project', provision(43)));
  await assert.rejects(topics.beginDelete(snapshot(), intent, yes));
  await topics.finishDelete(review, intent, 'uncertain');
  await assert.rejects(topics.finishDelete(review, intent, 'deleted'));
  await accounts.retireRegistration('100', accounts.removalSnapshot('100'));
  const again = await register('100');
  assert.ok(topics.wasRevokedTopic(again, 42));
  await assert.rejects(topics.prepare(again, b, 'Other', provision(42)));
});

test('cleanup is not retroactive and a new epoch cannot sweep existing links', async t => {
  const { topics, target, connect } = await fixture(t);
  const old = await connect(a, 42);
  const snapshot = () => topics.snapshot(target.botId);
  const cleanup = (enabled: boolean) => topics.configure(snapshot(), undefined, 'cleanup', enabled, yes);
  await cleanup(true);
  assert.equal(await topics.disconnect(old, yes, false, snapshot().cleanup), undefined);
  const before = snapshot();
  const active = await topics.activate(before, b, await topics.prepare(before, b, 'Other', provision(43)));
  await cleanup(false);
  await cleanup(true);
  assert.notEqual(snapshot().cleanup, before.cleanup);
  assert.equal(await topics.disconnect(active, yes, false, before.cleanup), undefined);
});

const a = session('a');
const b = session('b');
const provision = (topicId: number): TopicProvisioner => ({
  async verify(fence) { assert.ok(fence()); },
  async create(chatId, _title, fence) {
    assert.equal(chatId, '20');
    assert.ok(fence());
    return { topicId };
  },
});

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-topics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let invalidateInitialToken = false;
  const fetcher: typeof fetch = async input => {
    const [, credential, method] = new URL(String(input)).pathname.split('/');
    const id = Number(credential.slice(3).split(':')[0]);
    if (invalidateInitialToken && credential === 'bot100:fixture') {
      return Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 });
    }
    if (method === 'getMe') return Response.json({ ok: true, result: { id, is_bot: true, first_name: 'Test', username: 'TestBot', has_topics_enabled: true, can_manage_bots: id === 200, can_join_groups: true, can_read_all_group_messages: false } });
    if (method === 'getManagedBotToken') return Response.json({ ok: true, result: '201:managed' });
    if (method === 'getWebhookInfo') return Response.json({ ok: true, result: { url: credential.endsWith(':webhook') ? 'https://fixture.invalid/' : '' } });
    throw new Error('Unexpected request');
  };
  const accounts = new TelegramAccounts(dir, fetcher);
  const { topics } = accounts;
  const register = async (botId: string) => {
    await accounts.importToken(botId + ':fixture', { mode: 'shared' });
    await topics.pair(topics.snapshot(botId), '20', yes);
    return topics.snapshot(botId);
  };
  const target = await register('100');
  const connect = async (transition: TopicTransition, topicId: number) => {
    const link = await topics.prepare(target, transition, 'Project', provision(topicId));
    return topics.activate(target, transition, link);
  };
  return { dir, accounts, topics, mailbox: new TelegramMailbox(dir), other: new TelegramAccounts(dir, fetcher), target, register, connect,
    invalidate: () => { invalidateInitialToken = true; }, root: join(dir, 'pi-bots', 'telegram') };
}

test('operator revocation retires the exact namespace, survives a prepared archive and isolates chat-local thread IDs', async t => {
  const { root, accounts, topics, other, target, connect, mailbox } = await fixture(t);
  const scope = await connect(a, 41);
  const old = topics.snapshot('100');
  const paused = await topics.update(scope, { paused: true, uploadsEnabled: true }, yes);
  const preview = topics.snapshot('100');
  const address = mailboxScope(preview, preview.links[0]);
  const credential = readFileSync(join(root, 'account-100'), 'utf8');
  const operation = await accounts.openReceiver('100', target.generation);
  try {
    await assert.rejects(topics.revokeAccess(old, yes), /changed/);
    await assert.rejects(topics.revokeAccess(preview, () => false), /changed/);
    const write = BotRegistry.prototype.write;
    const fault = t.mock.method(BotRegistry.prototype, 'write', function (this: BotRegistry, name: string, value: object, replace?: boolean) {
      if (name === 'topics-100') throw new Error('injected reset failure');
      write.call(this, name, value, replace);
    });
    try { await assert.rejects(topics.revokeAccess(preview, yes), /reset failure/); }
    finally { fault.mock.restore(); }
    assert.equal(other.retired('100', paused.assignmentId), false);
    assert.ok(operation.fence());
    const unpaired = await other.topics.revokeAccess(preview, yes);
    assert.deepEqual(topics.snapshot('100'), unpaired);
    assert.equal(unpaired.operator, undefined);
    assert.equal(unpaired.generation, preview.generation);
    assert.equal(unpaired.registrationId, preview.registrationId);
    assert.equal(readFileSync(join(root, 'account-100'), 'utf8'), credential);
    assert.equal(other.retired('100', paused.assignmentId), true);
    assert.equal(operation.fence(), false);
    assert.equal(mailbox.count(address), 0);
    assert.throws(() => topics.current(paused));
    await assert.rejects(topics.pair({ ...unpaired, accessRevision: undefined }, '20', yes));
    await assert.rejects(other.openReceiver('100', unpaired.generation, undefined, unpaired), /already claimed/);
    await operation.close();

    await topics.pair(unpaired, '20', yes);
    const same = topics.snapshot('100');
    assert.notEqual(same.operator?.revision, preview.operator?.revision);
    assert.equal(topics.wasRevokedTopic(same, 41), true);
    await assert.rejects(topics.prepare(same, a, 'Work', provision(41)), /recovery/);
    const reset = await topics.revokeAccess(topics.snapshot('100'), yes);
    await topics.pair(reset, '21', yes);
    const different = topics.snapshot('100');
    assert.equal(topics.wasRevokedTopic(different, 41), false);
    const next = await topics.activate(different, a, await topics.prepare(different, a, 'Fresh', {
      ...provision(41), async create(chatId) { assert.equal(chatId, '21'); return { topicId: 41 }; },
    }));
    assert.notEqual(next.assignmentId, paused.assignmentId);
    assert.equal(topics.current(next).uploadsEnabled, false);
    assert.equal(topics.current(next).paused, false);
  } finally { await operation.close(); }
});

test('late creation evidence stays in the revoked operator archive through a mode round trip', async t => {
  const { root, topics, accounts, target } = await fixture(t);
  let resolve!: (value: { topicId: number }) => void;
  let entered!: () => void;
  const submitted = new Promise<void>(done => { entered = done; });
  const result = new Promise<{ topicId: number }>(done => { resolve = done; });
  const creation = topics.prepare(target, a, 'Work', {
    async verify() {},
    async create() { entered(); return result; },
  });
  const rejected = assert.rejects(creation, /authority changed/);
  await submitted;
  const pending = topics.snapshot('100');
  const attempt = pending.attempts[0];
  const code = await topics.recover(pending, a, attempt.attemptId, 'challenge');
  assert.equal(typeof code, 'string');
  const unpaired = await topics.revokeAccess(topics.snapshot('100'), yes);
  resolve({ topicId: 77 });
  await rejected;
  const archive = readFileSync(join(root, 'revoked-access-100-' + pending.operator!.revision), 'utf8');
  assert.equal(archive.includes(String(code)), false);
  assert.match(archive, /"result":77/);
  assert.deepEqual(topics.snapshot('100'), unpaired);
  await assert.rejects(topics.observeRecovery(pending, { chatId: '20', senderId: '20', topicId: 77, code: String(code) }, yes));

  await topics.pair(unpaired, '21', yes);
  for (const setting of ['typing', 'files', 'cleanup', 'startup'] as const)
    await topics.configure(topics.snapshot('100'), undefined, setting, true, yes);
  const options = { paused: false, operatorId: '21', fence: yes };
  for (const mode of ['shared', 'dedicated']) {
    const source = accounts.modeSnapshot('100');
    assert.equal(source.mode, mode);
    const change = await accounts.beginMode(source, options);
    try { await change.confirm(); await change.finish(); }
    finally { await change.close(); }
  }
  const clean = topics.snapshot('100');
  assert.equal(topics.selected(clean), undefined);
  assert.equal(clean.files, undefined);
  assert.equal(clean.typing, undefined);
  assert.equal(clean.cleanup, undefined);
  assert.equal(clean.accessRevision, unpaired.accessRevision);
  assert.equal(clean.operator?.chatId, '21');
  assert.deepEqual(clean.links, []);
  assert.deepEqual(clean.attempts, []);
  assert.equal(topics.wasRevokedTopic(clean, 77), false);
});

for (const change of ['rotate', 'remove']) test('late shared identity cannot cross ' + change, async t => {
  const { dir, target, accounts, register } = await fixture(t);
  const delayed = new TelegramAccounts(dir, async () => {
    if (change === 'rotate') await accounts.importToken('100:rotated', { replaceBotId: '100' });
    else {
      await accounts.retireRegistration('100', accounts.removalSnapshot('100'));
      await register('100');
    }
    return Response.json({ ok: true, result: { id: 100, is_bot: true, first_name: 'Old', username: 'old_bot',
      can_join_groups: true, can_read_all_group_messages: false } });
  });
  await assert.rejects(delayed.sharedClient('100', target.generation, yes).getMe());
  assert.notEqual(accounts.topics.snapshot('100').generation, target.generation);
  assert.equal(accounts.list()[0].username, 'TestBot');
});

test('prospective promotion preserves assignment, cutoff and mailbox; invalid or lost evidence fails closed', async t => {
  const { dir, topics, target, connect, mailbox, accounts } = await fixture(t);
  const session = { sessionId: 'new', sessionFile: join(dir, 'new.jsonl') };
  const inbox = new Inbox(dir, session.sessionId, session.sessionFile);
  const writer = await inbox.claimWriter();
  t.after(() => writer.close());
  const provisional = writer.enableProof();
  const transition = { session, provisional, fence: writer.fence };
  const transcript = () => sessionTranscript(session.sessionFile, session.sessionId);
  assert.equal(transcript(), 'missing');
  assert.equal(sessionTranscript(dir, 'new'), 'invalid');
  await assert.rejects(connect({ ...transition, provisional: { ...provisional, nonce: randomUUID() } }, 11));
  assert.equal(topics.snapshot('100').attempts.length, 0);
  const scope = await connect(transition, 11);
  const before = topics.snapshot('100');
  const address = mailboxScope(before, before.links[0]);
  const receive = () => topics.withReception(scope, new AbortController().signal, current => assert.ok(current()));
  assert.deepEqual(topics.current(scope).provisional, provisional);
  const replacement = await accounts.tokenSnapshot('100');
  assert.equal(replacement.provisional, 1);
  assert.equal(replacement.exceptional, 1);
  await assert.rejects(accounts.replaceToken(replacement, '100:new'), /Save and promote unfinished sessions/);
  assert.deepEqual(topics.snapshot('100'), before);
  await assert.rejects(topics.beginRename(scope, 'Project', 'Unexpected', false, yes));
  await assert.rejects(topics.promote(scope, provisional, yes));
  writeFileSync(session.sessionFile, '{"type":"session","id":"other"}\n');
  assert.equal(transcript(), 'invalid');
  await assert.rejects(receive());
  await assert.rejects(topics.promote(scope, provisional, yes));
  const saved = '{"type":"session","id":"new"}\n';
  writeFileSync(session.sessionFile, saved);
  assert.equal(transcript(), 'saved');
  await receive();
  unlinkSync(session.sessionFile);
  await assert.rejects(receive());
  await writer.close();
  await assert.rejects(topics.retireProvisional(topics.snapshot('100'), topics.snapshot('100').links[0], yes));
  const next = await inbox.claimWriter();
  t.after(() => next.close());
  await assert.rejects(topics.promote(scope, next.proof, yes));
  writeFileSync(session.sessionFile, saved);
  await assert.rejects(topics.promote(scope, provisional, yes));
  await assert.rejects(topics.promote(scope, next.proof, () => false));
  const claimAvatar = () => accounts.claimSharedAvatar(scope, target.registrationId, next.fence, new AbortController().signal);
  await assert.rejects(claimAvatar(), /authority/);
  await topics.promote(scope, next.proof, next.fence);
  const avatar = await claimAvatar();
  assert.ok(avatar && avatar.fence());
  await avatar.close();
  assert.equal(topics.current(scope).provisional, undefined);
  const after = topics.snapshot(target.botId);
  assert.deepEqual(mailboxScope(after, after.links[0]), address);
  assert.equal(mailbox.count(address), 0);
  await receive();
});

test('stopped prospective creation can only be abandoned against its exact evidence', async t => {
  const { dir, topics, target } = await fixture(t);
  const session = { sessionId: 'new', sessionFile: join(dir, 'new.jsonl') };
  const inbox = new Inbox(dir, session.sessionId, session.sessionFile);
  const writer = await inbox.claimWriter();
  const transition = { session, provisional: writer.enableProof(), fence: writer.fence };
  await assert.rejects(topics.prepare(target, transition, 'Project', {
    async verify() {}, async create() { throw new Error('unknown'); },
  }), /unknown/);
  const snapshot = topics.snapshot('100');
  const attempt = snapshot.attempts[0];
  await assert.rejects(topics.retireProvisional(snapshot, attempt, yes));
  await writer.close();
  const other = await inbox.claimWriter();
  await assert.rejects(topics.retireProvisional(snapshot, attempt, yes));
  await other.close();
  await assert.rejects(topics.retireProvisional(snapshot, attempt, () => false));
  await topics.retireProvisional(snapshot, attempt, yes);
  assert.deepEqual(topics.snapshot('100').attempts, [{ ...attempt, status: 'replaced' }]);
  await assert.rejects(topics.retireProvisional(snapshot, attempt, yes));
});

test('shared credentials fail closed for legacy readers, dedicated APIs, missing state and mixed modes', async t => {
  const { accounts, topics, root, target } = await fixture(t);
  const path = join(root, 'account-100');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.token, undefined);
  assert.equal(accounts.list()[0].mode, 'shared');
  assert.throws(() => accounts.bindingSnapshot('100'));
  assert.throws(() => accounts.reserve('100', { ...a.session, assignmentId: randomUUID() }));
  await assert.rejects(accounts.importToken('100:fixture', { replaceBotId: '100', mode: 'dedicated' }));
  await assert.rejects(topics.pair(target, '21', yes));
  writeFileSync(path, JSON.stringify({ ...stored, token: stored.sharedToken }));
  assert.throws(() => accounts.list(), /storage/);
  writeFileSync(path, JSON.stringify(stored));
  await accounts.importToken('101:fixture');
  const data = join(root, 'topics-100');
  writeFileSync(data, JSON.stringify({ ...JSON.parse(readFileSync(data, 'utf8')), links: [{}] }));
  assert.throws(() => topics.snapshot('100'), /storage/);
  unlinkSync(data);
  assert.throws(() => topics.snapshot('100'), /storage/);
  assert.throws(() => accounts.reserve('101', { ...a.session, assignmentId: randomUUID() }), /storage/);
  await assert.rejects(accounts.importToken('100:rotated', { replaceBotId: '100' }), /storage/);
});

test('managed creator bootstrap and replay cannot pair a revoked Shared bot', async t => {
  const { accounts, topics } = await fixture(t);
  await accounts.importToken('200:manager', { role: 'manager' });
  const manager = await accounts.open('200');
  try {
    accounts.setManagerCreator(manager, '20');
    const event = { kind: 'managed_bot' as const, updateId: 7, creatorId: '20', botId: '201' };
    const registration = await accounts.registerManaged(manager, event, undefined, 'shared');
    assert.ok(registration?.managedSetup);
    await accounts.pairManagedTopic(registration.managedSetup, yes);
    const reset = await topics.revokeAccess(topics.snapshot('201'), yes);
    await assert.rejects(accounts.pairManagedTopic(registration.managedSetup, yes));
    assert.equal((await accounts.registerManaged(manager, { ...event, updateId: 8 }))?.managedSetup, undefined);
    assert.deepEqual(topics.snapshot('201'), reset);
  } finally { await manager.close(); }
});

test('only fresh managed registration offers creator access; replay and ownership change cannot expose a dedicated token', async t => {
  const { accounts, topics, root } = await fixture(t);
  await accounts.importToken('200:manager', { role: 'manager' });
  const manager = await accounts.open('200');
  accounts.setManagerCreator(manager, '20');
  const event = { kind: 'managed_bot' as const, updateId: 7, creatorId: '20', botId: '201' };
  const registration = await accounts.registerManaged(manager, event, undefined, 'shared');
  assert.ok(registration?.managedSetup);
  assert.equal(JSON.parse(readFileSync(join(root, 'account-201'), 'utf8')).avatarSetupPending, true);
  assert.equal((await accounts.registerManaged(manager, event))?.managedSetup, undefined);
  assert.equal(topics.snapshot('201').operator, undefined);
  await assert.rejects(accounts.pairManagedTopic({ ...registration.managedSetup, creatorId: '21' }, yes));
  await accounts.pairManagedTopic(registration.managedSetup, yes);
  const target = topics.snapshot('201');
  assert.equal(target.operator?.chatId, '20');
  const prepared = await topics.prepare(target, a, 'Work', provision(42));
  const scope = await topics.activate(target, a, prepared);
  const paused = await topics.update(scope, { paused: true }, yes);
  await assert.rejects(topics.prepare(target, b, 'Other', provision(1)), /Unverified/);
  const pendingId = topics.snapshot('201').attempts.at(-1)!.attemptId;
  const code = await topics.recover(target, b, pendingId, 'challenge');
  assert.ok(typeof code === 'string');
  assert.ok(await topics.observeRecovery(target, { topicId: 99, chatId: '20', senderId: '20', code }, yes));
  const receiver = await accounts.openReceiver('201', target.generation);
  await accounts.registerManaged(manager, { ...event, updateId: 8, creatorId: '21' });
  assert.equal(receiver.fence(), false);
  assert.throws(() => topics.snapshot('201'));
  assert.equal(JSON.parse(readFileSync(join(root, 'account-201'), 'utf8')).token, undefined);
  await receiver.close();
  const rotate = () => accounts.importToken('201:rotated', { replaceBotId: '201' });
  await assert.rejects(rotate(), /Disconnect/);
  const local = topics.disconnectSnapshot('201');
  assert.equal(local.generation, target.generation);
  assert.throws(() => topics.current(paused));
  assert.throws(() => topics.forSession(a.session));
  assert.deepEqual(topics.forSession(a.session, { localOnly: true }), paused);
  await assert.rejects(topics.withAuthority(paused, yes));
  await assert.rejects(topics.update(paused, { paused: false }, yes));
  await assert.rejects(topics.disconnect(scope, yes));
  await assert.rejects(topics.disconnect(paused, () => false));
  await topics.disconnect(paused, yes);
  await assert.rejects(rotate(), /pending/);
  const attempt = local.attempts.at(-1)!;
  await assert.rejects(topics.abandonInitial(local, { ...attempt, ...a.session }, yes));
  await assert.rejects(topics.abandonInitial(local, attempt, () => false));
  await topics.abandonInitial(local, attempt, yes);
  await rotate();
  const verified = topics.snapshot('201');
  assert.notEqual(verified.generation, target.generation);
  assert.equal(verified.attempts.at(-1)?.status, 'replaced');
  assert.equal(verified.attempts.at(-1)?.abandonedCandidate, 99);
  assert.equal(verified.attempts.at(-1)?.challenge, undefined);
  assert.deepEqual(verified.links[0].retired, [paused.assignmentId]);
  await manager.close();
});

test('removal fences a sibling receiver, counts paused but not dormant links, and isolates reimport', async t => {
  const { accounts, topics, other, target, connect, root } = await fixture(t);
  const receiver = await other.openReceiver('100', target.generation);
  const first = await connect(a, 42);
  const stale = accounts.removalSnapshot('100');
  const sibling = await connect(b, 43);
  const paused = await topics.update(first, { paused: true, uploadsEnabled: true }, yes);
  await assert.rejects(accounts.retireRegistration('100', stale), /changed/);
  const both = accounts.removalSnapshot('100');
  assert.equal(both.count, 2);
  await topics.disconnect(sibling, yes);
  await assert.rejects(accounts.retireRegistration('100', both), /changed/);
  assert.ok(receiver.fence());
  const current = accounts.removalSnapshot('100');
  assert.equal(current.count, 1);
  await accounts.retireRegistration('100', current);
  assert.equal(receiver.fence(), false);
  assert.throws(() => topics.current(paused));
  assert.equal(topics.forSession(a.session), undefined);
  assert.ok(other.retired('100', paused.assignmentId));
  assert.ok(other.retired('100', sibling.assignmentId));
  assert.deepEqual(other.list(), []);
  const archive = readFileSync(join(root, readdirSync(root).find(n => n.startsWith('retired-'))!), 'utf8');
  assert.doesNotMatch(archive, /fixture|operator|Enabled|Token/);
  assert.ok(other.staleLocks().some(l => l.name === 'runtime-100'));
  await receiver.close();
  await accounts.importToken('100:fixture', { mode: 'shared' });
  assert.equal(topics.snapshot('100').operator, undefined);
  assert.deepEqual(topics.snapshot('100').links, []);
  assert.notEqual(topics.snapshot('100').registrationId, target.registrationId);
  await assert.rejects(accounts.retireRegistration('100', current), /changed/);
});

test('profile topic disconnect leaves the receiver and sibling authority intact and rejects a stale scope', async t => {
  const { topics, other, accounts, target, connect } = await fixture(t);
  const receiver = await other.openReceiver('100', target.generation);
  t.after(() => receiver.close());
  const first = await connect(a, 42);
  const sibling = await connect(b, 43);
  const exact = await topics.update(first, { paused: true, writesEnabled: false }, yes);
  await assert.rejects(other.topics.disconnect(first, yes, true));
  const before = topics.snapshot('100').links[1];
  await other.topics.disconnect(exact, yes, true);
  assert.equal(accounts.retired('100', exact.assignmentId), true);
  assert.deepEqual(topics.snapshot('100').links[1], before);
  assert.ok(receiver.fence());
  const next = await connect(a, 999);
  assert.equal(next.topicId, exact.topicId);
  assert.equal(topics.current(next).writesEnabled, false);
  await assert.rejects(other.topics.disconnect(exact, yes, true));
  assert.ok(topics.current(sibling));
});

test('read-only creation recovery, exact enable and fresh reassignment retain only restrictions', async t => {
  const { topics, target, connect } = await fixture(t);
  const intent = { ...a, readOnly: true, expectedWrites: false };
  await assert.rejects(topics.prepare(target, intent, 'Project', {
    ...provision(42), async create() { throw new Error('response lost'); },
  }), /response lost/);
  const [pending] = topics.snapshot('100').attempts;
  assert.equal(pending.writesBlocked, true);
  const code = await topics.recover(target, a, pending.attemptId, 'challenge');
  assert.equal(typeof code, 'string');
  if (typeof code !== 'string') throw new Error('Expected challenge');
  assert.equal(await topics.observeRecovery(target, { chatId: '20', senderId: '20', topicId: 42, code }, yes), true);
  await topics.recover(target, a, pending.attemptId, { code, topicId: 42 });
  const first = await connect(a, 999);
  const sibling = await connect(b, 43);
  const before = topics.current(sibling);
  assert.equal(topics.current(first).writesEnabled, false);
  assert.equal(before.writesEnabled, true);
  const paused = await topics.update(first, { paused: true }, yes);
  assert.equal(topics.current(paused).writesEnabled, false);
  await assert.rejects(topics.update(first, { writesEnabled: true }, yes), /authority/);
  const enabled = await topics.update(paused, { paused: false, writesEnabled: true }, yes);
  assert.equal(topics.current(enabled).writesEnabled, true);
  assert.deepEqual(topics.current(sibling), before);
  const blocked = await topics.update(enabled, { writesEnabled: false, uploadsEnabled: true }, yes);
  await topics.disconnect(blocked, yes);
  const reconnected = await connect(a, 999);
  assert.equal(reconnected.topicId, 42);
  assert.equal(topics.current(reconnected).writesEnabled, false);
  assert.equal(topics.current(reconnected).uploadsEnabled, false);
});

test('child activation rechecks the exact parent policy after provisioning', async t => {
  const { dir, topics, target, connect } = await fixture(t);
  const parentSession = { sessionId: 'parent', sessionFile: join(dir, 'parent.jsonl') };
  writeFileSync(parentSession.sessionFile, '{"type":"session","id":"parent"}\n');
  const parent = await connect({ session: parentSession, fence: yes }, 42);
  const child = { ...b, parent };
  const prepared = await topics.prepare(target, child, 'Child', provision(43));
  const blocked = await topics.update(parent, { writesEnabled: false, uploadsEnabled: true }, yes);
  await assert.rejects(topics.activate(target, child, prepared), /authority/);
  assert.equal(topics.forSession(b.session), undefined);
  const next = await topics.activate(target, { ...child, parent: blocked }, prepared);
  assert.equal(topics.current(next).writesEnabled, false);
  assert.equal(topics.current(next).uploadsEnabled, false);
});

test('abandoning an initial attempt fences a submitted create and preserves its late result', async t => {
  const { topics, other, target } = await fixture(t);
  let entered!: () => void;
  let finish!: (result: { topicId: number }) => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const result = new Promise<{ topicId: number }>(resolve => { finish = resolve; });
  const creating = topics.prepare(target, a, 'Pending', {
    async verify() {},
    create() { entered(); return result; },
  });
  const settled = assert.rejects(creating, /authority changed/);
  await submitted;
  const snapshot = other.topics.snapshot('100');
  const expected = snapshot.attempts[0];
  await assert.rejects(other.topics.abandonInitial(snapshot, expected, () => false));
  await other.topics.abandonInitial(snapshot, expected, yes);
  finish({ topicId: 42 });
  await settled;
  const actual = topics.snapshot('100');
  assert.equal(actual.links.length, 0);
  assert.equal(actual.attempts[0].status, 'replaced');
  assert.equal(actual.attempts[0].result, 42);
  await assert.rejects(other.topics.abandonInitial(snapshot, expected, yes));
});

test('automatic title opt-in checks the observed manual edit and supports a same-title local commit', async t => {
  const { topics, connect } = await fixture(t);
  const scope = await connect(a, 42);
  const manual = await topics.beginRename(scope, 'Project', 'Manual', false, yes);
  await topics.finishRename(scope, manual, yes);
  const observed = topics.snapshot('100').links[0];
  const next = await topics.beginRename(scope, 'Manual', 'Suggested', true, yes, observed);
  await assert.rejects(topics.reclaimTitle(scope, observed, yes));
  assert.ok(await topics.finishRename(scope, next, yes));
  const manualAgain = await topics.beginRename(scope, 'Suggested', 'Manual again', false, yes);
  await topics.finishRename(scope, manualAgain, yes);
  const latest = topics.snapshot('100').links[0];
  await assert.rejects(topics.reclaimTitle(scope, observed, yes));
  assert.ok(await topics.reclaimTitle(scope, latest, yes));
  assert.equal(topics.snapshot('100').links[0].managed, true);
});

test('one receiver survives independent claims, pause, disconnect, replacement and dormant reuse', async t => {
  const { accounts, topics, other, target, register, connect } = await fixture(t);
  const receiver = await other.openReceiver('100', target.generation);
  await assert.rejects(accounts.openReceiver('100', target.generation), /claimed/);
  const first = await connect(a, 42);
  const sibling = await connect(b, 43);
  const changed = await topics.update(first, { paused: true, uploadsEnabled: true, writesEnabled: false }, yes);
  assert.throws(() => topics.current(first));
  assert.equal(topics.current(changed).paused, true);
  assert.equal(topics.current(sibling).uploadsEnabled, false);
  assert.throws(() => accounts.remove('100'), /holds/);
  const second = await register('102');
  const move = { ...a, replace: changed };
  const newLink = await topics.prepare(second, move, 'Work', provision(42));
  await assert.rejects(other.topics.activate(second, { ...move, fence: () => false }, newLink));
  assert.ok(topics.current(changed));
  const next = await other.topics.activate(second, move, newLink);
  assert.throws(() => topics.current(changed));
  await other.topics.disconnect(next, yes);
  await assert.rejects(topics.activate(second, a, newLink));
  const back = await connect(a, 99);
  assert.equal(back.topicId, 42);
  assert.notEqual(back.assignmentId, first.assignmentId);
  assert.equal(topics.current(back).uploadsEnabled, false);
  assert.equal(topics.current(back).typingEnabled, false);
  assert.equal(topics.current(back).paused, false);
  assert.equal(topics.current(back).writesEnabled, false);
  assert.deepEqual(topicScope(topics.snapshot('100'), topics.snapshot('100').links[1]), sibling);
  assert.ok(receiver.fence());
  await receiver.close();
  assert.throws(() => accounts.remove('100'), /history/);
  await (await accounts.openReceiver('100', target.generation)).close();
});

test('dedicated and shared claims serialize, recheck both authorities, and never steal a sibling receiver', async t => {
  const { accounts, topics, other, target, connect } = await fixture(t);
  await accounts.importToken('101:fixture');
  const dedicated = accounts.bindingSnapshot('101');
  const prepared = await topics.prepare(target, a, 'Work', provision(45));
  const [shared, exclusive] = await Promise.allSettled([
    topics.activate(target, a, prepared),
    other.claimBinding('101', a.session, dedicated),
  ]);
  assert.equal([shared, exclusive].filter(r => r.status === 'fulfilled').length, 1);
  if (exclusive.status === 'fulfilled') {
    await exclusive.value.close();
    other.unreserve('101', exclusive.value.owner);
  }
  const scope = shared.status === 'fulfilled' ? shared.value : await topics.activate(target, a, prepared);
  await connect(b, 46);
  const receiver = await accounts.openReceiver('100', target.generation);
  assert.throws(() => other.reserve('101', { ...a.session, assignmentId: randomUUID() }));
  await assert.rejects(other.claimBinding('101', a.session, dedicated));
  const claim = await other.claimBinding('101', a.session, dedicated, undefined, undefined,
    { async validate() {}, replaceTopic: scope });
  assert.throws(() => topics.current(scope));
  assert.ok(receiver.fence());
  await assert.rejects(connect(a, 47));
  const replace = { owner: claim.owner, generation: dedicated.generation, revision: dedicated.configuration.revision, botId: '101' };
  await assert.rejects(connect({ ...a, replace: { ...replace, revision: randomUUID() } }, 47));
  assert.ok(claim.fence());
  const restored = await connect({ ...a, replace }, 47);
  assert.equal(restored.topicId, 45);
  assert.equal(claim.fence(), false);
  assert.ok(receiver.fence());
  await claim.close();
  await receiver.close();
});

test('mailbox initialization precedes release; cold lookup finds exact paused assignments and rejects ambiguity', async t => {
  const { topics, mailbox, other, target, root, register, connect } = await fixture(t);
  const scope = await connect(a, 61);
  const paused = await topics.update(scope, { paused: true }, yes);
  assert.deepEqual(other.topics.forSession(a.session), paused);
  assert.equal(other.topics.forSession(b.session), undefined);
  assert.throws(() => other.topics.forSession({ ...a.session, sessionFile: b.session.sessionFile }));
  const snapshot = topics.snapshot(target.botId);
  const address = mailboxScope(snapshot, snapshot.links[0]);
  assert.equal(address.assignmentId, paused.assignmentId);
  assert.equal(address.revision, paused.revision);
  await topics.withAuthority(paused, () => assert.equal(mailbox.count(address), 0));
  const destination = await register('102');
  const move = { ...a, replace: paused };
  const prepared = await topics.prepare(destination, move, 'Work', provision(62));
  writeFileSync(join(root, 'mailbox-102-' + prepared.nextAssignmentId), '{}');
  await assert.rejects(topics.activate(destination, move, prepared), /storage/);
  assert.deepEqual(topics.forSession(a.session), paused);
  const retry = await topics.prepare(destination, move, 'Work', provision(63));
  assert.notEqual(retry.nextAssignmentId, prepared.nextAssignmentId);
  const next = await topics.activate(destination, move, retry);
  assert.deepEqual(other.topics.forSession(a.session), next);
  writeFileSync(join(root, 'owner-103'), JSON.stringify({ ...a.session, assignmentId: randomUUID() }));
  assert.throws(() => topics.forSession(a.session));
});

test('rename CAS suspends automation before submission; verified operator overrides win over success and delayed echoes', async t => {
  const { topics, other, target, connect } = await fixture(t);
  const scope = await connect(a, 64);
  const sibling = await connect(b, 65);
  const edit = (name: string, messageId: number, senderId: string, senderBot?: boolean) => ({
    chatId: '20', context: { chat: { type: 'private' as const } }, triggeredAt: new Date().toISOString(),
    senderId, senderBot, topic: { id: 64, messageId, name },
  });
  const current = () => other.topics.snapshot('100').links[0];
  const attempt = await topics.beginRename(scope, 'Project', 'New', true, yes);
  assert.equal(current().managed, false);
  assert.ok(other.topics.renameCurrent(scope, attempt));
  await assert.rejects(other.topics.beginRename(scope, 'Project', 'Again', true, yes));
  assert.equal(await topics.finishRename(scope, randomUUID(), yes), false);
  await topics.observeTopic(target, edit('New', 100, '100', true), yes);
  assert.ok(await topics.finishRename(scope, attempt, yes));
  assert.equal(current().managed, true);
  assert.equal(current().title, 'New');
  assert.equal(await topics.finishRename(scope, attempt, yes), false);
  const pending = await topics.beginRename(scope, 'New', 'Next', true, yes);
  await assert.rejects(topics.observeTopic(target, edit('Forged', 101, '20', false), () => false));
  assert.ok(topics.renameCurrent(scope, pending));
  await other.topics.observeTopic(target, edit('Manual', 102, '20', false), yes);
  assert.equal(topics.renameCurrent(scope, pending), false);
  assert.equal(await topics.finishRename(scope, pending, yes), false);
  await topics.observeTopic(target, edit('Old', 101, '20', false), yes);
  await topics.observeTopic(target, edit('Next', 103, '100', true), yes);
  assert.equal(current().title, 'Manual');
  assert.equal(current().managed, false);
  await assert.rejects(topics.beginRename(scope, 'Manual', 'Again', true, yes));
  const manual = await topics.beginRename(scope, 'Manual', 'Chosen', false, yes);
  assert.ok(await topics.finishRename(scope, manual, yes));
  assert.equal(current().managed, false);
  assert.equal(current().title, 'Chosen');
  assert.ok(topics.current(scope));
  assert.ok(topics.current(sibling));
});

test('unverified service authors suspend title automation without asserting a new name or changing grants', async t => {
  const { topics, target, connect } = await fixture(t);
  const scope = await connect(a, 64);
  const observation = { chatId: '20', senderId: '20', triggeredAt: new Date().toISOString(),
    context: { chat: { type: 'private' as const } }, topic: { id: 64, messageId: 99, name: 'Unknown' } };
  await topics.observeTopic(target, { ...observation, chatId: '21' }, yes);
  assert.ok(topics.snapshot('100').links[0].managed);
  await topics.observeTopic(target, observation, yes);
  const link = topics.snapshot('100').links[0];
  assert.equal(link.title, 'Project');
  assert.equal(link.managed, false);
  assert.ok(topics.current(scope));
});

test('lost creation blocks resubmission; recovery needs the operator, free topic and exact single-use confirmation', async t => {
  const { topics, target, other, connect } = await fixture(t);
  await connect(b, 50);
  let submissions = 0;
  const lost = { ...provision(51), async create() {
    submissions++;
    assert.equal(other.topics.snapshot('100').attempts.at(-1)?.status, 'pending');
    throw new Error('lost');
  } };
  await assert.rejects(topics.prepare(target, a, 'Work', lost), /lost/);
  await assert.rejects(other.topics.prepare(target, a, 'Work', lost), /Recover/);
  assert.equal(submissions, 1);
  const attempt = topics.snapshot('100').attempts.at(-1)!;
  const code = await topics.recover(target, a, attempt.attemptId, 'challenge');
  assert.equal(typeof code, 'string');
  if (typeof code !== 'string') throw new Error('Expected challenge');
  const control = { chatId: '20', senderId: '20', code, topicId: 51 };
  for (const invalid of [{ senderId: '21' }, { chatId: '-20' }, { topicId: 1 }, { topicId: 50 }]) {
    assert.equal(await topics.observeRecovery(target, { ...control, ...invalid }, yes), false);
  }
  await assert.rejects(topics.recover(target, a, attempt.attemptId, { code, topicId: 51 }));
  assert.ok(await other.topics.observeRecovery(target, control, yes));
  assert.equal(await topics.observeRecovery(target, control, yes), false);
  await assert.rejects(topics.recover(target, a, attempt.attemptId, { code, topicId: 52 }));
  const recovered = await topics.recover(target, a, attempt.attemptId, { code, topicId: 51 });
  assert.ok(recovered && typeof recovered !== 'string' && !recovered.managed);
  await assert.rejects(topics.recover(target, a, attempt.attemptId, 'replace'));
  assert.equal((await connect(a, 52)).topicId, 51);
});

test('a late verified result repairs from durable evidence only for the exact owner; invalid results never allow blind retries', async t => {
  const { topics, target, other } = await fixture(t);
  let live = true;
  await assert.rejects(topics.prepare(target, { ...a, fence: () => live }, 'Work', {
    ...provision(60), async create() { live = false; return { topicId: 60 }; },
  }), /authority/);
  const verifyOnly = { ...provision(60), async create(): Promise<never> { throw new Error('Unexpected duplicate'); } };
  const duplicate = { ...a, session: { ...a.session, sessionFile: b.session.sessionFile } };
  await assert.rejects(topics.prepare(target, duplicate, 'Work', verifyOnly), /Recover/);
  const prepared = await other.topics.prepare(target, a, 'Work', verifyOnly);
  assert.equal(prepared.topicId, 60);
  await assert.rejects(topics.activate(target, duplicate, prepared));
  await topics.activate(target, a, prepared);
  await assert.rejects(topics.prepare(target, b, 'Work', provision(1)), /Unverified/);
  await assert.rejects(other.topics.prepare(target, b, 'Work', verifyOnly), /Recover/);
});

test('pending creation blocks rotation until deliberate recovery; no evidence or old authority is transferred', async t => {
  const { accounts, topics, target } = await fixture(t);
  const client = accounts.sharedClient('100', target.generation, yes);
  const rotate = () => accounts.importToken('100:rotated', { replaceBotId: '100' });
  let active = true;
  await assert.rejects(topics.prepare(target, { ...a, fence: () => active }, 'Work', { ...provision(52), async create() {
    await assert.rejects(rotate(), /pending/);
    active = false;
    return { topicId: 52 };
  } }), /authority/);
  await assert.rejects(rotate(), /pending/);
  const pending = topics.snapshot('100');
  assert.equal(pending.generation, target.generation);
  assert.equal(pending.attempts[0].result, 52);
  await topics.recover(pending, a, pending.attempts[0].attemptId, 'replace');
  await rotate();
  await assert.rejects(client.getMe());
  const fresh = topics.snapshot('100');
  assert.equal(fresh.attempts[0].result, 52);
  await assert.rejects(topics.prepare(fresh, a, 'Work', { ...provision(53), async create() { return { rejected: 'Check access' }; } }), /Check access/);
  await topics.prepare(fresh, a, 'Work', provision(54));
  assert.deepEqual(topics.snapshot('100').attempts.map(item => item.status), ['replaced', 'rejected', 'resolved']);
});

test('rotation requires all assignments disconnected; reconnect keeps dormant links but never inherits the old mailbox', async t => {
  const { connect, accounts, topics, mailbox, other, root } = await fixture(t);
  const rotate = () => other.importToken('100:rotated', { replaceBotId: '100' });
  await topics.configure(topics.snapshot('100'), undefined, 'cleanup', true, yes);
  const first = await connect(a, 42);
  await assert.rejects(rotate(), /Disconnect/);
  const sibling = await connect(b, 43);
  const paused = await topics.update(first, { paused: true, uploadsEnabled: true }, yes);
  await topics.disconnect(sibling, yes);
  await assert.rejects(rotate(), /paused/);
  const before = topics.snapshot('100');
  const old = mailboxScope(before, before.links[0]);
  const event = (id: number) => ({ update_id: id, message: { message_id: id, chat: { id: 20, type: 'private' },
    from: { id: 20, is_bot: false }, is_topic_message: true, message_thread_id: 42, text: 'Work' } });
  await topics.withAuthority(paused, () => assert.equal(mailbox.stage(old, event(1), yes), 'staged'));
  await topics.disconnect(paused, yes);
  await rotate();
  const fresh = topics.snapshot('100');
  assert.equal(JSON.parse(readFileSync(join(root, 'account-100'), 'utf8')).avatarSetupPending, undefined);
  assert.notEqual(fresh.generation, paused.generation);
  assert.equal(fresh.cleanup, undefined);
  assert.deepEqual(fresh.operator, before.operator);
  assert.equal(fresh.links.length, 2);
  assert.throws(() => accounts.sharedClient('100', paused.generation, yes));
  const prepared = await topics.prepare(fresh, a, 'Work', provision(99));
  const next = await topics.activate(fresh, a, prepared);
  assert.equal(next.topicId, paused.topicId);
  assert.notEqual(next.assignmentId, paused.assignmentId);
  assert.equal(topics.current(next).uploadsEnabled, false);
  const after = topics.snapshot('100');
  const address = mailboxScope(after, after.links[0]);
  await topics.withAuthority(next, () => {
    assert.equal(mailbox.stage(address, event(1), yes), 'duplicate');
    assert.equal(mailbox.count(address), 0);
    assert.equal(mailbox.stage(address, event(2), yes), 'staged');
    const [stage] = mailbox.pending(address);
    assert.deepEqual(stage.scope, address);
    mailbox.retire(stage, yes);
    assert.equal(mailbox.count(address), 0);
    assert.deepEqual(mailbox.pending(old)[0].scope, old);
  });
});

test('verified replacement fences the receiver, keeps exact saved topics and resumes from installed credential', async t => {
  const { dir, root, accounts, other, topics, connect, mailbox, target } = await fixture(t);
  for (const setting of ['typing', 'files', 'cleanup', 'startup'] as const)
    await topics.configure(topics.snapshot('100'), undefined, setting, true, yes);
  const owners = ['active', 'paused', 'offline'].map(id => saved(dir, id));
  const first = await connect(owners[0], 41);
  const second = await connect(owners[1], 42);
  await connect(owners[2], 43);
  const initial = await accounts.tokenSnapshot('100');
  const paused = await topics.update(second, { paused: true, writesEnabled: false, uploadsEnabled: true, typingEnabled: true }, yes);
  const preview = await other.tokenSnapshot('100');
  assert.equal(preview.count, 3);
  assert.equal(preview.eligible, 3);
  assert.equal(preview.paused, 1);
  const before = topics.snapshot('100');
  await assert.rejects(other.replaceToken(initial, '100:new'), /scope changed/);
  await assert.rejects(other.replaceToken(preview, '101:new'), /registered bot ID/);
  await assert.rejects(other.replaceToken(preview, '100:webhook'), /webhook/);
  const refreshed = await other.replaceToken(preview, '100:fixture');
  assert.equal(refreshed.pending, false);
  assert.deepEqual(topics.snapshot('100'), before);

  const old = mailboxScope(before, before.links[0]);
  const event = { update_id: 1, message: { message_id: 1, chat: { id: 20, type: 'private' },
    from: { id: 20, is_bot: false }, is_topic_message: true, message_thread_id: 41, text: 'Work' } };
  await topics.withAuthority(first, () => assert.equal(mailbox.stage(old, event, yes), 'staged'));
  const receiver = await accounts.openReceiver('100', target.generation);
  try {
    assert.equal((await other.replaceToken(preview, '100:new')).pending, true);
    assert.equal(receiver.fence(), false);
    assert.equal((await other.tokenSnapshot('100')).installed, false);
    assert.throws(() => topics.snapshot('100'), /Finish replacing/);
    await assert.rejects(topics.withAuthority(first, () => assert.fail('old stage ran')));
    await assert.rejects(other.replaceToken(preview, '100:new'), /scope changed/);
    const frozen = await other.tokenSnapshot('100');
    assert.equal((await other.replaceToken(frozen, '100:new')).pending, true);
    assert.deepEqual((await other.tokenSnapshot('100')).runtimeLock, frozen.runtimeLock);
  } finally { await receiver.close(); }

  const write = BotRegistry.prototype.write;
  const fault = t.mock.method(BotRegistry.prototype, 'write', function (this: BotRegistry, name: string, value: object, replace?: boolean) {
    if (name === 'account-100' && 'sharedToken' in value) throw new Error('injected final publication interruption');
    write.call(this, name, value, replace);
  });
  const frozen = await other.tokenSnapshot('100');
  try { await assert.rejects(other.replaceToken(frozen, '100:new'), /publication interruption/); }
  finally { fault.mock.restore(); }
  const installed = await accounts.tokenSnapshot('100');
  assert.equal(installed.installed, true);
  assert.equal(accounts.removalSnapshot('100').count, 3);
  const protectedRecord = JSON.parse(readFileSync(join(root, 'account-100'), 'utf8'));
  assert.equal(protectedRecord.transitionToken, '100:new');
  assert.doesNotMatch(JSON.stringify(protectedRecord.rotation), /100:(fixture|new)/);
  assert.throws(() => topics.snapshot('100'), /Finish replacing/);
  assert.equal((await accounts.replaceToken(installed)).pending, false);
  const fresh = topics.snapshot('100');
  assert.notEqual(fresh.generation, before.generation);
  assert.equal(fresh.registrationId, before.registrationId);
  assert.deepEqual(fresh.operator, before.operator);
  assert.deepEqual(fresh.typing, before.typing);
  assert.deepEqual(fresh.files, before.files);
  assert.equal(fresh.cleanup, undefined);
  assert.equal(topics.selected(fresh), undefined);
  for (const [i, owner] of owners.entries()) {
    const current = topics.forSession(owner.session)!;
    assert.equal(current.topicId, 41 + i);
    assert.notEqual(current.assignmentId, before.links[i].assignment?.assignmentId);
    assert.equal(topics.current(current).paused, i === 1);
    assert.equal(topics.current(current).writesEnabled, i !== 1);
    assert.equal(fresh.links[i].assignment!.uploadsEnabled, false);
    assert.equal(fresh.links[i].assignment!.typingEnabled, false);
    assert.equal(topics.current(current).uploadsEnabled, true);
    assert.equal(topics.current(current).typingEnabled, true);
    assert.equal(mailbox.count(mailboxScope(fresh, fresh.links[i])), 0);
  }
  assert.throws(() => topics.current(paused));
  assert.equal(mailbox.stage(mailboxScope(fresh, fresh.links[0]), event, yes), 'duplicate');
  assert.equal(mailbox.count(old), 1);
  assert.equal(JSON.parse(readFileSync(join(root, 'account-100'), 'utf8')).sharedToken, '100:new');
});

test('same-bot repair preserves a submitted mode journal and exact partial write prefix', async t => {
  const { dir, accounts, other, connect, topics, root, invalidate } = await fixture(t);
  const options = saved(dir);
  const topic = await connect(options, 41);
  await topics.update(topic, { paused: true }, yes);
  const change = await accounts.beginMode(accounts.modeSnapshot('100'), options);
  await change.submit();
  await change.confirm();
  const write = BotRegistry.prototype.write;
  const fault = t.mock.method(BotRegistry.prototype, 'write', function (this: BotRegistry, name: string, value: object, replace?: boolean) {
    if (name === 'topics-100') throw new Error('injected mode interruption');
    write.call(this, name, value, replace);
  });
  try { await assert.rejects(change.finish(), /mode interruption/); }
  finally { fault.mock.restore(); }
  const before = accounts.modeSnapshot('100');
  invalidate();
  await assert.rejects(other.inspectMode(before));
  const scope = await other.tokenSnapshot('100');
  try { await assert.rejects(other.replaceToken(scope, '100:new'), /release its lock/); }
  finally { await change.close(); }
  assert.equal((await other.replaceToken(scope, '100:new')).account.modePending, true);
  const after = accounts.modeSnapshot('100');
  assert.deepEqual({ ...after, credentialGeneration: undefined }, { ...before, credentialGeneration: undefined });
  assert.notEqual(after.credentialGeneration, before.generation);
  assert.equal(after.pending?.submitted, true);
  assert.equal(after.pending?.committing, true);
  assert.throws(() => topics.snapshot('100'), /Finish/);
  await assert.rejects(other.beginMode(before, options), /preview again/);
  const serialized = JSON.parse(readFileSync(join(root, 'account-100'), 'utf8'));
  assert.equal(serialized.transitionToken, '100:new');
  assert.doesNotMatch(JSON.stringify(serialized.transition), /100:(fixture|new)/);
  const resume = await other.beginMode(after, options);
  try {
    await assert.rejects(resume.submit(), /Do not retry/);
    await assert.rejects(resume.cancel());
    assert.equal((await other.inspectMode(after)).botId, '100');
    await resume.confirm();
    await resume.finish();
  } finally { await resume.close(); }
  const binding = accounts.bindingSnapshot('100');
  assert.equal(binding.generation, before.pending?.targetGeneration);
  assert.equal(binding.reservation?.assignmentId, before.pending?.assignmentId);
});

test('interrupted shared creation and removal repair only validated empty orphans and never adopt old pairing', async t => {
  const { accounts, topics, root, target } = await fixture(t);
  await accounts.importToken('101:fixture', { mode: 'shared' });
  const unpaired = topics.snapshot('101');
  unlinkSync(join(root, 'account-101'));
  await assert.rejects(accounts.importToken('101:fixture'), /storage/);
  await accounts.importToken('101:fixture', { mode: 'shared' });
  assert.notEqual(topics.snapshot('101').registrationId, unpaired.registrationId);
  unlinkSync(join(root, 'account-100'));
  await accounts.importToken('100:fixture', { mode: 'shared' });
  const restored = topics.snapshot('100');
  assert.notEqual(restored.registrationId, target.registrationId);
  assert.equal(restored.operator, undefined);
  unlinkSync(join(root, 'account-100'));
  accounts.remove('100');
  assert.throws(() => readFileSync(join(root, 'topics-100')), { code: 'ENOENT' });
});

test('orphaned dormant links, pending attempts and malformed registrations cannot be removed or overwritten', async t => {
  const { accounts, topics, connect, register, root } = await fixture(t);
  await topics.disconnect(await connect(a, 42), yes);
  const pending = await register('102');
  await assert.rejects(topics.prepare(pending, b, 'Other', provision(1)), /Unverified/);
  await register('103');
  const damaged = join(root, 'topics-103');
  writeFileSync(damaged, JSON.stringify({ ...JSON.parse(readFileSync(damaged, 'utf8')), unexpected: true }));
  for (const botId of ['100', '102', '103']) {
    unlinkSync(join(root, 'account-' + botId));
    const path = join(root, 'topics-' + botId);
    const original = readFileSync(path, 'utf8');
    assert.throws(() => accounts.remove(botId), /storage/);
    await assert.rejects(accounts.importToken(botId + ':fixture', { mode: 'shared' }), /storage/);
    assert.equal(readFileSync(path, 'utf8'), original);
  }
});

function saved(dir: string, sessionId = 'owner') {
  const session = { sessionId, sessionFile: join(dir, sessionId + '.jsonl') };
  writeFileSync(session.sessionFile, JSON.stringify({ type: 'session', id: session.sessionId }) + '\n');
  return { session, fence: yes, paused: true, operatorId: '20' };
}

async function quitFixture(t: TestContext) {
  const { dir, topics, target, register, mailbox } = await fixture(t);
  const owner = saved(dir);
  const snapshot = () => topics.snapshot('100');
  await topics.configure(target, undefined, 'cleanup', 'saved', yes);
  await topics.configure(snapshot(), undefined, 'startup', true, yes);
  const choice = topics.selection()!;
  const before = snapshot();
  const link = await topics.prepare(before, owner, 'Project', provision(42));
  const scope = await topics.activate(before, owner, link);
  const quit = async (active = scope) => {
    const candidate = await topics.disconnect(active, yes, false, before.cleanup, true);
    assert.ok(candidate);
    const intent = await topics.beginDelete(candidate.snapshot, candidate.link, yes, true);
    assert.equal(intent.deletion?.savedQuit?.assignmentId, active.assignmentId);
    assert.equal(topics.resumeLink(snapshot(), owner.session), undefined);
    await topics.finishDelete(candidate.snapshot, intent, 'deleted');
    const replaceLink = topics.resumeLink(snapshot(), owner.session);
    assert.ok(replaceLink);
    return { ...owner, replaceLink, resume: { choice, attemptId: randomUUID() } };
  };
  return { owner, scope, snapshot, topics, quit, choice, register, mailbox };
}

test('only rejected replacements after saved quit consume the reopening opportunity', async t => {
  const { owner, topics, snapshot, quit } = await quitFixture(t);
  const rejectReplacement = async () => {
    const replaceLink = snapshot().links[0];
    await assert.rejects(topics.prepare(snapshot(), { ...owner, replaceLink }, replaceLink.title, {
      ...provision(43), async create() { return { rejected: 'Replacement rejected' }; },
    }), /Replacement rejected/);
  };
  await rejectReplacement();
  const resume = await quit();
  await rejectReplacement();
  assert.equal(topics.resumeLink(snapshot(), owner.session), undefined);
  await assert.rejects(topics.prepare(snapshot(), resume, () => 'Retry', provision(44)));
});

test('saved quit confirmation authorizes one new assignment per cycle, preserving manual naming and exact proof', async t => {
  const { owner, scope, snapshot, topics, quit } = await quitFixture(t);
  const first = await quit();
  const { generation: _generation, ...tampered } = snapshot();
  tampered.links[0].deletion!.savedQuit!.assignmentId = randomUUID();
  assert.throws(() => validateTopics(tampered, '100'));
  assert.equal(topics.resumeLink(snapshot(), { ...owner.session, sessionFile: 'other' }), undefined);
  const prepared = await topics.prepare(snapshot(), first, used => {
    assert.ok(!used.includes(first.replaceLink.title));
    return 'Current';
  }, provision(43));
  assert.equal(prepared.title, 'Current');
  assert.equal(topics.resumeLink(snapshot(), owner.session), undefined);
  await assert.rejects(topics.activateDormant(snapshot(), first, prepared));
  const next = await topics.activate(snapshot(), first, prepared);
  assert.notEqual(next.assignmentId, scope.assignmentId);
  assert.equal(next.topicId, 43);
  await assert.rejects(topics.activate(snapshot(), first, prepared));
  const rename = await topics.beginRename(next, 'Current', 'Manual', false, yes);
  assert.ok(await topics.finishRename(next, rename, yes));
  const second = await quit(next);
  const { generation: _current, ...invalid } = snapshot();
  const proof = invalid.links[0].deletion!.savedQuit!;
  proof.lastAttemptId = first.replaceLink.attemptId;
  assert.throws(() => validateTopics(invalid, '100'));
  const sibling = { ...invalid.attempts[0], ...b.session, status: 'rejected' as const, attemptId: randomUUID() };
  delete sibling.result;
  invalid.attempts.push(sibling);
  proof.lastAttemptId = second.replaceLink.attemptId;
  validateTopics(invalid, '100');
  proof.lastAttemptId = sibling.attemptId;
  assert.throws(() => validateTopics(invalid, '100'));
  await assert.rejects(topics.prepare(snapshot(), second, () => 'Changed', provision(44)));
  await topics.configure(snapshot(), second.resume.choice, 'startup', true, yes, true);
  second.resume.choice = topics.selection()!;
  const last = await topics.prepare(snapshot(), second, 'Manual', provision(44));
  const readOnly = await topics.activate(snapshot(), second, last);
  assert.equal(topics.current(readOnly).writesEnabled, false);
  assert.equal(snapshot().links[0].managed, false);
  assert.equal(snapshot().links[0].cleanup, snapshot().cleanup);
  assert.deepEqual(snapshot().retiredLinks?.map(l => l.topicId), [42, 43]);
});

test('legacy cleanup never covers saved quit, including after a scope upgrade', async t => {
  const { dir, topics, target } = await fixture(t);
  const owner = saved(dir);
  const snapshot = () => topics.snapshot('100');
  await topics.configure(target, undefined, 'cleanup', true, yes);
  const legacy = snapshot();
  const link = await topics.prepare(legacy, owner, 'Project', provision(42));
  const scope = await topics.activate(legacy, owner, link);
  assert.equal(await topics.disconnect(scope, yes, false, legacy.cleanup, true), undefined);
  await topics.configure(snapshot(), undefined, 'cleanup', 'saved', yes);
  assert.notEqual(snapshot().cleanup, legacy.cleanup);
  assert.equal(await topics.disconnect(scope, yes, false, snapshot().cleanup, true), undefined);
  assert.deepEqual(topics.forSession(owner.session), scope);
  await topics.disconnect(scope, yes);
  await assert.rejects(topics.beginDelete(snapshot(), snapshot().links[0], yes, true));
});

test('saved quit preserves paused, read-only and backlogged assignments', async t => {
  const { scope, topics, snapshot, mailbox } = await quitFixture(t);
  let current = scope;
  const preserved = async () => {
    assert.equal(await topics.disconnect(current, yes, false, snapshot().cleanup, true), undefined);
    assert.deepEqual(topics.forSession(scope), current);
  };
  current = await topics.update(current, { paused: true }, yes);
  await preserved();
  current = await topics.update(current, { paused: false, writesEnabled: false }, yes);
  await preserved();
  current = await topics.update(current, { writesEnabled: true }, yes);
  const address = mailboxScope(snapshot(), snapshot().links[0]);
  assert.equal(mailbox.stage(address, { update_id: 1, message: { message_id: 1, chat: { id: 20, type: 'private' },
    from: { id: 20, is_bot: false }, is_topic_message: true, message_thread_id: 42, text: 'Waiting' } }, yes), 'staged');
  await preserved();
});

test('rejected quit followed by manual deletion never authorizes reopening', async t => {
  const { scope, owner, topics, snapshot } = await quitFixture(t);
  const candidate = await topics.disconnect(scope, yes, false, snapshot().cleanup, true);
  assert.ok(candidate);
  const intent = await topics.beginDelete(candidate.snapshot, candidate.link, yes, true);
  await topics.finishDelete(candidate.snapshot, intent, 'rejected');
  await assert.rejects(topics.beginDelete(snapshot(), snapshot().links[0], yes, true));
  const manual = await topics.beginDelete(snapshot(), snapshot().links[0], yes);
  await topics.finishDelete(snapshot(), manual, 'deleted');
  assert.equal(topics.resumeLink(snapshot(), owner.session), undefined);
});

test('a later connection and disconnect on another bot permanently supersede saved quit authority', async t => {
  const { owner, topics, snapshot, quit, register } = await quitFixture(t);
  const resume = await quit();
  const other = await register('101');
  const prepared = await topics.prepare(other, owner, 'New', provision(50));
  await topics.disconnect(await topics.activate(other, owner, prepared), yes);
  assert.equal(topics.resumeLink(snapshot(), owner.session), undefined);
  await assert.rejects(topics.prepare(snapshot(), resume, () => 'Old', provision(51)));
});

test('selection ABA and manual abandonment fence a prepared successor without recreating it', async t => {
  const { owner, topics, snapshot, quit, choice } = await quitFixture(t);
  const resume = await quit();
  const prepared = await topics.prepare(snapshot(), resume, () => 'Current', provision(43));
  await topics.configure(snapshot(), choice, 'startup', false, yes);
  await topics.configure(snapshot(), undefined, 'startup', true, yes);
  await assert.rejects(topics.activate(snapshot(), resume, prepared));
  await topics.recover(snapshot(), { ...owner, replaceLink: resume.replaceLink }, prepared.attemptId, 'replace');
  assert.equal(topics.resumeLink(snapshot(), owner.session), undefined);
  await assert.rejects(topics.prepare(snapshot(), { ...resume, resume: { choice: topics.selection()!, attemptId: randomUUID() } },
    () => 'Retry', provision(44)));
});

test('linked replacement commits once after mailbox setup, preserving manual policy, restrictions and retired evidence', async t => {
  const { dir, topics, other, target, root, mailbox, connect, accounts } = await fixture(t);
  const owner = saved(dir);
  const scope = await connect(owner, 31);
  const rename = await topics.beginRename(scope, 'Project', 'Manual', false, yes);
  assert.ok(await topics.finishRename(scope, rename, yes));
  const paused = await topics.update(scope, { paused: true, writesEnabled: false, uploadsEnabled: true }, yes);
  await assert.rejects(topics.markUnavailable(scope, yes));
  await topics.markUnavailable(paused, yes);
  const snapshot = other.topics.snapshot('100');
  const old = snapshot.links[0];
  assert.equal(old.unavailable, true);
  assert.deepEqual(topicScope(snapshot, old), paused);
  const address = mailboxScope(snapshot, old);
  assert.equal(mailbox.stage(address, { update_id: 1, message: { message_id: 1, chat: { id: 20, type: 'private' },
    from: { id: 20, is_bot: false }, is_topic_message: true, message_thread_id: 31, text: 'Old' } }, yes), 'staged');
  const replace = { ...owner, replaceLink: old };
  await assert.rejects(topics.prepare(target, replace, 'Wrong name', provision(32)));
  const prepared = await topics.prepare(target, replace, 'Manual', provision(32));
  await assert.rejects(topics.activateDormant(target, replace, prepared));
  await assert.rejects(topics.activate(target, { ...owner, replaceLink: { ...old, managed: true } }, prepared));
  writeFileSync(join(root, 'mailbox-100-' + prepared.nextAssignmentId), '{}');
  await assert.rejects(topics.activate(target, replace, prepared), /storage/);
  assert.deepEqual(other.topics.forSession(owner.session), paused);
  const retry = await other.topics.prepare(target, replace, 'Manual', { ...provision(33), async create() { assert.fail(); } });
  assert.notEqual(retry.nextAssignmentId, prepared.nextAssignmentId);
  const next = await topics.activate(target, replace, retry);
  assert.deepEqual(other.topics.forSession(owner.session), next);
  assert.throws(() => topics.current(paused));
  await assert.rejects(topics.markUnavailable(paused, yes));
  const result = topics.snapshot('100');
  assert.equal(result.links.length, 1);
  const [link] = result.links;
  assert.equal(link.topicId, 32);
  assert.equal(link.unavailable, undefined);
  assert.equal(link.title, 'Manual');
  assert.equal(link.managed, false);
  assert.notEqual(next.assignmentId, paused.assignmentId);
  assert.equal(link.assignment!.paused, true);
  assert.equal(link.assignment!.writesEnabled, false);
  assert.equal(link.assignment!.uploadsEnabled, false);
  assert.equal(mailbox.count(mailboxScope(result, link)), 0);
  assert.equal(mailbox.count(address), 1);
  assert.equal(result.retiredLinks![0].unavailable, true);
  assert.deepEqual(result.retiredLinks![0].retired, [paused.assignmentId]);
  const change = await accounts.beginMode(accounts.modeSnapshot('100'), owner);
  await assert.rejects(topics.prepare(result, { ...owner, replaceLink: link }, 'Manual', provision(34)));
  await assert.rejects(topics.markUnavailable(next, yes));
  await change.confirm();
  await change.finish();
  await change.close();
  const back = await accounts.beginMode(accounts.modeSnapshot('100'), owner);
  await back.confirm();
  assert.equal((await back.prepare('Manual', provision(35))).topicId, 32);
  await back.finish();
  await back.close();
  assert.deepEqual(topics.snapshot('100').retiredLinks, result.retiredLinks);
});

test('dormant replacement recovers only a distinct free topic and never displaces a different assignment', async t => {
  const { dir, topics, other, target, connect, register } = await fixture(t);
  const owner = saved(dir);
  const old = await connect(owner, 41);
  await topics.disconnect(old, yes);
  const second = await register('102');
  const active = await topics.activate(second, owner, await topics.prepare(second, owner, 'Elsewhere', provision(42)));
  const replace = { ...owner, replaceLink: topics.snapshot('100').links[0] };
  const lost = { ...provision(43), async create(): Promise<never> { throw new Error('lost'); } };
  await assert.rejects(topics.prepare(target, replace, 'Project', lost), /lost/);
  await assert.rejects(other.topics.prepare(target, replace, 'Project', lost), /Recover/);
  const pending = topics.snapshot('100').attempts.at(-1)!;
  assert.equal(pending.replaceAttemptId, replace.replaceLink.attemptId);
  const code = await topics.recover(target, replace, pending.attemptId, 'challenge');
  assert.ok(typeof code === 'string');
  const control = { chatId: '20', senderId: '20', topicId: 41, code };
  assert.equal(await topics.observeRecovery(target, control, yes), false);
  assert.ok(await topics.observeRecovery(target, { ...control, topicId: 43 }, yes));
  const candidate = await topics.recover(target, replace, pending.attemptId, { code, topicId: 43 });
  assert.ok(candidate && typeof candidate !== 'string');
  assert.deepEqual(topics.snapshot('100').links, [replace.replaceLink]);
  await assert.rejects(topics.activate(target, replace, candidate));
  await topics.activateDormant(target, replace, candidate);
  const [link] = topics.snapshot('100').links;
  assert.equal(link.topicId, 43);
  assert.equal(link.assignment, undefined);
  assert.deepEqual(other.topics.forSession(owner.session), active);
  await assert.rejects(topics.prepare(target, a, 'Other', provision(41)), /recovery/);
  const attempt = topics.snapshot('100').attempts.at(-1)!;
  const challenge = await topics.recover(target, a, attempt.attemptId, 'challenge');
  assert.ok(typeof challenge === 'string');
  assert.equal(await topics.observeRecovery(target, { ...control, code: challenge }, yes), false);
});

test('mode changes freeze both authorities, restore only operator access and reuse a dormant manual topic with fresh ownership', async t => {
  const { accounts, topics, other, connect, dir, root, mailbox } = await fixture(t);
  const options = saved(dir);
  const scope = await connect(options, 23);
  const signal = new AbortController().signal;
  const registration = topics.snapshot('100').registrationId;
  const avatar = await accounts.profile('100', yes).claimAvatar(signal);
  assert.ok(avatar && avatar.fence());
  await assert.rejects(other.beginMode(other.modeSnapshot('100'), options), /avatar/);
  await avatar.close();
  assert.equal(await accounts.claimSharedAvatar(scope, registration, yes, signal), undefined);
  const rename = await topics.beginRename(scope, 'Project', 'Manual', false, yes);
  assert.ok(await topics.finishRename(scope, rename, yes));
  await topics.update(scope, { paused: true, uploadsEnabled: true, writesEnabled: false }, yes);
  const source = accounts.modeSnapshot('100');
  const old = mailboxScope(source.topics!, source.topics!.links[0]);
  const event = { update_id: 1, message: { message_id: 1, chat: { id: 20, type: 'private' },
    from: { id: 20, is_bot: false }, is_topic_message: true, message_thread_id: 23, text: 'Work' } };
  assert.equal(mailbox.stage(old, event, yes), 'staged');
  const op = await accounts.beginMode(source, options);
  assert.equal(other.list()[0].modePending, true);
  await assert.rejects(other.beginMode(other.modeSnapshot('100'), options), /holds/);
  assert.throws(() => other.topics.snapshot('100'), /Finish/);
  assert.throws(() => other.bindingSnapshot('100'), /Finish/);
  await assert.rejects(other.importToken('100:rotate', { replaceBotId: '100' }), /Finish/);
  assert.throws(() => other.remove('100'), /Finish/);
  await op.submit();
  await op.close();
  const interrupted = other.modeSnapshot('100');
  assert.equal(interrupted.pending?.submitted, true);
  const finish = await other.beginMode(interrupted, options);
  await assert.rejects(finish.submit(), /Do not retry/);
  await finish.confirm();
  await assert.rejects(finish.cancel());
  await finish.finish();
  assert.equal(finish.fence(), false);
  await finish.close();
  const binding = accounts.bindingSnapshot('100');
  assert.notEqual(binding.generation, source.generation);
  assert.notEqual(binding.reservation!.assignmentId, scope.assignmentId);
  assert.equal(binding.modeActivation?.paused, true);
  const since = binding.modeActivation!.since;
  assert.deepEqual(binding.configuration.policy, { botId: '100', operatorId: '20', writesEnabled: false, assignmentFenced: true,
    chats: { '20': since }, senders: { '20': since } });
  await assert.rejects(accounts.open('100', binding.reservation), /Threaded Mode/);
  assert.throws(() => topics.snapshot('100'));
  assert.equal(accounts.removalSnapshot('100').count, 1);
  await accounts.importToken('100:rotated', { replaceBotId: '100' });
  const back = await accounts.beginMode(accounts.modeSnapshot('100'), options);
  await back.confirm();
  const link = await back.prepare('Do not rename', { ...provision(23), async create() { assert.fail(); } });
  assert.equal(link.title, 'Manual');
  assert.equal(link.managed, false);
  await back.finish();
  await back.close();
  const target = topics.snapshot('100');
  assert.notEqual(target.generation, source.generation);
  const active = target.links[0];
  assert.deepEqual(active.retired, [scope.assignmentId]);
  assert.equal(active.topicId, 23);
  assert.notEqual(active.assignment!.assignmentId, scope.assignmentId);
  assert.equal(active.assignment!.paused, true);
  assert.equal(active.assignment!.writesEnabled, false);
  assert.equal(active.assignment!.uploadsEnabled, false);
  assert.equal(active.assignment!.typingEnabled, false);
  assert.throws(() => topics.current(scope));
  assert.equal(mailbox.count(mailboxScope(target, active)), 0);
  assert.equal(mailbox.count(old), 1);
  assert.equal(mailbox.stage(mailboxScope(target, active), event, yes), 'duplicate');
  unlinkSync(join(root, 'config-100'));
  assert.throws(() => topics.snapshot('100'), /storage/);
});

test('idle conversion stays idle, never steals a session, and cancellation restores only the intact source', async t => {
  const { accounts, dir, root } = await fixture(t);
  const options = { paused: false, operatorId: '20', fence: yes };
  const expected = accounts.modeSnapshot('100');
  await assert.rejects(accounts.beginMode(expected, saved(dir)), /owner/);
  await assert.rejects(accounts.beginMode(expected, { ...options, operatorId: '21' }), /conflicts/);
  const cancel = await accounts.beginMode(expected, options);
  await cancel.submit();
  await cancel.cancel();
  await cancel.close();
  assert.deepEqual(accounts.modeSnapshot('100'), expected);
  const op = await accounts.beginMode(expected, options);
  await op.confirm();
  await op.finish();
  await op.close();
  const dedicated = accounts.modeSnapshot('100');
  assert.equal(dedicated.reservation, undefined);
  const binding = accounts.bindingSnapshot('100');
  const { assignmentFenced: _fenced, ...downgrade } = binding.configuration.policy;
  await assert.rejects(accounts.saveUnassigned('100', binding, downgrade), /storage/);
  const activate = await accounts.beginMode(dedicated, options);
  await activate.confirm();
  await activate.finish();
  await activate.close();
  assert.deepEqual(accounts.topics.snapshot('100').links, []);
  const preview = accounts.removalSnapshot('100');
  assert.equal(preview.count, 0);
  await accounts.retireRegistration('100', preview);
  assert.deepEqual(accounts.list(), []);
  assert.throws(() => readFileSync(join(root, 'config-100')));
});

test('converted dedicated removal archives dormant history without transferring old mailbox work on reimport', async t => {
  const { accounts, topics, connect, mailbox, register } = await fixture(t);
  const scope = await connect(a, 42);
  const before = topics.snapshot('100');
  const old = mailboxScope(before, before.links[0]);
  const event = { update_id: 1, message: { message_id: 1, chat: { id: 20, type: 'private' },
    from: { id: 20, is_bot: false }, is_topic_message: true, message_thread_id: 42, text: 'Work' } };
  await topics.withAuthority(scope, () => assert.equal(mailbox.stage(old, event, yes), 'staged'));
  await topics.disconnect(scope, yes);
  const op = await accounts.beginMode(accounts.modeSnapshot('100'), { paused: false, operatorId: '20', fence: yes });
  await op.confirm();
  await op.finish();
  await op.close();
  const preview = accounts.removalSnapshot('100');
  assert.equal(preview.count, 0);
  await accounts.retireRegistration('100', preview);
  assert.ok(accounts.retired('100', scope.assignmentId));
  const fresh = await register('100');
  const next = await topics.activate(fresh, a, await topics.prepare(fresh, a, 'New', provision(42)));
  const current = topics.snapshot('100');
  const address = mailboxScope(current, current.links[0]);
  await topics.withAuthority(next, () => {
    assert.equal(mailbox.stage(address, event, yes), 'duplicate');
    assert.equal(mailbox.count(address), 0);
    assert.equal(mailbox.count(old), 1);
  });
});

test('mode changes refuse stale previews, foreign and sibling owners and pending creations', async t => {
  const { connect, accounts, topics, target, dir } = await fixture(t);
  const options = { ...saved(dir), paused: false };
  const scope = await connect(options, 32);
  const expected = accounts.modeSnapshot('100');
  await assert.rejects(accounts.beginMode(expected, { ...options, session: b.session }), /owner/);
  await topics.update(scope, { writesEnabled: false }, yes);
  await assert.rejects(accounts.beginMode(expected, options), /changed/);
  const second = await connect(b, 33);
  const paused = await topics.update(second, { paused: true }, yes);
  await assert.rejects(accounts.beginMode(accounts.modeSnapshot('100'), options), /other linked/);
  await topics.disconnect(paused, yes);
  await assert.rejects(topics.prepare(target, a, 'Lost', { ...provision(34), async create() { throw new Error('lost'); } }));
  await assert.rejects(accounts.beginMode(accounts.modeSnapshot('100'), options), /pending/);
});

test('uncertain mode provisioning survives restart without another creation; exact challenge recovers it', async t => {
  const { accounts, dir, other } = await fixture(t);
  const options = saved(dir);
  await accounts.importToken('101:agent');
  const owner = { ...options.session, assignmentId: randomUUID() };
  accounts.reserve('101', owner);
  const op = await accounts.beginMode(accounts.modeSnapshot('101'), options);
  await op.confirm();
  await assert.rejects(op.prepare('New', { ...provision(24), async create() { throw new Error('lost'); } }), /lost/);
  await op.close();
  assert.throws(() => other.unreserve('101', owner), /Finish/);
  const snapshot = other.modeSnapshot('101');
  const resume = await other.beginMode(snapshot, options);
  await assert.rejects(resume.finish());
  await resume.confirm();
  await assert.rejects(resume.prepare('New', provision(25)), /Recover/);
  const id = snapshot.pending!.prepared!.attempts[0].attemptId;
  const code = await resume.recover(id, 'challenge');
  assert.ok(typeof code === 'string');
  assert.ok(await resume.observeRecovery({ chatId: '20', senderId: '20', topicId: 24, code }));
  await resume.recover(id, { code, topicId: 24 });
  await resume.finish();
  await resume.close();
  assert.equal(accounts.topics.forSession(options.session)?.topicId, 24);
  assert.equal(accounts.reservation('101'), undefined);
});

test('removal retires uncertain mode work and cold cleanup verifies every remaining file', async t => {
  const { accounts, dir, root, other } = await fixture(t);
  const options = saved(dir);
  await accounts.importToken('101:agent');
  const owner = { ...options.session, assignmentId: randomUUID() };
  accounts.reserve('101', owner);
  const op = await accounts.beginMode(accounts.modeSnapshot('101'), options);
  await op.confirm();
  await assert.rejects(op.prepare('New', { ...provision(24), async create() { throw new Error('lost'); } }), /lost/);
  const attempt = accounts.modeSnapshot('101').pending!.prepared!.attempts[0].attemptId;
  const code = await op.recover(attempt, 'challenge');
  const preview = accounts.removalSnapshot('101');
  assert.equal(preview.count, 1);
  assert.ok(preview.uncertain);
  const remove = BotRegistry.prototype.delete;
  const interrupted = t.mock.method(BotRegistry.prototype, 'delete', function (this: BotRegistry, name: string) {
    remove.call(this, name);
    if (name === 'owner-101') throw new Error('interrupted');
  });
  await assert.rejects(other.retireRegistration('101', preview), /interrupted/);
  interrupted.mock.restore();
  assert.equal(op.fence(), false);
  await op.close();
  const evidence = readFileSync(join(root, 'account-101'), 'utf8');
  assert.ok(evidence.includes(attempt));
  assert.ok(typeof code === 'string' && !evidence.includes(code));
  assert.doesNotMatch(evidence, /101:agent|operatorId|writesEnabled/);
  const file = join(root, 'config-101');
  const config = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(config), revision: randomUUID() }));
  assert.throws(() => other.list(), /Restore/);
  writeFileSync(file, config);
  assert.deepEqual(other.list().map(a => a.botId), ['100']);
  assert.ok(other.retired('101', owner.assignmentId));
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
});

test('only an exact committed prefix can resume after interruption at each registry write', async t => {
  const { dir, root, accounts, other, connect } = await fixture(t);
  const options = { ...saved(dir), paused: false };
  await connect(options, 23);
  const write = BotRegistry.prototype.write;
  const remove = BotRegistry.prototype.delete;
  for (const names of [['config-100', 'owner-100', 'topics-100'], ['topics-100', 'owner-100']]) {
    const snapshot = accounts.modeSnapshot('100');
    let op = await accounts.beginMode(snapshot, options);
    const id = accounts.modeSnapshot('100').pending!.assignmentId;
    for (const interrupt of names) {
      await op.confirm();
      const fail = (name: string) => { if (name === interrupt) throw new Error('interrupted'); };
      const w = t.mock.method(BotRegistry.prototype, 'write', function (this: BotRegistry, name: string, value: object, replace?: boolean) {
        write.call(this, name, value, replace);
        fail(name);
      });
      const d = t.mock.method(BotRegistry.prototype, 'delete', function (this: BotRegistry, name: string) {
        remove.call(this, name);
        fail(name);
      });
      await assert.rejects(op.finish(), /interrupted/);
      w.mock.restore();
      d.mock.restore();
      await op.close();
      assert.throws(() => other.bindingSnapshot('100'));
      assert.throws(() => other.topics.snapshot('100'));
      const partial = other.modeSnapshot('100');
      assert.equal(partial.pending?.committing, true);
      assert.equal(partial.pending?.assignmentId, id);
      const path = join(root, 'config-100');
      const config = readFileSync(path, 'utf8');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(config), revision: randomUUID() }));
      assert.throws(() => other.modeSnapshot('100'), /storage/);
      writeFileSync(path, config);
      op = await other.beginMode(partial, options);
      await assert.rejects(op.finish());
    }
    await op.confirm();
    await op.finish();
    await op.close();
    const result = accounts.modeSnapshot('100');
    assert.equal(result.pending, undefined);
    assert.equal(result.reservation?.assignmentId ?? result.topics?.links[0].assignment?.assignmentId, id);
  }
});

test('conversion retains inactive dedicated policy but never restores groups, peer, typing or upload authority', async t => {
  const { dir, root, accounts, other } = await fixture(t);
  const options = { ...saved(dir), paused: false };
  await accounts.importToken('101:agent');
  const owner = { ...options.session, assignmentId: randomUUID() };
  accounts.reserve('101', owner);
  const initial = accounts.modeSnapshot('101');
  assert.equal((await accounts.inspectMode(initial)).botId, '101');
  const pairing = await accounts.openModePairing(initial);
  await assert.rejects(other.beginMode(initial, options), /holds/);
  await pairing.close();
  const lock = await accounts.lockBinding('101', owner);
  const at = new Date().toISOString();
  const policy = { botId: '101', writesEnabled: false, activityChatId: '20', operatorId: '20',
    chats: { '20': at, '-50': at }, senders: { '20': at, '30': at }, peerReception: { since: at },
    uploadGrant: { scope: 'profile' as const } };
  await accounts.withAuthority(lock, authority => authority.save(authority.read().revision, policy));
  await lock.close();
  const expected = accounts.modeSnapshot('101');
  await assert.rejects(accounts.openModePairing(expected), /paired/);
  await assert.rejects(accounts.beginMode(expected, { ...options, operatorId: '30' }), /conflicts/);
  const enable = await accounts.beginMode(expected, options);
  const raw = JSON.parse(readFileSync(join(root, 'account-101'), 'utf8'));
  assert.ok(!raw.token && !raw.sharedToken && !JSON.stringify(raw.transition).includes('101:agent'));
  await enable.confirm();
  await enable.prepare('Project', provision(22));
  await enable.finish();
  await enable.close();
  const shared = accounts.modeSnapshot('101');
  assert.equal(JSON.parse(readFileSync(join(root, 'account-101'), 'utf8')).avatarSetupPending, undefined);
  assert.deepEqual(shared.configuration?.policy, policy);
  assert.equal(shared.topics!.links[0].assignment!.writesEnabled, false);
  assert.equal(shared.topics!.links[0].assignment!.uploadsEnabled, false);
  const disable = await accounts.beginMode(shared, options);
  await disable.confirm();
  await disable.finish();
  await disable.close();
  const dedicated = accounts.bindingSnapshot('101');
  assert.equal(JSON.parse(readFileSync(join(root, 'account-101'), 'utf8')).avatarSetupPending, undefined);
  const since = dedicated.modeActivation!.since;
  assert.deepEqual(dedicated.configuration.policy, { botId: '101', writesEnabled: false, operatorId: '20',
    assignmentFenced: true, chats: { '20': since }, senders: { '20': since } });
  const path = join(root, 'topics-101');
  const dormant = JSON.parse(readFileSync(path, 'utf8'));
  dormant.links[0].title = 'Not the saved title';
  writeFileSync(path, JSON.stringify(dormant));
  assert.throws(() => accounts.bindingSnapshot('101'), /storage/);
});
