import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRegistry } from '../extensions/core/bot-ownership.ts';

const slackKey = (id: unknown) => typeof id === 'string' && /^T[A-Za-z0-9]+-A[A-Za-z0-9]+$/.test(id);

test('Slack assignments and runtime recovery use the exact workspace-app key', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new BotRegistry(dir, 'slack', slackKey);
  const id = 'T12AB-A34CD';
  const owner = { sessionId: 'session', assignmentId: randomUUID() };
  store.mutate(() => {
    store.write('account-' + id, { botId: id });
    store.prepareClaim(id, owner, {})();
  });
  assert.deepEqual(store.read('account-' + id), { botId: id });
  store.mutate(() => store.delete('account-' + id));
  assert.deepEqual(store.reservations(), [{ botId: id, reservation: owner }]);
  assert.throws(() => store.mutate(() => store.prepareClaim('T99-A34CD', owner, {})), /another bot assignment/);

  const name = 'runtime-' + id;
  const first = store.mutate(() => store.operationLock(name));
  const [observed] = store.staleLocks();
  assert.equal(observed!.name, name);
  assert.throws(() => store.recoverLock(observed!, { ...owner, assignmentId: randomUUID() }), /assignment changed/);
  assert.ok(first.fence());
  store.recoverLock(observed!, owner);
  assert.equal(first.fence(), false);
  const second = store.mutate(() => store.operationLock(name));
  await first.close();
  assert.throws(() => store.recoverLock(observed!, owner), /lock changed/);
  assert.ok(second.fence());
  await second.close();
  assert.deepEqual(store.staleLocks(), []);
});

test('registry discovery and recovery reject keys outside the provider namespace', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const provider of ['slack', 'telegram', 'discord'] as const) {
    const store = new BotRegistry(dir, provider, provider === 'slack' ? slackKey : id => id === '123');
    store.ensure();
    for (const id of provider === 'slack' ? ['123', 'T1', 'T1-A2-extra', 't1-A2'] : ['T1-A2', '0123']) {
      const name = 'runtime-' + id;
      const lock = { name, nonce: randomUUID(), pid: process.pid };
      store.write(name, lock);
      store.write('owner-' + id, {});
      assert.throws(() => store.operationLock(name), /Invalid bot lock name/);
      assert.throws(() => store.recoverLock(lock), /Invalid bot lock name/);
      assert.deepEqual(store.lockInfo(name), lock);
    }
    assert.deepEqual(store.staleLocks(), []);
    assert.deepEqual(store.reservations(), []);
  }
});

test('broad agent, base, provider and file modes reopen a synthetic account', { skip: process.platform === 'win32' ? 'Unix modes' : false }, t => {
  const outer = mkdtempSync(join(tmpdir(), 'pi-bots-registry-outer-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  chmodSync(outer, 0o700);
  const agent = join(outer, 'agent');
  mkdirSync(agent);
  const store = new BotRegistry(agent, 'telegram', id => id === '123');
  store.ensure();
  store.write('account-123', { botId: '123', token: 'synthetic' });
  chmodSync(agent, 0o777);
  chmodSync(join(agent, 'pi-bots'), 0o777);
  chmodSync(store.root, 0o777);
  chmodSync(join(store.root, 'account-123'), 0o666);
  const fresh = new BotRegistry(agent, 'telegram', id => id === '123');
  fresh.ensure();
  assert.deepEqual(fresh.read('account-123'), { botId: '123', token: 'synthetic' });
});
