import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRegistry, BotStorageError, isBotStorageDirectoryError, storageError } from '../extensions/core/bot-ownership.ts';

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

const unixOnly = process.platform === 'win32' ? { skip: 'Unix modes' } : {};
function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const valid = (id: unknown) => id === '123';

test('private agent accepts owned broad base; exposed pair rejected before provider creation', unixOnly, t => {
  const dir = fixture(t);
  chmodSync(dir, 0o700);
  const base = join(dir, 'pi-bots');
  const store = new BotRegistry(dir, 'telegram', valid);
  mkdirSync(base); chmodSync(base, 0o777);
  store.ensure();
  assert.equal(lstatSync(store.root).mode & 0o777, 0o700);

  const exposed = mkdtempSync(join(tmpdir(), 'pi-bots-registry-exposed-'));
  t.after(() => rmSync(exposed, { recursive: true, force: true }));
  chmodSync(exposed, 0o755);
  mkdirSync(join(exposed, 'pi-bots')); chmodSync(join(exposed, 'pi-bots'), 0o777);
  const bad = new BotRegistry(exposed, 'telegram', valid);
  assert.throws(() => bad.ensure(), (e: unknown) => e instanceof BotStorageError && e.reason === 'exposed-base' && !e.message.includes(exposed));
  assert.equal(existsSync(bad.root), false);
});

test('provider 0755 and managed symlinks rejected; read-only creates nothing', unixOnly, t => {
  const dir = fixture(t);
  const store = new BotRegistry(dir, 'telegram', valid);
  assert.deepEqual(store.entries(true), []);
  assert.equal(existsSync(join(dir, 'pi-bots')), false);
  store.ensure(); chmodSync(store.root, 0o755);
  assert.throws(() => store.ensure(), (e: unknown) => e instanceof BotStorageError && e.reason === 'exposed-provider');

  const dir2 = fixture(t);
  const target = join(dir2, 'real'); mkdirSync(target);
  symlinkSync(target, join(dir2, 'pi-bots'));
  const linked = new BotRegistry(dir2, 'telegram', valid);
  assert.throws(() => linked.ensure(), (e: unknown) => isBotStorageDirectoryError(e) && e.reason === 'wrong-type');
});

test('trusted agent alias succeeds on first attempt; accountIds centralised', unixOnly, t => {
  const real = fixture(t); chmodSync(real, 0o700);
  const linkParent = fixture(t);
  const alias = join(linkParent, 'agent');
  symlinkSync(real, alias);
  const store = new BotRegistry(alias, 'telegram', valid);
  store.ensure(); // first attempt through the alias
  store.write('account-123', { v: 1 }); store.write('account-456', { v: 2 }); store.write('owner-123', {});
  assert.deepEqual(store.accountIds(), ['123', '456']);
  assert.deepEqual(store.entries().sort(), ['account-123', 'account-456', 'owner-123']);
  assert.ok(storageError() instanceof BotStorageError);
  assert.equal(storageError().message, 'Bot account storage is invalid, unsafe or unavailable.');
});

const coded = (code: string) => Object.assign(new Error('synthetic ' + code), { code });

test('post-link staging unlink failure reports may-changed and target stays published', unixOnly, async t => {
  const dir = fixture(t);
  const store = new BotRegistry(dir, 'telegram', valid);
  store.ensure();
  const realUnlink = fs.unlinkSync;
  let failed = false;
  const mock = t.mock.method(fs, 'unlinkSync', (...args: Parameters<typeof realUnlink>) => {
    if (!failed && String(args[0]).includes('.tmp-')) { failed = true; throw coded('EACCES'); }
    return realUnlink(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.write('account-123', { v: 1 }),
      (e: unknown) => e instanceof BotStorageError && e.reason === 'may-changed' && !e.message.includes('synthetic'));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(store.read('account-123'), { v: 1 });
});

test('failed creation flush stays a flush failure after the directory exists', unixOnly, async t => {
  const dir = fixture(t);
  const store = new BotRegistry(dir, 'telegram', valid);
  const realFsync = fs.fsyncSync;
  let failed = false;
  const mock = t.mock.method(fs, 'fsyncSync', (...args: Parameters<typeof realFsync>) => {
    if (!failed) { failed = true; throw coded('EACCES'); }
    return realFsync(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.ensure(), (e: unknown) => e instanceof BotStorageError && e.reason === 'flush');
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(existsSync(join(dir, 'pi-bots')), true);
});

test('delete maps pre-unlink errno and reports may-changed after unlink', unixOnly, async t => {
  const dir = fixture(t);
  const store = new BotRegistry(dir, 'telegram', valid);
  store.ensure(); store.write('account-123', { v: 1 });
  chmodSync(store.root, 0o500);
  try {
    assert.throws(() => store.delete('account-123'), (e: unknown) => e instanceof BotStorageError && e.reason === 'access');
  } finally { chmodSync(store.root, 0o700); }
  const mock = t.mock.method(fs, 'fsyncSync', () => { throw coded('EIO'); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.delete('account-123'), (e: unknown) => e instanceof BotStorageError && e.reason === 'may-changed');
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(store.read('account-123'), undefined);
});

test('unsupported hard link is diagnosed without publishing the target', unixOnly, async t => {
  const dir = fixture(t);
  const store = new BotRegistry(dir, 'telegram', valid);
  store.ensure();
  const mock = t.mock.method(fs, 'linkSync', () => { throw coded('EXDEV'); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.write('account-123', { v: 1 }),
      (e: unknown) => e instanceof BotStorageError && e.reason === 'unsupported-link' && !e.message.includes('synthetic'));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(store.read('account-123'), undefined);
});

test('noncanonical agent path checks the actual containing directory of the base', unixOnly, t => {
  // agentDir spelling: <root>/link/../agent where link -> <root>/exposed/sub.
  // join() collapses it to <root>/agent/pi-bots, but stat follows the link:
  // <root>/exposed/agent. The two spellings name different directories.
  const root = fixture(t);
  const exposed = join(root, 'exposed');
  mkdirSync(join(exposed, 'sub'), { recursive: true });
  mkdirSync(join(exposed, 'agent')); mkdirSync(join(root, 'agent'));
  symlinkSync(join(exposed, 'sub'), join(root, 'link'));
  const spelling = root + '/link/../agent'; // literal: join() would collapse the '..' lexically
  // Actual containing dir <root>/agent is exposed (0755); the spelled path
  // resolves to private <root>/exposed/agent. Broad base must be rejected.
  chmodSync(join(root, 'agent'), 0o755); chmodSync(join(exposed, 'agent'), 0o700);
  mkdirSync(join(root, 'agent', 'pi-bots')); chmodSync(join(root, 'agent', 'pi-bots'), 0o777);
  const bad = new BotRegistry(spelling, 'telegram', valid);
  assert.throws(() => bad.ensure(), (e: unknown) => e instanceof BotStorageError && e.reason === 'exposed-base');
  assert.equal(existsSync(bad.root), false);
  // Reverse: actual containing dir private, spelled target exposed -> accepted.
  chmodSync(join(root, 'agent'), 0o700); chmodSync(join(exposed, 'agent'), 0o755);
  const good = new BotRegistry(spelling, 'telegram', valid);
  good.ensure();
  assert.equal(lstatSync(good.root).mode & 0o777, 0o700);
});
