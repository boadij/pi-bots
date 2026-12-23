import assert from 'node:assert/strict';
import { chmodSync, statSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConfigError } from '../extensions/core/model.ts';
import { BotRegistry } from '../extensions/core/bot-ownership.ts';
import { isSlackAccountKey } from '../extensions/slack/model.ts';
import { SlackAccounts } from '../extensions/slack/accounts.ts';
import { SlackProvision, slackManagerManifest, slackManifest } from '../extensions/slack/provision.ts';
import { SlackClient, SlackError } from '../extensions/slack/slack.ts';

const token = 'xoxp-fixture';
const manager = { teamId: 'T1', userId: 'U2' };
const approve = async () => true;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-slack-provision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accounts = new SlackAccounts(dir);
  const restart = () => new SlackProvision(dir, accounts);
  const provision = restart();
  const calls: string[] = [];
  const failures = new Map<string, SlackError>();
  const native = { team: 'T1', manifest: undefined as unknown, user: 'U2', scopes: slackManagerManifest.oauth_config.scopes.user, name: 'Orbit', appId: 'A1', icon: false };
  t.mock.method(SlackClient.prototype, 'request', (async (method, options) => {
    options.fence();
    calls.push(method);
    const failure = failures.get(method);
    if (failure) throw failure;
    switch (method) {
      case 'auth.test':
        if (!options.onScopes) return { team_id: 'T1', bot_id: 'B1', user_id: 'U1' };
        options.onScopes(native.scopes);
        return { team_id: native.team, user_id: native.user, team: 'Orbit HQ', url: 'https://orbit.example/' };
      case 'apps.manifest.create':
        assert.equal(restart().status().pending?.phase, 'creating');
        assert.equal(options.body?.manifest, JSON.stringify(slackManifest('Orbit')));
        return { app_id: 'A1' };
      case 'apps.manifest.export':
        assert.equal(options.body?.app_id, 'A1');
        return { manifest: native.manifest ?? slackManifest(native.name) };
      case 'apps.managedInstall':
        assert.deepEqual(options.body, { app_id: 'A1', team_id: 'T1' });
        assert.equal(restart().status().pending?.appId, 'A1');
        assert.equal(restart().status().pending?.phase, 'install');
        return { api_access_tokens: { bot_access_token: 'xoxb-fixture', app_level_token: 'xapp-fixture' } };
      case 'bots.info': return { bot: { id: 'B1', app_id: native.appId, user_id: 'U1', deleted: false, name: 'Orbit' } };
      case 'apps.icon.set':
        native.icon = !!options.prepared?.bytes.includes('image/jpeg') && !!options.prepared.bytes.includes('A1');
        return {};
      case 'apps.manifest.delete':
        assert.equal(restart().status().pending?.phase, 'deleting');
        assert.ok(accounts.bindingSnapshot('T1-A1').lock);
        return {};
      default: throw new Error('Unexpected request');
    }
  }) satisfies SlackClient['request']);
  t.mock.method(SlackClient.prototype, 'socket', (async options => {
    options.fence();
    assert.equal(options.appId, 'A1');
    return { async stop() {} };
  }) satisfies SlackClient['socket']);
  const registry = new BotRegistry(dir, 'slack', isSlackAccountKey);
  return { provision, accounts, restart, native, calls, failures, registry, saved: () => registry.read('manager')?.token, root: join(dir, 'pi-bots', 'slack') };
}

test('initial verification holds the lock and saves only after workspace confirmation', async t => {
  const { provision, restart, saved, calls } = fixture(t);
  const review = async (workspace: unknown) => {
    assert.deepEqual(workspace, { ...manager, name: 'Orbit HQ', url: 'https://orbit.example/' });
    assert.equal(restart().status().manager, undefined);
    assert.equal(saved(), undefined);
    await assert.rejects(restart().configure(undefined, token, approve), /already claimed/);
    return false;
  };
  assert.equal(await provision.configure(undefined, token, review), undefined);
  assert.equal(saved(), undefined);
  assert.equal(provision.status().manager, undefined);
  assert.deepEqual(await provision.configure(undefined, token, approve), manager);
  assert.deepEqual(restart().status().manager, manager);
  assert.equal(saved(), token);
  await assert.rejects(restart().configure(undefined, 'xoxp-other', approve), /manager changed/);
  assert.deepEqual(calls, ['auth.test', 'auth.test']);
  assert.equal(saved(), token);
});

