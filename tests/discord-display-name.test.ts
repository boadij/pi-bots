import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DiscordAccounts, discordConfig, type DiscordSnapshot, type DiscordVerify } from '../extensions/discord/accounts.ts';
import { DiscordClient, DiscordError, discordMemberNick } from '../extensions/discord/discord.ts';
import {
  commitDiscordDisplayName, discordNameDisclosures, discordNamePrefill, discordNameSnapshot,
  discordNameTargets, reconcileDiscordDisplayNames, type DiscordNickTransport,
} from '../extensions/discord/display-name.ts';
import { Inbox } from '../extensions/core/inbox.ts';
import { SessionCoordinator, type SessionRuntime } from '../extensions/core/session.ts';
import type { NamingRecord } from '../extensions/core/display-name.ts';

const botId = '18014398509481985';
const guildA = '500';
const guildB = '501';
const user = { id: botId, username: 'Orbit', bot: true };
const application = { id: '18014398509481986', bot: user, owner: { id: '123' }, flags: 1 << 19 };
const verify: DiscordVerify = async () => ({ user, application });
const channels = [
  { channelId: '600', guildId: guildA, mode: 'all' as const },
  { channelId: '601', guildId: guildA, mode: 'addressed' as const },
  { channelId: '602', guildId: guildB, mode: 'all' as const },
  { channelId: '603', mode: 'all' as const },
];

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-discord-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accounts = new DiscordAccounts(dir);
  await accounts.importToken('fixture-token', verify);
  const snapshot = await accounts.claimBinding(accounts.bindingSnapshot(botId),
    { sessionId: 's1', sessionFile: join(dir, 's1.jsonl') },
    { operatorId: '123', senderIds: [], channels, writesEnabled: true, uploadsEnabled: false, activityEnabled: false });
  const assignmentId = discordConfig(snapshot).assignmentId;
  return { dir, accounts, snapshot, assignmentId };
}

function transport(nicks: Map<string, string | null>, options: {
  failWrite?: Set<string>;
  rateLimited?: Set<string>;
  uncertain?: Set<string>;
  normalize?: Map<string, string>;
  unreadable?: Set<string>;
} = {}) {
  const reads: string[] = [];
  const writes: Array<{ guildId: string; nick: string }> = [];
  const value: DiscordNickTransport = {
    async read(guildId) {
      reads.push(guildId);
      if (options.unreadable?.has(guildId)) return undefined;
      return nicks.has(guildId) ? nicks.get(guildId)! : null;
    },
    async write(guildId, nick) {
      writes.push({ guildId, nick });
      if (options.failWrite?.has(guildId)) throw new DiscordError(false, 403);
      if (options.rateLimited?.has(guildId)) return { kind: 'rate_limited', retryAfterMs: 5000 };
      if (options.uncertain?.has(guildId)) return { kind: 'uncertain' };
      const actual = options.normalize?.get(guildId) ?? nick;
      nicks.set(guildId, actual);
      return { kind: 'confirmed', actual };
    },
  };
  return { value, reads, writes };
}

function seed(accounts: DiscordAccounts, snapshot: DiscordSnapshot, record: Partial<NamingRecord> & Pick<NamingRecord, 'targets'>) {
  return accounts.saveNameRecord(snapshot, undefined, {
    v: 1, generation: snapshot.generation, revision: 'seed-revision', ...record,
  });
}

const reconcile = (accounts: DiscordAccounts, snapshot: DiscordSnapshot, value: DiscordNickTransport,
  assignmentId: string, desired: string | undefined, extra: { now?: () => number; warn?: (m: string) => void } = {}) =>
  reconcileDiscordDisplayNames({
    accounts, snapshot, transport: value, assignmentId, desired,
    isLive: () => true, warn: extra.warn ?? (() => {}), now: extra.now,
  });

test('Discord display name targets deduplicate guilds from verified grants and never include DMs', () => {
  assert.deepEqual(discordNameTargets(channels), [guildA, guildB]);
  assert.deepEqual(discordNameTargets([{ channelId: '603', mode: 'all' }]), []);
  assert.deepEqual(discordNameTargets(undefined), []);
});

test('Discord naming record survives reads, rejects malformed state without touching credentials, and is removed with registration', async t => {
  const { dir, accounts, snapshot, assignmentId } = await fixture(t);
  assert.equal(accounts.nameRecordStatus(botId).kind, 'absent');
  const saved = await seed(accounts, snapshot, { source: '{cwd_basename}', targets: { [guildA]: { expected: null } } });
  assert.deepEqual(accounts.nameRecord(botId), saved);
  await assert.rejects(accounts.saveNameRecord(snapshot, 'stale-revision', saved), /changed/);
  const broken = join(dir, 'pi-bots', 'discord', 'name-' + botId);
  writeFileSync(broken, 'not json');
  assert.deepEqual(accounts.nameRecordStatus(botId), { kind: 'malformed' });
  assert.throws(() => accounts.nameRecord(botId), /storage|corrupt|invalid/i);
  assert.equal(accounts.bindingSnapshot(botId).botId, botId);
  await accounts.release(accounts.bindingSnapshot(botId));
  await accounts.remove(accounts.bindingSnapshot(botId));
  assert.equal(accounts.nameRecordStatus(botId).kind, 'absent');
  assert.equal(assignmentId.length > 0, true);
});

