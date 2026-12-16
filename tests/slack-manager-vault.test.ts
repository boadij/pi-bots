import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const credentials = new Map<string, string>();
let locked = false;
const calls: string[] = [];

// Stand in for the whole native module, including construction (which can contact D-Bus).
export class AsyncEntry {
  account: string;
  constructor(service: string, account: string, options: unknown) {
    calls.push(account);
    assert.equal(service, 'pi-bots.slack.manager');
    assert.match(account, /^[a-f0-9]{64}-T[12]$/);
    assert.deepEqual(options, { linux: { store: 'secret-service' } });
    this.account = account;
  }
  async getPassword() {
    if (locked) throw new Error('xoxp-private');
    return credentials.get(this.account) ?? null;
  }
  async setPassword(token: string) {
    if (locked) throw new Error(token);
    credentials.set(this.account, token);
  }
  async deleteCredential() {
    if (locked) throw new Error('xoxp-private');
    return credentials.delete(this.account);
  }
}

test('Slack manager vault pins persistent storage and isolates canonical profiles and workspaces', async t => {
  let imports = 0;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier !== '@napi-rs/keyring') return next(specifier, context);
    imports++;
    return { shortCircuit: true, url: import.meta.url };
  } });
  t.after(() => hooks.deregister());
  const { managerVault: vault } = await import('../extensions/slack/manager-vault.ts');
  assert.equal(imports, 0);
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    await assert.rejects(vault.load('.', 'T1'), /credential store unavailable/);
    assert.equal(imports, 0);
    return;
  }
  await vault.save('.', 'T1', 'xoxp-first');
  assert.equal(await vault.load('tests/..', 'T1'), 'xoxp-first');
  assert.equal(await vault.load('tests', 'T1'), undefined);
  assert.equal(await vault.load('.', 'T2'), undefined);
  await vault.save('.', 'T1', 'xoxp-private');
  assert.equal(await vault.load('.', 'T1'), 'xoxp-private');

  locked = true;
  const before = calls.length;
  for (const operation of [() => vault.load('.', 'T1'), () => vault.save('.', 'T1', 'xoxp-private'), () => vault.forget('.', 'T1')]) {
    await assert.rejects(operation, (error: Error) => {
      assert.match(error.message, /credential store unavailable/);
      assert.doesNotMatch(error.message, /xoxp/);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.equal(calls.length - before, 3);
  locked = false;
  await vault.forget('.', 'T1');
  await vault.forget('.', 'T1');
  assert.equal(await vault.load('.', 'T1'), undefined);
});