test('manager requires matching user, workspace and user scopes; manager token stays in the protected manager record', async t => {
  const { provision, native, root, restart } = fixture(t);
  await assert.rejects(provision.configure(undefined, 'xoxb-fixture', approve));
  native.team = 'bad';
  await assert.rejects(provision.configure(undefined, token, approve), /mismatch/);
  native.team = 'T1';
  native.scopes = ['app_configurations:write'];
  await assert.rejects(provision.configure(undefined, token, approve), /Scopes/);
  assert.equal(provision.status().manager, undefined);
  native.scopes = slackManagerManifest.oauth_config.scopes.user;
  assert.deepEqual(await provision.configure(undefined, token, approve), manager);
  native.user = 'U3';
  await assert.rejects(restart().create('Orbit'), /mismatch/);
  native.user = 'U2';
  const { account, icon } = await restart().create('Orbit');
  assert.equal(account.appId, 'A1');
  assert.ok(icon && native.icon);
  assert.deepEqual(restart().status().managed, ['A1']);
  for (const file of readdirSync(root)) {
    const bytes = readFileSync(join(root, file), 'utf8');
    assert.equal(bytes.includes(token), file === 'manager');
    if (!file.startsWith('account-')) assert.doesNotMatch(bytes, /xoxb-|xapp-/);
  }
  const { features } = slackManifest('Orbit');
  assert.ok(features.agent_view.agent_description);
  assert.deepEqual(features.app_home, { messages_tab_enabled: true, messages_tab_read_only_enabled: false, agent_tasks_enabled: false });
});

test('replacement verifies the original manager and scopes; each action reloads and authenticates', async t => {
  const { provision, restart, native, saved, calls, failures } = fixture(t);
  const replacement = 'xoxp-replacement';
  await provision.configure(undefined, token, approve);
  native.user = 'U3';
  await assert.rejects(restart().configure(manager, replacement, approve), /mismatch/);
  native.user = 'U2';
  native.team = 'T2';
  await assert.rejects(restart().configure(manager, replacement, approve), /mismatch/);
  native.team = 'T1';
  native.scopes = [];
  await assert.rejects(provision.configure(manager, replacement, approve), /Scopes/);
  assert.equal(saved(), token);
  native.scopes = slackManagerManifest.oauth_config.scopes.user;
  await restart().configure(manager, replacement, async () => false);
  assert.equal(saved(), token);
  await restart().configure(manager, replacement, approve);
  assert.equal(saved(), replacement);
  failures.set('auth.test', new SlackError(false, 'token_revoked'));
  await assert.rejects(provision.create('Orbit'), error => error instanceof ConfigError && /authentication failed/.test(error.message));
  assert.ok(!calls.includes('apps.manifest.create'));
  assert.equal(provision.status().pending, undefined);
});

test('legacy metadata needs explicit replacement; malformed credentials fail closed', async t => {
  const { provision, restart, registry, calls, root, saved } = fixture(t);
  registry.ensure();
  registry.write('manager', { manager, managed: [] });
  await assert.rejects(provision.create('Orbit'), /Replace manager token/);
  assert.deepEqual(calls, []);
  await restart().configure(manager, token, approve);
  assert.ok(!JSON.stringify(provision.status()).includes(token));
  const path = join(root, 'manager');
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    chmodSync(path, 0o644);
    assert.deepEqual(restart().status().manager, manager);
    assert.equal(saved(), token);
    assert.ok(!JSON.stringify(restart().status()).includes(token));
    chmodSync(path, 0o600);
  }
  registry.write('manager', { manager, managed: [], token: token + '!' }, true);
  await assert.rejects(provision.create('Orbit'), error => error instanceof Error &&
    /storage is invalid/.test(error.message) && !error.message.includes(token));
  assert.deepEqual(calls, ['auth.test']);
});

test('forget preserves child accounts and pending operations without fallback', async t => {
  const { provision, restart, accounts, calls, failures, saved } = fixture(t);
  await provision.configure(undefined, token, approve);
  await provision.create('Orbit');
  failures.set('apps.manifest.create', new SlackError(true));
  await assert.rejects(provision.create('Orbit'), /unknown/);
  const state = provision.status();
  await restart().forget();
  assert.equal(saved(), undefined);
  assert.deepEqual(restart().status(), state);
  assert.equal(accounts.list().length, 1);
  const before = calls.length;
  await assert.rejects(provision.recover(state.pending!, undefined, 'A2'),
    error => error instanceof ConfigError && /No Slack manager credential/.test(error.message));
  assert.equal(calls.length, before);
  assert.deepEqual(provision.status(), state);
});