test('Discord reconcile uses null nick baseline, writes each deduped guild once and isolates a 403', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {} });
  const nicks = new Map<string, string | null>([[guildA, null], [guildB, null]]);
  const fake = transport(nicks, { failWrite: new Set([guildA]) });
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto');
  assert.equal(result.outcomes.get(guildA), 'failed');
  assert.equal(result.outcomes.get(guildB), 'saved');
  assert.deepEqual(fake.writes.map(w => w.guildId).sort(), [guildA, guildB]);
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildB].expected, 'Auto');
  assert.equal(record.targets[guildB].previous, null);
  assert.equal(record.targets[guildA].pending, undefined);
  const again = transport(nicks);
  const second = await reconcile(accounts, snapshot, again.value, assignmentId, 'Auto');
  assert.equal(second.outcomes.get(guildB), 'saved');
  assert.deepEqual(again.writes, []);
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].override, true);
});

test('Discord external nickname becomes a per-guild override and does not poison other guilds or restart', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Auto' }, [guildB]: { expected: 'Auto' },
  } });
  const nicks = new Map<string, string | null>([[guildA, 'Human'], [guildB, 'Auto']]);
  const fake = transport(nicks);
  const warnings: string[] = [];
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto', { warn: m => warnings.push(m) });
  assert.equal(result.outcomes.get(guildA), 'failed');
  assert.equal(result.outcomes.get(guildB), 'saved');
  assert.deepEqual(fake.writes, []);
  await reconcile(accounts, snapshot, transport(nicks).value, assignmentId, 'Auto');
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].override, true);
  assert.equal(record.targets[guildA].expected, 'Human');
  assert.equal(record.targets[guildB].override, undefined);
  assert.ok(warnings.some(m => m.includes('outside Pi Bots')));
});

test('Discord unexpected observed value is external even when it equals desired, and confirmed lag is ambiguous not external', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Auto', previous: 'Old' },
    [guildB]: { expected: 'Auto', previous: 'Old' },
  } });
  const nicks = new Map<string, string | null>([[guildA, 'Old'], [guildB, 'Fresh']]);
  const fake = transport(nicks);
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Fresh');
  assert.equal(result.outcomes.get(guildA), 'skipped');
  assert.equal(result.outcomes.get(guildB), 'failed');
  assert.deepEqual(fake.writes, []);
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].override, undefined);
  assert.equal(record.targets[guildB].override, true);
  assert.equal(record.targets[guildB].expected, 'Fresh');
});

test('Discord pending writes converge only on exact desired, hold before-value, and protect third values', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  const pending = (desired: string) => ({ operationId: 'op-' + desired, revision: 'seed-revision', before: 'Old', desired, assignmentId });
  await seed(accounts, snapshot, { targets: {
    [guildA]: { expected: 'Old', pending: pending('Mine') },
  } });
  let fake = transport(new Map([[guildA, 'Old'], [guildB, null]]));
  let result = await reconcile(accounts, snapshot, fake.value, assignmentId, undefined);
  assert.equal(result.outcomes.get(guildA), 'skipped');
  assert.ok(accounts.nameRecord(botId)!.targets[guildA].pending);

  fake = transport(new Map([[guildA, 'Mine'], [guildB, null]]));
  result = await reconcile(accounts, snapshot, fake.value, assignmentId, undefined);
  assert.equal(result.outcomes.get(guildA), 'saved');
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].expected, 'Mine');
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].previous, 'Old');
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].pending, undefined);
});

test('Discord pending third value is external and rate limiting clears pending with a wake-up delay', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old', pending: { operationId: 'op1', revision: 'seed-revision', before: 'Old', desired: 'Mine', assignmentId } },
    [guildB]: { expected: 'Old' },
  } });
  const nicks = new Map<string, string | null>([[guildA, 'Human'], [guildB, 'Old']]);
  const fake = transport(nicks, { rateLimited: new Set([guildB]) });
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto', { now: () => 1_000_000 });
  assert.equal(result.outcomes.get(guildA), 'failed');
  assert.equal(result.outcomes.get(guildB), 'failed');
  assert.equal(result.wakeDelayMs, 5000);
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].override, true);
  assert.equal(record.targets[guildA].pending, undefined);
  assert.equal(record.targets[guildB].pending, undefined);
  assert.equal(record.targets[guildB].cooldownUntil, 1_005_000);
  const during = transport(nicks);
  const deferred = await reconcile(accounts, snapshot, during.value, assignmentId, 'Auto', { now: () => 1_001_000 });
  assert.equal(deferred.outcomes.get(guildB), 'skipped');
  assert.equal(deferred.wakeDelayMs, 4000);
  assert.deepEqual(during.writes, []);
  const after = transport(nicks);
  await reconcile(accounts, snapshot, after.value, assignmentId, 'Auto', { now: () => 1_006_000 });
  assert.deepEqual(after.writes, [{ guildId: guildB, nick: 'Auto' }]);
});

test('Discord uncertain write retains pending and provider-normalized confirmed value is not rewritten', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {} });
  const nicks = new Map<string, string | null>([[guildA, 'Old'], [guildB, 'Old']]);
  let fake = transport(nicks, { uncertain: new Set([guildA]), normalize: new Map([[guildB, 'Auto']]) });
  let result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto  Name');
  assert.equal(result.outcomes.get(guildA), 'uncertain');
  assert.equal(result.outcomes.get(guildB), 'saved');
  let record = accounts.nameRecord(botId)!;
  assert.ok(record.targets[guildA].pending);
  assert.equal(record.targets[guildB].expected, 'Auto');
  assert.equal(record.targets[guildB].normalizedFrom, 'Auto  Name');

  nicks.set(guildA, 'Auto  Name');
  fake = transport(nicks);
  result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto  Name');
  assert.equal(result.outcomes.get(guildA), 'saved');
  assert.deepEqual(fake.writes, []);
  record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].pending, undefined);
  assert.equal(record.targets[guildB].expected, 'Auto');
});

