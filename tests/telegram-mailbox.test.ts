import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotRegistry } from '../extensions/core/bot-ownership.ts';
import { TelegramMailbox, type TelegramMailboxScope } from '../extensions/telegram/mailbox.ts';

const yes = () => true;
const at = '2026-12-01T00:00:00.000Z';
const from = { id: 710, is_bot: false, first_name: 'Test' };
function update(messageId: number, updateId = 100, topicId = 42) {
  return { update_id: updateId, message: { message_id: messageId, message_thread_id: topicId, is_topic_message: true,
    from, chat: { id: from.id, type: 'private' }, text: 'Original' } };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-mailbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = new TelegramMailbox(dir);
  const scope: TelegramMailboxScope = { botId: '100', generation: randomUUID(), assignmentId: randomUUID(),
    sessionId: 'a', sessionFile: join(dir, 'a.jsonl'), topicId: 42, chatId: '710', operatorId: '710',
    operatorSince: at, assignedAt: at, revision: randomUUID() };
  box.initialize(scope, yes);
  return { dir, box, scope };
}

test('mailbox preserves per-assignment observation order across offset resets and exact retirement', t => {
  const { dir, scope, box } = fixture(t);
  const other = { ...scope, assignmentId: randomUUID(), sessionId: 'b', sessionFile: join(dir, 'b.jsonl'), topicId: 43 };
  box.initialize(other, yes);
  box.stage(scope, update(60, 900), yes, at);
  box.stage(other, update(61, 901, 43), yes);
  box.stage(scope, update(62, 1), yes);
  box.stage(scope, update(63, 900), yes);
  const reopened = new TelegramMailbox(dir);
  const revised = { ...scope, revision: randomUUID() };
  const batch = reopened.pending(revised, 2);
  assert.deepEqual(batch.map(item => item.update), [update(60, 900), update(62, 1)]);
  assert.deepEqual(batch[0].scope, scope);
  assert.equal(batch[0].observedAt, at);
  assert.throws(() => reopened.retire(batch[1], yes));
  assert.throws(() => reopened.retire({ ...batch[0], update: update(77) }, yes));
  assert.throws(() => reopened.retire(batch[0], () => false));
  assert.equal(box.count(scope), 3);
  reopened.retire(batch[0], yes);
  assert.deepEqual(box.pending(scope).map(item => item.update), [update(62, 1), update(63, 900)]);
  assert.equal(box.count(other), 1);
  assert.throws(() => box.pending({ ...scope, sessionFile: other.sessionFile }));
  assert.throws(() => box.pending({ ...scope, assignmentId: randomUUID() }));
  assert.throws(() => box.pending(scope, 101));
});

test('native bot-wide identities survive new assignments, credential changes and retirement', t => {
  const { box, scope } = fixture(t);
  const replacement = { ...scope, assignmentId: randomUUID(), generation: randomUUID() };
  box.initialize(replacement, yes);
  const original = update(50);
  const replay = { update_id: 2, message: { text: 'Original', ...Object.fromEntries(Object.entries(original.message).reverse()) } };
  const conflict = { ...original, message: { ...original.message, text: 'Changed' } };
  assert.equal(box.stage(scope, original, yes), 'staged');
  assert.equal(box.stage(replacement, replay, yes), 'duplicate');
  assert.throws(() => box.stage(scope, conflict, yes), /Conflicting/);
  box.retire(box.pending(scope)[0], yes);
  assert.equal(box.stage(replacement, replay, yes), 'duplicate');
  assert.throws(() => box.stage(replacement, conflict, yes), /Conflicting/);
  assert.equal(box.count(replacement), 0);
  const callback = { id: 'opaque', from, message: original.message, data: 'one' };
  const press = { update_id: 100, callback_query: callback };
  assert.equal(box.stage(scope, press, yes), 'staged');
  box.retire(box.pending(scope)[0], yes);
  assert.equal(box.stage(replacement, press, yes), 'duplicate');
  assert.throws(() => box.stage(replacement, { ...press, callback_query: { ...callback, data: 'two' } }, yes), /Conflicting/);
  assert.equal(box.stage(replacement, { ...press, callback_query: { ...callback, id: 'another' } }, yes), 'staged');
});

test('stale fences, mismatched routing and damaged pending evidence fail closed', t => {
  const { box, scope } = fixture(t);
  assert.throws(() => box.stage(scope, update(60), () => false));
  assert.throws(() => box.stage(scope, update(60, 1, 43), yes));
  assert.equal(box.count(scope), 0);
  box.stage(scope, update(60), yes);
  const path = join(box.root, readdirSync(box.root).find(name => name.endsWith(scope.assignmentId + '-1'))!);
  writeFileSync(path, readFileSync(path, 'utf8').replace('Original', 'Tampered'));
  assert.throws(() => box.pending(scope));
  assert.throws(() => box.stage(scope, update(60), yes));
});

test('a cold caller finishes interrupted stage and retirement without rerouting or replay', t => {
  const { dir, scope, box } = fixture(t);
  const replacement = { ...scope, assignmentId: randomUUID(), generation: randomUUID() };
  box.initialize(replacement, yes);
  const write = BotRegistry.prototype.write;
  const fail = t.mock.method(BotRegistry.prototype, 'write', function (this: BotRegistry, name: string, value: object, replace?: boolean) {
    if (name.startsWith('mailbox-event-')) throw new Error('Storage full');
    write.call(this, name, value, replace);
  });
  assert.throws(() => box.stage(scope, update(55), yes), /Storage full/);
  fail.mock.restore();
  const next = new TelegramMailbox(dir);
  assert.equal(next.stage(replacement, update(55), yes), 'duplicate');
  assert.equal(next.count(replacement), 0);
  const [held] = next.pending(scope);
  assert.deepEqual(held.update, update(55));
  const stop = t.mock.method(BotRegistry.prototype, 'delete', () => { throw new Error('Interrupted cleanup'); });
  assert.throws(() => next.retire(held, yes), /Interrupted cleanup/);
  stop.mock.restore();
  assert.equal(box.count(scope), 0);
  assert.equal(box.stage(scope, update(55), yes), 'duplicate');
  assert.equal(box.count(scope), 0);
});