test('definitive app configuration rejections offer conditional name guidance without exposing details or replaying', async t => {
  const { provision, calls, failures, restart } = fixture(t);
  await provision.configure(undefined, token, approve);
  for (const code of ['invalid_manifest', 'invalid_app']) {
    const rejection = new SlackError(false, code);
    rejection.message = token;
    failures.set('apps.manifest.create', rejection);
    calls.length = 0;
    await assert.rejects(provision.create('Orbit'), error => error instanceof ConfigError &&
      /Slack rejected the app configuration\. If your custom name contains symbols, .*letters and spaces/.test(error.message) && !error.message.includes(token));
    assert.equal(restart().status().pending, undefined);
    assert.deepEqual(calls, ['auth.test', 'apps.manifest.create']);
  }
});

test('uncertain create blocks replay; recovery requires exact manager-scoped export and verified bot', async t => {
  const { provision, native, calls, failures, restart, accounts } = fixture(t);
  await provision.configure(undefined, token, approve);
  const rejection = new SlackError(false, 'invalid_manager_app');
  rejection.message = token;
  failures.set('apps.manifest.create', rejection);
  await assert.rejects(provision.create('Orbit'), error => error instanceof ConfigError &&
    /invalid_manager_app.*enrollment.*home workspace/.test(error.message) && !error.message.includes(token));
  assert.equal(restart().status().pending, undefined);
  assert.deepEqual(calls, ['auth.test', 'auth.test', 'apps.manifest.create']);
  failures.set('apps.manifest.create', new SlackError(true));
  await assert.rejects(provision.create('Orbit'), /unknown/);
  await assert.rejects(restart().create('Orbit'), /pending/);
  const intent = provision.status().pending!;
  native.name = 'Other';
  await assert.rejects(restart().recover(intent, undefined, 'A1'), /mismatch/);
  native.name = 'Orbit';
  native.appId = 'A2';
  await assert.rejects(provision.recover(intent, undefined, 'A1'), /matching/);
  assert.deepEqual(accounts.list(), []);
  const registration = restart().status().pending!;
  assert.equal(registration.phase, 'register');
  await assert.rejects(provision.resolve(intent), /changed/);
  native.appId = 'A1';
  assert.equal((await restart().recover(registration)).account.appId, 'A1');
  assert.equal(calls.filter(method => method === 'apps.managedInstall').length, 1);
  assert.equal(calls.filter(method => method === 'apps.manifest.create').length, 2);
  assert.ok(!calls.includes('apps.manifest.delete'));
});

test('uncertain installation and missing staged credentials require exact import, never another install', async t => {
  const { provision, restart, accounts, failures, calls } = fixture(t);
  await provision.configure(undefined, token, approve);
  failures.set('apps.managedInstall', new SlackError(true));
  await assert.rejects(provision.create('Orbit'), /unknown/);
  const intent = restart().status().pending!;
  assert.equal(intent.phase, 'install');
  failures.clear();
  await assert.rejects(restart().recover(intent), /Import.*A1/);
  await accounts.importTokens('xoxb-fixture', 'xapp-fixture');
  assert.equal((await restart().recover(intent)).account.appId, 'A1');
  assert.equal(calls.filter(method => method === 'apps.managedInstall').length, 1);
});

test('credentials survive failed verification in isolated staging and disappear after registration', async t => {
  const { provision, restart, accounts, failures, calls, registry, root } = fixture(t);
  await provision.configure(undefined, token, approve);
  failures.set('bots.info', new SlackError(false, 'ratelimited'));
  await assert.rejects(provision.create('Orbit'), /ratelimited/);
  const intent = restart().status().pending!;
  const stage = 'staged-' + intent.id;
  assert.deepEqual(registry.read(stage), { botToken: 'xoxb-fixture', appToken: 'xapp-fixture' });
  assert.doesNotMatch(readFileSync(join(root, 'manager'), 'utf8'), /xoxb-|xapp-/);
  assert.deepEqual(accounts.list(), []);
  failures.clear();
  await restart().recover(intent);
  assert.equal(registry.read(stage), undefined);
  assert.equal(calls.filter(method => method === 'apps.managedInstall').length, 1);
});