test('Discord observed text over local UTF-16 budget is accepted verbatim', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { targets: {} });
  const long = 'x'.repeat(200);
  const fake = transport(new Map([[guildA, long], [guildB, long]]));
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, undefined);
  assert.equal(result.outcomes.get(guildA), 'saved');
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].expected, long);
});

test('Discord snapshot and prefill keep null comparisons, escape literals, and never submit mixed or unreadable sentinels', async t => {
  const { accounts, snapshot } = await fixture(t);
  let fake = transport(new Map([[guildA, null], [guildB, null]]));
  let snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  assert.deepEqual(snap.observed.map(o => [o.name, o.shown, o.readable]), [[null, 'Orbit', true], [null, 'Orbit', true]]);
  assert.deepEqual(discordNamePrefill(undefined, snap, 'Orbit'), { kind: 'literal', value: 'Orbit' });

  fake = transport(new Map([[guildA, '{git_repo}'], [guildB, '{git_repo}']]));
  snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  assert.deepEqual(discordNamePrefill(undefined, snap, 'Orbit'), { kind: 'literal', value: '{{git_repo}}' });

  fake = transport(new Map([[guildA, 'One'], [guildB, 'Two']]));
  snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  assert.equal(discordNamePrefill(undefined, snap, 'Orbit').kind, 'empty');
  assert.match(discordNameDisclosures(undefined, snap).join(' '), /different nicknames/);

  fake = transport(new Map([[guildA, 'One']]), { unreadable: new Set([guildB]) });
  snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  assert.equal(snap.observed[1].readable, false);
  assert.equal(discordNamePrefill(undefined, snap, 'Orbit').kind, 'empty');

  fake = transport(new Map());
  const dmOnly = { ...snapshot, configuration: { ...snapshot.configuration, policy: { operatorId: '123', senderIds: [], channels: [{ channelId: '603', mode: 'all' as const }], writesEnabled: true, uploadsEnabled: false, activityEnabled: false } } };
  snap = await discordNameSnapshot(accounts, dmOnly, fake.value, 'Orbit');
  assert.equal(discordNamePrefill(undefined, snap, 'Orbit').kind, 'unavailable');
});

test('Discord literal commit writes once, replaces ambiguous only when confirmed, and dynamic commit reclaims overrides', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{cwd_basename}', targets: {
    [guildA]: { expected: 'Old', pending: { operationId: 'op1', revision: 'seed-revision', before: 'Old', desired: 'Mine', assignmentId } },
    [guildB]: { expected: 'HumanB', override: true },
  } });
  const nicks = new Map<string, string | null>([[guildA, 'Old'], [guildB, 'HumanB']]);
  const fake = transport(nicks);
  const snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  assert.deepEqual(snap.ambiguousOperationIds, ['op1']);
  const held = await commitDiscordDisplayName({ accounts, snapshot, transport: fake.value, assignmentId,
    edit: { kind: 'literal', value: 'Fresh', replaceAmbiguous: false }, editorSnapshot: snap,
    isLive: () => true, warn: () => {} });
  assert.deepEqual(held, [{ targetId: guildA, kind: 'uncertain' }, { targetId: guildB, kind: 'saved' }]);
  assert.deepEqual(fake.writes, [{ guildId: guildB, nick: 'Fresh' }]);
  assert.ok(accounts.nameRecord(botId)!.targets[guildA].pending);
  assert.equal(accounts.nameRecord(botId)!.source, undefined);

  fake.writes.length = 0;
  const snap2 = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  const applied = await commitDiscordDisplayName({ accounts, snapshot, transport: fake.value, assignmentId,
    edit: { kind: 'literal', value: 'Fresh', replaceAmbiguous: true }, editorSnapshot: snap2,
    isLive: () => true, warn: () => {} });
  assert.deepEqual(applied, [{ targetId: guildA, kind: 'saved' }, { targetId: guildB, kind: 'saved' }]);
  assert.deepEqual(fake.writes, [{ guildId: guildA, nick: 'Fresh' }]);
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].pending, undefined);

  nicks.set(guildA, 'HumanA');
  const mid = accounts.nameRecord(botId)!;
  await accounts.saveNameRecord(snapshot, mid.revision, { ...mid, targets: {
    [guildA]: { expected: 'HumanA', override: true }, [guildB]: { expected: 'Fresh' },
  } });
  fake.writes.length = 0;
  const snap3 = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  const dynamic = await commitDiscordDisplayName({ accounts, snapshot, transport: fake.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: ['x', ['bot_name']], previewedValue: 'AutoBot' },
    editorSnapshot: snap3, isLive: () => true, warn: () => {} });
  assert.deepEqual(dynamic.map(o => o.kind), ['saved', 'saved']);
  assert.deepEqual(fake.writes, [{ guildId: guildA, nick: 'AutoBot' }, { guildId: guildB, nick: 'AutoBot' }]);
  const final = accounts.nameRecord(botId)!;
  assert.equal(final.source, '{bot_name}');
  assert.equal(final.targets[guildA].override, undefined);
});

test('Discord naming record migrates credential generation after same-bot rotation', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {} });
  await accounts.importToken('rotated-token', verify, { replaceBotId: botId });
  const rotated = accounts.bindingSnapshot(botId);
  assert.notEqual(rotated.generation, snapshot.generation);
  const fake = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]));
  await reconcile(accounts, rotated, fake.value, assignmentId, 'Auto');
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.generation, rotated.generation);
  assert.equal(record.source, '{bot_name}');
  assert.equal(record.targets[guildA].expected, 'Auto');
});

test('Discord member nick validation checks identity and accepts text over the local UTF-16 budget', () => {
  const long = 'y'.repeat(200);
  assert.equal(discordMemberNick({ user: { id: botId }, nick: long }, botId), long);
  assert.equal(discordMemberNick({ user: { id: botId }, nick: null }, botId), null);
  assert.equal(discordMemberNick({ user: { id: '999' }, nick: 'X' }, botId), undefined);
  assert.equal(discordMemberNick({ user: { id: botId } }, botId), undefined);
  assert.equal(discordMemberNick({ nick: 'X' }, botId), undefined);
  assert.equal(discordMemberNick(null, botId), undefined);
});

async function runtimeFixture(t: TestContext, hooks: { patchGate?: Promise<void>; rateLimitOnceMs?: number; patchUserId?: string; source?: string | false } = {}) {
  const { dir, accounts } = await fixture(t);
  const file = join(dir, 'session.jsonl');
  const snapshot = await accounts.claimBinding(accounts.bindingSnapshot(botId),
    { sessionId: 'a', sessionFile: file },
    { operatorId: '123', senderIds: [], channels: [
      { channelId: '20', guildId: '500', mode: 'all' },
      { channelId: '21', guildId: '500', mode: 'all' },
      { channelId: '22', guildId: '501', mode: 'all' },
      { channelId: '30', mode: 'all' },
    ], writesEnabled: true, uploadsEnabled: false, activityEnabled: true });
  await seed(accounts, snapshot, hooks.source === false
    ? { targets: { '500': { expected: 'Alpha', cooldownUntil: Date.now() + 60000 }, '501': { expected: 'Alpha' } } }
    : { source: hooks.source ?? '{session_name}', targets: {} });
  const config = discordConfig(snapshot);
  const inbox = new Inbox(dir, 'a', file);
  let title: string | undefined = 'Alpha';
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'a', getSessionFile: () => file,
    getSessionName: () => title } } as unknown as ExtensionContext;
  const coordinator = new SessionCoordinator({} as never, () => dir, () => { throw new Error(); });
  t.mock.method(coordinator, 'status', () => {});
  const b: SessionRuntime = { id: 'a', file, ctx, inbox, coordinator, life: new AbortController(), holds: new Map(),
    blocked: false, telegram: {}, github: {} as never };
  coordinator.current = b;
  assert.ok(await coordinator.commit(b, { ...coordinator.sessionHistory(b), discord: { active: true, config } }));
  t.mock.method(DiscordClient.prototype, 'request', async (_: string, path: string) => {
    if (path === '/users/@me') return user;
    if (path === '/applications/@me') return application;
    throw new Error('Unexpected verification');
  });
  const { DiscordRuntime } = await import('../extensions/discord/runtime.ts');
  const nicks = new Map<string, string | null>([['500', null], ['501', null], ['502', null]]);
  const calls: string[] = [];
  let gateway!: Parameters<DiscordClient['gateway']>[0];
  let resolveStarted!: () => void;
  const started = new Promise<void>(resolve => { resolveStarted = resolve; });
  let resolveRetry!: () => void;
  const retried = new Promise<void>(resolve => { resolveRetry = resolve; });
  let gated = false;
  let limited = false;
  const makeRuntime = () => new DiscordRuntime(b, { accounts, changed() {}, wakeDelivery() {}, client: () => ({
    async gateway(options: typeof gateway) {
      gateway = options;
      return { async stop() {}, presence() {} };
    },
    async request(method: string, path: string, options: Parameters<DiscordClient['request']>[2]) {
      options.fence();
      calls.push(method + ' ' + path);
      const member = path.match(/^\/guilds\/(\d+)\/members\//);
      if (method === 'GET' && member) return { user, nick: nicks.get(member[1]) ?? null };
      if (method === 'PATCH' && member) {
        const guildId = member[1];
        const nick = (options.body as { nick?: string } | undefined)?.nick ?? null;
        if (hooks.patchGate && guildId === '500' && !gated) { gated = true; resolveStarted(); await hooks.patchGate; }
        if (hooks.rateLimitOnceMs && guildId === '500' && !limited) {
          limited = true;
          throw new DiscordError(false, 429, hooks.rateLimitOnceMs);
        }
        if (limited && guildId === '500') resolveRetry();
        if (!hooks.patchUserId) nicks.set(guildId, nick);
        return { user: hooks.patchUserId ? { ...user, id: hooks.patchUserId } : user, nick };
      }
      throw new Error('Unexpected ' + method + ' ' + path);
    },
  }) });
  const startRuntime = async () => {
    const runtime = makeRuntime();
    b.discord = runtime;
    await runtime.start();
    gateway.dispatch({ t: 'READY', d: { user, application, session_id: 'session' }, s: 1, sessionId: 'session' });
    return runtime;
  };
  t.after(async () => { await b.discord?.stop(); await b.writer?.close(); });
  return { accounts, b, nicks, calls, started, retried, snapshot,
    setTitle(value: string) { title = value; }, startRuntime };
}