test('recovery checks the complete managed manifest before any installation', async t => {
  const { provision, native, calls, failures, restart } = fixture(t);
  await provision.configure(undefined, token, approve);
  failures.set('apps.manifest.create', new SlackError(true));
  await assert.rejects(provision.create('Orbit'), /unknown/);
  const pending = restart().status().pending!;
  const manifest = slackManifest('Orbit');
  const { features, settings, oauth_config } = manifest;
  for (const change of [
    { features: { ...features, app_home: { ...features.app_home, agent_tasks_enabled: true } } },
    { features: { ...features, app_home: { ...features.app_home, agent_tasks_enabled: undefined } } },
    { features: { ...features, app_home: { ...features.app_home, messages_tab_read_only_enabled: true } } },
    { features: { ...features, agent_view: undefined } },
    { settings: { ...settings, interactivity: { is_enabled: false } } },
    { settings: { ...settings, socket_mode_enabled: false } },
    { settings: { ...settings, event_subscriptions: { bot_events: ['message.im'] } } },
    { oauth_config: { scopes: { ...oauth_config.scopes, user: ['chat:write'] } } },
    { oauth_config: { scopes: { bot: [...oauth_config.scopes.bot, 'channels:join'] } } },
    { oauth_config: { scopes: { bot: oauth_config.scopes.bot.filter(scope => scope !== 'channels:join') } } },
  ]) {
    native.manifest = { ...manifest, ...change };
    await assert.rejects(restart().recover(pending, undefined, 'A1'), /mismatch/);
  }
  assert.ok(!calls.includes('apps.managedInstall'));
  assert.ok(settings.event_subscriptions.bot_events.includes('member_joined_channel'));
  assert.ok(oauth_config.scopes.bot.includes('channels:join'));
  native.manifest = manifest;
  assert.equal((await provision.recover(pending, undefined, 'A1')).account.appId, 'A1');
});

for (const selector of [true, false]) test('recover exact ' + (selector ? 'selector' : 'pre-selector') + ' manifest', async t => {
  const { provision, native, failures } = fixture(t);
  await provision.configure(undefined, token, approve);
  failures.set('apps.manifest.create', new SlackError(true));
  await assert.rejects(provision.create('Orbit'), /unknown/);
  const pending = provision.status().pending!;
  const manifest = slackManifest('Orbit');
  const { event_subscriptions } = manifest.settings;
  event_subscriptions.bot_events = event_subscriptions.bot_events.filter(e => e !== 'member_joined_channel').reverse();
  const { scopes } = manifest.oauth_config;
  if (!selector) scopes.bot = scopes.bot.filter(scope => scope !== 'channels:join').reverse();
  native.manifest = manifest;
  assert.equal((await provision.recover(pending, undefined, 'A1')).account.appId, 'A1');
});

test('approval and cosmetic failure preserve the original app; uncertain delete preserves registration', async t => {
  const { provision, failures, restart, accounts, registry, calls } = fixture(t);
  await provision.configure(undefined, token, approve);
  failures.set('apps.managedInstall', new SlackError(false, 'app_approval_request_pending'));
  await assert.rejects(provision.create('Orbit'), /admin approval.*apps\/A1\/oauth.*resume recovery/);
  const pending = restart().status().pending!;
  assert.equal(pending.phase, 'approval');
  failures.clear();
  failures.set('apps.icon.set', new SlackError(true));
  assert.equal((await restart().recover(pending)).icon, false);
  await assert.rejects(provision.delete('A2'), /Not a managed/);
  const lock = registry.operationLock('runtime-T1-A1');
  await assert.rejects(provision.delete('A1'), /claimed/);
  assert.ok(!calls.includes('apps.manifest.delete'));
  await lock.close();
  failures.set('apps.manifest.delete', new SlackError(true));
  await assert.rejects(provision.delete('A1'), /unknown/);
  assert.equal(accounts.list().length, 1);
  const deletion = restart().status().pending!;
  assert.equal(deletion.phase, 'deleting');
  failures.clear();
  await assert.rejects(provision.delete('A1'), /pending/);
  await provision.resolve(deletion, undefined, true);
  await provision.delete('A1');
  assert.deepEqual(accounts.list(), []);
  assert.deepEqual(restart().status().managed, []);
});