test('Discord runtime reconciles on ready, protects external nicknames, and follows session title changes only when referenced', async t => {
  const f = await runtimeFixture(t);
  const runtime = await f.startRuntime();
  await runtime.requestDisplayName();
  assert.equal(runtime.status().ready, true);
  assert.deepEqual(f.calls.filter(c => c.startsWith('PATCH')), [
    'PATCH /guilds/500/members/@me', 'PATCH /guilds/501/members/@me',
  ]);
  assert.equal(f.nicks.get('500'), 'Alpha');
  assert.equal(f.nicks.get('501'), 'Alpha');

  f.calls.length = 0;
  f.nicks.set('500', 'Human');
  await runtime.requestDisplayName();
  assert.deepEqual(f.calls.filter(c => c.startsWith('PATCH')), []);
  assert.equal(f.accounts.nameRecord(botId)!.targets['500'].override, true);

  f.calls.length = 0;
  f.setTitle('Beta');
  runtime.displayNameTitleChanged();
  await runtime.requestDisplayName();
  assert.deepEqual(f.calls.filter(c => c.startsWith('PATCH')), ['PATCH /guilds/501/members/@me']);
  assert.equal(f.nicks.get('501'), 'Beta');
  assert.equal(f.nicks.get('500'), 'Human');
});

test('Discord runtime applies grant removal and addition on restart without contacting removed guilds', async t => {
  const f = await runtimeFixture(t);
  const first = await f.startRuntime();
  await first.requestDisplayName();
  assert.equal(f.nicks.get('501'), 'Alpha');
  await first.stop();
  const current = f.accounts.bindingSnapshot(botId);
  const policy = current.configuration.policy!;
  const saved = await f.accounts.savePolicy(current, { ...policy,
    channels: [...policy.channels.filter(c => c.guildId !== '501'), { channelId: '23', guildId: '502', mode: 'all' }] });
  f.b.state!.discord = { active: true, config: discordConfig(saved) };
  f.calls.length = 0;
  const second = await f.startRuntime();
  await second.requestDisplayName();
  assert.ok(!f.calls.some(c => c.includes('/guilds/501/')));
  assert.ok(f.calls.includes('GET /guilds/502/members/' + botId));
  assert.equal(f.nicks.get('502'), 'Alpha');
  assert.equal(f.nicks.get('500'), 'Alpha');
});

test('Discord runtime serializes an explicit commit behind an in-flight reconcile and never applies its stale snapshot', async t => {
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const f = await runtimeFixture(t, { patchGate: gate });
  const runtime = await f.startRuntime();
  await f.started;
  f.setTitle('Beta');
  const snapshot = await runtime.displayNameSnapshot();
  const committed = runtime.commitDisplayName(
    { kind: 'dynamic', source: '{session_name}', parts: [['session_name']], previewedValue: 'Beta' }, snapshot);
  releaseGate();
  const outcomes = await committed;
  await runtime.requestDisplayName();
  assert.ok(outcomes.every(outcome => outcome.kind === 'failed'));
  assert.equal(f.accounts.nameRecord(botId)!.targets['500'].override, undefined);
  assert.equal(f.accounts.nameRecord(botId)!.targets['501'].override, undefined);
  assert.equal(f.nicks.get('500'), 'Beta');
  assert.equal(f.nicks.get('501'), 'Beta');
});

test('Discord runtime wakes unaided after a rate-limit cooldown with no further trigger', async t => {
  const f = await runtimeFixture(t, { rateLimitOnceMs: 40 });
  const runtime = await f.startRuntime();
  await runtime.requestDisplayName();
  await Promise.race([f.retried, new Promise((_, reject) => setTimeout(() => reject(new Error('no unaided retry')), 3000))]);
  await runtime.requestDisplayName();
  assert.equal(f.nicks.get('500'), 'Alpha');
  assert.equal(f.accounts.nameRecord(botId)!.targets['500'].pending, undefined);
});

test('Discord runtime retains pending when a PATCH response identity does not match the bot', async t => {
  const f = await runtimeFixture(t, { patchUserId: '999' });
  const runtime = await f.startRuntime();
  await runtime.requestDisplayName();
  const record = f.accounts.nameRecord(botId)!;
  assert.ok(record.targets['500'].pending);
  assert.ok(record.targets['501'].pending);
  assert.equal(record.targets['500'].override, undefined);
});

test('Discord settings Display name row edits through the shared editor and paused bots only get a notice', async t => {
  const { dir, snapshot } = await fixture(t);
  const { discordSettings } = await import('../extensions/discord/settings.ts');
  const accounts = new DiscordAccounts(dir);
  const notices: string[] = [];
  const seenRows: Array<Array<{ id: string; value?: string; description?: unknown }>> = [];
  const ui = {
    notify(message: string) { notices.push(message); },
    async confirm() { return true; },
    custom(factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => { handleInput?(data: string): void }) {
      return new Promise(resolve => {
        const tui = { terminal: { rows: 24 }, requestRender() {} };
        const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
        const keys = { matches: () => false };
        const component = factory(tui, theme, keys, resolve);
        queueMicrotask(() => {
          component.handleInput?.('FreshName');
          component.handleInput?.('\r');
        });
      });
    },
  };
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 's1',
    getSessionFile: () => join(dir, 's1.jsonl'), getSessionName: () => undefined }, ui } as unknown as ExtensionContext;
  const nicks = new Map<string, string | null>([[guildA, null], [guildB, null]]);
  let reads = 0;
  let rateLimitGuild: string | undefined;
  const transport: DiscordNickTransport = {
    read: async guildId => { reads++; return nicks.get(guildId) ?? null; },
    write: async (guildId, nick) => {
      if (guildId === rateLimitGuild) return { kind: 'rate_limited', retryAfterMs: 60000 };
      nicks.set(guildId, nick);
      return { kind: 'confirmed', actual: nick };
    },
  };
  const assignmentId = discordConfig(snapshot).assignmentId;
  const runtime = {
    live: () => true,
    status: () => ({ ready: true }),
    displayNameSnapshot: () => discordNameSnapshot(accounts, snapshot, transport, 'Orbit'),
    commitDisplayName: (edit: Parameters<typeof commitDiscordDisplayName>[0]['edit'],
      snap: Parameters<typeof commitDiscordDisplayName>[0]['editorSnapshot']) =>
      commitDiscordDisplayName({ accounts, snapshot, transport, edit, editorSnapshot: snap, assignmentId,
        isLive: () => true, warn: () => {} }),
    requestDisplayName: async () => {},
    displayNameTitleChanged: () => {},
  };
  const controls = {
    verify: () => { throw new Error('unused'); },
    async get() { throw new Error('unused'); },
    async challenge() { throw new Error('unused'); },
    async avatar() { throw new Error('unused'); },
    async apply() {}, async disconnect() {}, async resume() {},
  };
  const b = { id: 's1', file: join(dir, 's1.jsonl'), ctx, blocked: false,
    coordinator: { bound: () => true, agentDir: () => dir },
    state: { discord: { active: true, config: discordConfig(snapshot) } },
    discord: runtime } as unknown as SessionRuntime;
  let nameSelections = 0;
  const select = async (_ctx: unknown, _signal: unknown, _title: string, rows: Array<{ id: string; value?: string; description?: unknown }>) => {
    seenRows.push(rows);
    if (nameSelections === 0 && rows.some(row => row.id === 'name')) { nameSelections++; return 'name'; }
    return undefined;
  };
  await discordSettings(select as never, b, new AbortController().signal, controls as never);
  assert.equal(nicks.get(guildA), 'OrbitFreshName');
  assert.equal(nicks.get(guildB), 'OrbitFreshName');
  assert.ok(notices.some(m => m.includes('Display name saved on 2 servers')));
  const nameRow = seenRows.flat().find(row => row.id === 'name')!;
  assert.match(JSON.stringify(nameRow.description ?? ''), /session_name/);
  assert.match(JSON.stringify(nameRow.description ?? ''), /only automatic names include servers configured later/);
  assert.ok(seenRows.flat().some(row => row.id === 'name' && row.value === 'OrbitFreshName'));

  nameSelections = 0;
  rateLimitGuild = guildA;
  notices.length = 0;
  await discordSettings(select as never, b, new AbortController().signal, controls as never);
  rateLimitGuild = undefined;
  assert.ok(notices.some(m => m.includes('rate limited on ' + guildA) && m.includes('reopen Display name to retry')));
  assert.ok(!notices.some(m => m.includes('will retry automatically')));
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].pending, undefined);
  assert.equal(accounts.nameRecord(botId)!.source, undefined);

  const readsBefore = reads;
  nameSelections = 0;
  b.state!.discord!.active = false;
  notices.length = 0;
  await discordSettings(select as never, b, new AbortController().signal, controls as never);
  assert.equal(reads, readsBefore);
  assert.ok(notices.some(m => m.includes('Resume this Discord bot')));
});

test('Discord lost-response normalized variant is a protected third value, never guessed as convergence', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { targets: {
    [guildA]: { expected: 'Old', pending: { operationId: 'op1', revision: 'seed-revision', before: 'Old', desired: 'Auto  Name', assignmentId } },
    [guildB]: { expected: 'Old' },
  } });
  const fake = transport(new Map([[guildA, 'Auto Name'], [guildB, 'Old']]));
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, undefined);
  assert.equal(result.outcomes.get(guildA), 'failed');
  assert.deepEqual(fake.writes, []);
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].override, true);
  assert.equal(record.targets[guildA].expected, 'Auto Name');
  assert.equal(record.targets[guildA].pending, undefined);
});

test('Discord dispatch recheck stops a stale write after the naming record changes mid-flight', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old' }, [guildB]: { expected: 'Old' },
  } });
  const nicks = new Map<string, string | null>([[guildA, 'Old'], [guildB, 'Old']]);
  const writes: string[] = [];
  const value: DiscordNickTransport = {
    async read(guildId) { return nicks.get(guildId) ?? null; },
    async write(guildId, nick) {
      writes.push(guildId);
      const current = accounts.nameRecord(botId)!;
      await accounts.saveNameRecord(snapshot, current.revision, { ...current, revision: 'race-revision', targets: {
        ...current.targets, [guildB]: { expected: 'Old', override: true },
      } });
      nicks.set(guildId, nick);
      return { kind: 'confirmed', actual: nick };
    },
  };
  await reconcile(accounts, snapshot, value, assignmentId, 'Auto');
  assert.deepEqual(writes, [guildA]);
});

test('Discord storage failure after a definitive rejection downgrades the outcome and warns to reopen settings', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old' }, [guildB]: { expected: 'Old' },
  } });
  const original = accounts.saveNameRecord.bind(accounts);
  let saves = 0;
  t.mock.method(accounts, 'saveNameRecord', async (...args: Parameters<typeof original>) => {
    saves++;
    if (saves > 1) throw new Error('storage unavailable');
    return original(...args);
  });
  const warnings: string[] = [];
  const fake = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]), { failWrite: new Set([guildA]) });
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto', { warn: m => warnings.push(m) });
  assert.equal(result.outcomes.get(guildA), 'uncertain');
  assert.ok(warnings.some(m => m.includes('could not be saved')));
});

test('Discord dynamic commit rejects a drifted or unreadable snapshot before changing the record', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  const original = await seed(accounts, snapshot, { source: '{cwd_basename}', targets: {
    [guildA]: { expected: 'Old', override: true }, [guildB]: { expected: 'Old' },
  } });
  const readable = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]));
  const snap = await discordNameSnapshot(accounts, snapshot, readable.value, 'Orbit');

  const unreadable = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]), { unreadable: new Set([guildA]) });
  let outcomes = await commitDiscordDisplayName({ accounts, snapshot, transport: unreadable.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: [['bot_name']], previewedValue: 'Auto' },
    editorSnapshot: snap, isLive: () => true, warn: () => {} });
  assert.ok(outcomes.every(outcome => outcome.kind === 'failed'));
  assert.deepEqual(accounts.nameRecord(botId), original);
  assert.deepEqual(unreadable.writes, []);

  const drifted = transport(new Map([[guildA, 'Seen'], [guildB, 'Old']]));
  outcomes = await commitDiscordDisplayName({ accounts, snapshot, transport: drifted.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: [['bot_name']], previewedValue: 'Auto' },
    editorSnapshot: snap, isLive: () => true, warn: () => {} });
  assert.ok(outcomes.every(outcome => outcome.kind === 'failed'));
  assert.deepEqual(accounts.nameRecord(botId), original);
  assert.deepEqual(drifted.writes, []);
});

test('Discord dynamic commit forwards the grant fence to its reconcile writes', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { targets: {} });
  const fake = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]));
  const snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  const outcomes = await commitDiscordDisplayName({ accounts, snapshot, transport: fake.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: [['bot_name']], previewedValue: 'Auto' },
    editorSnapshot: snap, isLive: () => true, warn: () => {}, currentTargets: () => [] });
  assert.deepEqual(fake.writes, []);
  assert.ok(outcomes.every(outcome => outcome.kind === 'uncertain'));
});

test('Discord reconcile skips remaining writes once its render becomes stale', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old' }, [guildB]: { expected: 'Old' },
  } });
  const nicks = new Map<string, string | null>([[guildA, 'Old'], [guildB, 'Old']]);
  let stale = false;
  const writes: string[] = [];
  const value: DiscordNickTransport = {
    async read(guildId) { return nicks.get(guildId) ?? null; },
    async write(guildId, nick) { writes.push(guildId); stale = true; nicks.set(guildId, nick); return { kind: 'confirmed', actual: nick }; },
  };
  const result = await reconcileDiscordDisplayNames({ accounts, snapshot, transport: value, assignmentId,
    desired: 'Auto', isLive: () => true, warn: () => {}, isStale: () => stale });
  assert.deepEqual(writes, [guildA]);
  assert.equal(result.outcomes.get(guildB), 'skipped');
});

test('Discord confirmed write whose persistence fails is downgraded from saved', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old' }, [guildB]: { expected: 'Old' },
  } });
  const original = accounts.saveNameRecord.bind(accounts);
  let saves = 0;
  t.mock.method(accounts, 'saveNameRecord', async (...args: Parameters<typeof original>) => {
    saves++;
    if (saves > 1) throw new Error('storage unavailable');
    return original(...args);
  });
  const warnings: string[] = [];
  const fake = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]));
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto', { warn: m => warnings.push(m) });
  assert.equal(result.outcomes.get(guildA), 'uncertain');
  assert.ok(warnings.some(m => m.includes('could not be saved')));
});

test('Discord runtime settles a queued commit when authority flips before its kick lands', async t => {
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const f = await runtimeFixture(t, { patchGate: gate });
  const runtime = await f.startRuntime();
  await f.started;
  f.setTitle('Beta');
  const snapshot = await runtime.displayNameSnapshot();
  const committed = runtime.commitDisplayName(
    { kind: 'dynamic', source: '{session_name}', parts: [['session_name']], previewedValue: 'Beta' }, snapshot);
  const current = f.accounts.bindingSnapshot(botId);
  await f.accounts.savePolicy(current, { ...current.configuration.policy!, activityEnabled: false });
  await runtime.requestDisplayName();
  const outcomes = await Promise.race([committed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('queued commit stranded')), 3000))]) as Array<{ kind: string }>;
  assert.ok(outcomes.every(outcome => outcome.kind === 'failed'));
  releaseGate();
});

test('Discord dynamic commit rejects an initially unreadable target before any state change', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  const original = await seed(accounts, snapshot, { source: '{cwd_basename}', targets: {
    [guildA]: { expected: 'Old', override: true }, [guildB]: { expected: 'Old' },
  } });
  const unreadable = transport(new Map([[guildB, 'Old']]), { unreadable: new Set([guildA]) });
  const snap = await discordNameSnapshot(accounts, snapshot, unreadable.value, 'Orbit');
  assert.equal(snap.observed[0].readable, false);
  const readable = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]));
  const outcomes = await commitDiscordDisplayName({ accounts, snapshot, transport: readable.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: [['bot_name']], previewedValue: 'Auto' },
    editorSnapshot: snap, isLive: () => true, warn: () => {} });
  assert.ok(outcomes.every(outcome => outcome.kind === 'failed'));
  assert.deepEqual(readable.writes, []);
  assert.deepEqual(accounts.nameRecord(botId), original);
});

test('Discord intentional dynamic edit adopts the verified observation as its baseline', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { targets: {
    [guildA]: { expected: 'AlphaLit' }, [guildB]: { expected: 'AlphaLit' },
  } });
  const fake = transport(new Map([[guildA, 'BetaExt'], [guildB, 'BetaExt']]));
  const snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  const outcomes = await commitDiscordDisplayName({ accounts, snapshot, transport: fake.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: [['bot_name']], previewedValue: 'GammaDyn' },
    editorSnapshot: snap, isLive: () => true, warn: () => {} });
  assert.ok(outcomes.every(outcome => outcome.kind === 'saved'));
  assert.deepEqual(fake.writes.map(w => w.nick), ['GammaDyn', 'GammaDyn']);
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].expected, 'GammaDyn');
  assert.equal(record.targets[guildA].previous, 'BetaExt');
  assert.equal(record.targets[guildA].override, undefined);
});

test('Discord intentional dynamic edit rejects a post-preview external change unchanged', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  const original = await seed(accounts, snapshot, { targets: {
    [guildA]: { expected: 'AlphaLit' }, [guildB]: { expected: 'AlphaLit' },
  } });
  const fake = transport(new Map([[guildA, 'BetaExt'], [guildB, 'BetaExt']]));
  const snap = await discordNameSnapshot(accounts, snapshot, fake.value, 'Orbit');
  fake.value.read = async guildId => guildId === guildA ? 'DeltaExt' : 'BetaExt';
  const outcomes = await commitDiscordDisplayName({ accounts, snapshot, transport: fake.value, assignmentId,
    edit: { kind: 'dynamic', source: '{bot_name}', parts: [['bot_name']], previewedValue: 'GammaDyn' },
    editorSnapshot: snap, isLive: () => true, warn: () => {} });
  assert.ok(outcomes.every(outcome => outcome.kind === 'failed'));
  assert.deepEqual(fake.writes, []);
  assert.deepEqual(accounts.nameRecord(botId), original);
});

test('Discord superseded unsent intent is withdrawn at dispatch recheck and the latest value wins on redrain', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old' }, [guildB]: { expected: 'Old' },
  } });
  const original = accounts.saveNameRecord.bind(accounts);
  let stale = false;
  let armed = true;
  t.mock.method(accounts, 'saveNameRecord', async (...args: Parameters<typeof original>) => {
    const saved = await original(...args);
    if (armed) { armed = false; stale = true; }
    return saved;
  });
  const nicks = new Map<string, string | null>([[guildA, 'Old'], [guildB, 'Old']]);
  const fake = transport(nicks);
  const first = await reconcileDiscordDisplayNames({ accounts, snapshot, transport: fake.value, assignmentId,
    desired: 'AlphaName', isLive: () => true, warn: () => {}, isStale: () => stale });
  assert.equal(fake.writes.length, 0);
  assert.equal(first.outcomes.get(guildA), 'skipped');
  assert.equal(accounts.nameRecord(botId)!.targets[guildA].pending, undefined);
  stale = false;
  const second = await reconcileDiscordDisplayNames({ accounts, snapshot, transport: fake.value, assignmentId,
    desired: 'BetaName', isLive: () => true, warn: () => {}, isStale: () => stale });
  assert.deepEqual(fake.writes.map(w => w.nick), ['BetaName', 'BetaName']);
  assert.equal(second.outcomes.get(guildA), 'saved');
});

test('Discord failed intent persistence leaves no phantom pending for later guilds', async t => {
  const { accounts, snapshot, assignmentId } = await fixture(t);
  await seed(accounts, snapshot, { source: '{bot_name}', targets: {
    [guildA]: { expected: 'Old' }, [guildB]: { expected: 'Old' },
  } });
  const original = accounts.saveNameRecord.bind(accounts);
  let failures = 2;
  t.mock.method(accounts, 'saveNameRecord', async (...args: Parameters<typeof original>) => {
    if (failures > 0) { failures--; throw new Error('storage unavailable'); }
    return original(...args);
  });
  const fake = transport(new Map([[guildA, 'Old'], [guildB, 'Old']]));
  const result = await reconcile(accounts, snapshot, fake.value, assignmentId, 'Auto');
  assert.equal(result.outcomes.get(guildA), 'failed');
  assert.equal(result.outcomes.get(guildB), 'saved');
  assert.deepEqual(fake.writes, [{ guildId: guildB, nick: 'Auto' }]);
  const record = accounts.nameRecord(botId)!;
  assert.equal(record.targets[guildA].pending, undefined);
  assert.equal(record.targets[guildB].expected, 'Auto');
});

test('Discord literal-only runtime performs no background naming reads after restart or grant addition', async t => {
  const f = await runtimeFixture(t, { source: false });
  const runtime = await f.startRuntime();
  await runtime.requestDisplayName();
  assert.deepEqual(f.calls, []);
  assert.equal(f.nicks.get('500'), null);
  await runtime.stop();
  const current = f.accounts.bindingSnapshot(botId);
  const saved = await f.accounts.savePolicy(current, { ...current.configuration.policy!,
    channels: [...current.configuration.policy!.channels, { channelId: '23', guildId: '502', mode: 'all' }] });
  f.b.state!.discord = { active: true, config: discordConfig(saved) };
  f.calls.length = 0;
  const restarted = await f.startRuntime();
  await restarted.requestDisplayName();
  assert.deepEqual(f.calls, []);
  assert.equal(f.nicks.get('502'), null);
});
