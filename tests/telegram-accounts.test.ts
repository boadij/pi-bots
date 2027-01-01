import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import timers from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createTelegramPairing, isTelegramPairingControl, TelegramAlreadyRegistered, TelegramAccounts } from '../extensions/telegram/accounts.ts';
import { Github } from '../extensions/github/github.ts';
import { BotRegistry } from '../extensions/core/bot-ownership.ts';
import { Inbox } from '../extensions/core/inbox.ts';
import { projectTelegramConfig, validTelegramBotConfiguration } from '../extensions/telegram/model.ts';
import { SessionCoordinator, type SessionRuntime } from '../extensions/core/session.ts';
import { telegramSettings } from '../extensions/telegram/settings.ts';
import { pollTelegram, type TelegramUpdate } from '../extensions/telegram/telegram.ts';

const token = '100:fixture_agent';
const managerToken = '200:fixture_manager';
const owner = { sessionId: 'session', assignmentId: 'e67ebca0-ab3e-4d7b-b88e-223323b78f41' };
const otherOwner = { sessionId: 'other', assignmentId: 'd9256657-8242-4445-b16b-103537b956d7' };

type Updates = (offset?: number) => unknown[];

function fixture(t: TestContext, updates?: Updates) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bots-accounts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[] = [];
  let managedToken = token;
  let manage = false;
  let groups = false;
  let webhook = false;
  let name = 'Fixture';
  let username = 'PrimaryBot';
  const fetcher: typeof fetch = async (input, init) => {
    const [, credential, method] = new URL(String(input)).pathname.split('/');
    const id = Number(credential.slice(3).split(':')[0]);
    calls.push(method);
    if (method === 'getUpdates' && updates) return Response.json({ ok: true, result: updates(JSON.parse(String(init?.body)).offset) });
    switch (method) {
      case 'getMe': return Response.json({ ok: true, result: { id, is_bot: true, first_name: name, username, active_usernames: ['OtherBot'],
        can_join_groups: true, can_read_all_group_messages: groups, can_manage_bots: id === 200 && manage } });
      case 'getWebhookInfo': return Response.json({ ok: true, result: { url: webhook ? 'https://fixture.invalid/' : '' } });
      case 'setMyProfilePhoto':
        assert.ok((init!.body as FormData).get('avatar') instanceof File);
        return Response.json({ ok: true, result: true });
      case 'getManagedBotToken':
        assert.equal(JSON.parse(String(init?.body)).user_id, 100);
        return Response.json({ ok: true, result: managedToken });
      case 'setMySettings': {
        const body = JSON.parse(String(init?.body));
        if (body.can_manage_bots && id === 200) manage = true;
        if (body.can_read_all_group_messages) groups = true;
        return Response.json({ ok: true, result: true });
      }
      default: throw new Error('Unplanned fixture method');
    }
  };
  return { dir, root: join(dir, 'pi-bots', 'telegram'), accounts: new TelegramAccounts(dir, fetcher), fetcher, calls,
    rotate: () => { managedToken = '100:fixture_rotated'; }, wrongIdentity: () => { managedToken = '101:fixture_wrong'; },
    activeWebhook: () => { webhook = true; }, rename: (next: string, handle = username) => { name = next; username = handle; } };
}

for (const action of ['create', 'import']) for (const mode of ['shared', 'dedicated']) {
  test(`Telegram ${action} keeps ${mode} through token entry and redirects a duplicate to details`, async t => {
    const f = fixture(t);
    const prompts: string[] = [];
    const b = {
      id: 'session', file: 'session.jsonl', telegram: {},
      coordinator: { registry: () => f.accounts, bound: () => true, agentDir: () => f.dir },
      ctx: { ui: {
        notify() {},
        confirm(title: string) { prompts.push(title); return false; },
        custom(build: (tui: unknown, theme: unknown, keys: unknown, done: (value: boolean) => void) => { handleInput(data: string): void }) {
          let accepted = false;
          const component = build({ terminal: { rows: 15 }, requestRender() {} }, { fg: (_: string, text: string) => text },
            { matches: () => false }, (value: boolean) => { accepted = value; });
          component.handleInput('\x1b[200~' + token + '\x1b[201~');
          component.handleInput('\n');
          return accepted;
        },
      } },
    } as unknown as SessionRuntime;
    const run = async (choice: string) => {
      const choices = [action, choice, ...(action === 'create' ? ['manual'] : [])];
      const menus: string[][] = [];
      await telegramSettings(async (_ctx, _signal, _title, rows) => {
        menus.push(rows.map(row => row.id));
        return choices.shift();
      }, b, new AbortController().signal);
      return menus;
    };
    await run(mode);
    const registration = f.accounts.list()[0];
    assert.equal(registration.mode, mode);
    assert.match(prompts[0], /PrimaryBot/);
    prompts.length = 0;
    const menus = await run(mode === 'shared' ? 'dedicated' : 'shared');
    assert.equal(menus[action === 'create' ? 3 : 2][0], mode === 'shared' ? 'setup' : 'use');
    assert.deepEqual(prompts, []);
    assert.deepEqual(f.accounts.list(), [registration]);
  });
}

for (const mode of ['shared', 'dedicated'] as const) {
  test(`unconnected ${mode} Profile refreshes and replaces the avatar without communication authority`, async t => {
    const f = fixture(t);
    await f.accounts.importToken(token, { mode });
    const path = join(f.root, 'account-100');
    const saved = () => JSON.parse(readFileSync(path, 'utf8'));
    const before = saved();
    const notices: string[] = [];
    const prompts: string[] = [];
    let decide = () => false as boolean | Promise<boolean>;
    const b = {
      id: 'unconnected', telegram: {}, life: new AbortController(),
      coordinator: { registry: () => f.accounts, bound: () => true, agentDir: () => f.dir },
      ctx: { hasUI: true, ui: { notify: (message: string) => notices.push(message),
        confirm: (_title: string, disclosure: string) => { prompts.push(disclosure); return decide(); } } },
    } as unknown as SessionRuntime;
    let step = 0;
    const manage = mode === 'shared' ? ['manage'] : [];
    f.calls.length = 0;
    const run = (...actions: string[]) => telegramSettings(async (_ctx, _signal, title, rows) => {
      if (++step === 2 + manage.length) {
        assert.match(title, /PrimaryBot/);
        f.rename('Renamed', 'RenamedBot');
      }
      if (step === 3 + manage.length) {
        assert.match(title, /RenamedBot/);
        assert.equal(rows.find(row => row.id === 'profile')?.value, '@RenamedBot');
      }
      return actions.shift();
    }, b, b.life.signal);
    await run('100', ...manage, 'refresh-profile', 'avatar');
    assert.deepEqual(f.calls, ['getMe']);
    assert.equal(prompts.length, 1);
    const refreshed = { name: 'Renamed', username: 'RenamedBot',
      ...(mode === 'dedicated' && { usernames: ['renamedbot', 'otherbot'] }) };
    assert.deepEqual(saved(), { ...before, ...refreshed });
    decide = () => true;
    await run('100', ...manage, 'shuffle-avatar');
    assert.deepEqual(f.calls, ['getMe', 'getMe', 'setMyProfilePhoto']);
    assert.match(prompts[1], /public picture for the whole bot.*random.*coarse environment/);
    const { avatarSetupPending: _pending, ...rest } = before;
    assert.deepEqual(saved(), { ...rest, ...refreshed });
    assert.equal(b.writer, undefined);
    assert.equal(b.state, undefined);
    assert.equal(f.accounts.reservation('100'), undefined);
    assert.deepEqual(f.accounts.staleLocks(), []);
    if (mode === 'shared') assert.deepEqual(f.accounts.topics.snapshot('100').links, []);

    decide = async () => {
      await f.accounts.importToken('100:replacement', { replaceBotId: '100' });
      return true;
    };
    await run('100', ...manage, 'avatar');
    assert.equal(f.calls.filter(call => call === 'setMyProfilePhoto').length, 1);
    assert.match(notices.at(-1)!, /profile authority changed/);
  });
}

test('managed creation offers a fallback on failure but not when permission is declined', async t => {
  const f = fixture(t);
  await f.accounts.importToken(managerToken, { role: 'manager' });
  const operation = await f.accounts.open('200');
  f.accounts.setManagerCreator(operation, '21');
  await operation.close();
  const b = {
    coordinator: { registry: () => f.accounts, bound: () => true },
    ctx: { ui: { confirm: () => false, notify() {} } },
  } as unknown as SessionRuntime;
  const create = async () => {
    const menus: string[][] = [];
    await telegramSettings(async (_ctx, _signal, _title, rows) => {
      menus.push(rows.map(row => row.id));
      return menus.length === 1 ? 'create' : menus.length === 2 ? 'dedicated' : undefined;
    }, b, new AbortController().signal);
    assert.deepEqual(menus[1], ['dedicated', 'shared']);
    return menus[2];
  };
  assert.ok((await create()).includes('create'));
  f.activeWebhook();
  assert.deepEqual(await create(), ['managed', 'manual']);
});

async function reserved(t: TestContext, updates?: Updates) {
  const f = fixture(t, updates);
  await f.accounts.importToken(token);
  f.accounts.reserve('100', owner);
  return f;
}

test('credentials are protected, redacted, verified, and replace only the same unowned identity', async t => {
  const f = fixture(t);
  assert.equal((await f.accounts.importToken(token)).botId, '100');
  assert.equal(f.accounts.list()[0]?.name, 'Fixture');
  assert.doesNotMatch(JSON.stringify(f.accounts.list()), /fixture_agent|token|generation/);
  const file = join(f.root, 'account-100');
  if (process.platform !== 'win32') {
    assert.equal(statSync(f.root).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    chmodSync(file, 0o644);
    assert.equal(f.accounts.list()[0]?.botId, '100');
    assert.doesNotMatch(JSON.stringify(f.accounts.list()), /fixture_agent|token|generation/);
    chmodSync(file, 0o600);
  }
  linkSync(file, join(f.dir, 'unexpected-link'));
  assert.throws(() => f.accounts.list(), /unsafe/);
  rmSync(join(f.dir, 'unexpected-link'));
  const staged = join(f.root, '.tmp-01234567-89ab-cdef-0123-456789abcdef');
  linkSync(file, staged);
  assert.equal(f.accounts.list()[0]?.botId, '100');
  rmSync(staged);
  if (process.platform !== 'win32') {
    rmSync(file);
    symlinkSync(join(f.root, 'bogus'), file);
    assert.throws(() => f.accounts.list(), /unsafe/);
    rmSync(file);
    await f.accounts.importToken(token);
  }
  const before = f.accounts.list();
  await assert.rejects(f.accounts.importToken('100:fixture_other', { mode: 'shared' }), error => {
    assert.ok(error instanceof TelegramAlreadyRegistered);
    assert.deepEqual(error.account, before.find(account => account.botId === '100'));
    return true;
  });
  assert.deepEqual(f.accounts.list(), before);
  await assert.rejects(f.accounts.importToken(managerToken, { replaceBotId: '100' }), /same Telegram account/);
  assert.match(readFileSync(file, 'utf8'), /fixture_agent/);
});

test('claims survive pause or crash; a second instance needs explicit recovery, not just the same session ID', async t => {
  const f = await reserved(t);
  const other = new TelegramAccounts(f.dir, f.fetcher);
  assert.deepEqual(other.reservation('100'), owner);
  assert.throws(() => other.reserve('100', otherOwner), /another session/);
  assert.throws(() => other.remove('100'), /Unbind/);
  f.rename('Renamed');
  const operation = await f.accounts.open('100', owner);
  assert.equal(operation.fence(), true);
  assert.equal(other.list()[0]?.name, 'Renamed');
  await assert.rejects(other.open('100', owner), /already claimed/);
  await assert.rejects(other.importToken(token, { replaceBotId: '100' }), /holds this bot/);
  await assert.rejects(() => other.recoverReservation('100', owner, async () => true), /holds this bot/);
  const observed = other.staleLocks()[0]!;
  assert.equal(observed.name, 'runtime-100');
  // Simulate recovery after an old receiver has stopped all work.
  other.recoverLock(observed);
  assert.equal(operation.fence(), false);
  const replacement = await other.open('100', owner);
  await operation.close();
  assert.equal(replacement.fence(), true);
  assert.throws(() => other.recoverLock(observed), /lock changed/);
  await replacement.close();
  await assert.rejects(() => other.recoverReservation('100', owner, async () => false), /still has this binding/);
  await other.recoverReservation('100', owner, async () => true);
  other.reserve('100', otherOwner);
  f.activeWebhook();
  await assert.rejects(other.open('100', otherOwner), /webhook is active/);
  assert.deepEqual(other.staleLocks(), []);
  assert.deepEqual(other.reservation('100'), otherOwner);

  writeFileSync(join(f.root, 'account-100'), 'damaged', { mode: 0o600 });
  assert.throws(() => other.list(), /invalid|unsafe/);
  assert.deepEqual(other.reservations(), [{ botId: '100', reservation: otherOwner }]);
  await other.recoverReservation('100', otherOwner, async () => true);
  assert.deepEqual(other.reservations(), []);
});

test('local binding maintenance shares the runtime lock without needing valid Telegram credentials', async t => {
  const f = await reserved(t);
  let calls = 0;
  const offline = new TelegramAccounts(f.dir, async () => {
    calls++;
    return Response.json({ ok: false, error_code: 401 }, { status: 401 });
  });
  await assert.rejects(() => offline.lockBinding('100', otherOwner), /moved or disconnected/);
  const live = await f.accounts.open('100', owner);
  await assert.rejects(() => offline.lockBinding('100', owner), /already claimed/);
  await live.close();
  await assert.rejects(offline.open('100', owner), { kind: 'credential' });
  assert.equal(calls, 1);

  const binding = await offline.lockBinding('100', owner);
  assert.equal(binding.fence(), true);
  await assert.rejects(offline.open('100', owner), /already claimed/);
  assert.throws(() => offline.unreserve('100', owner), /holds this bot/);
  await binding.close();
  assert.equal(binding.fence(), false);
  offline.unreserve('100', owner);
  assert.equal(offline.reservation('100'), undefined);
  assert.equal(calls, 1);
});

test('pairing requires native command, account fence, expected chat and authorized human; ordinary backlog uses durable handler', async t => {
  const f = await reserved(t);
  const operation = await f.accounts.open('100', owner);
  const pairing = createTelegramPairing(operation, { kind: 'group', authorizedHumans: ['21'] });
  const secret = new URL(pairing.url).searchParams.get('startgroup');
  assert.match(secret ?? '', /^[A-Za-z0-9_-]{32}$/);
  const text = '/start@OTHERBOT ' + secret;
  const message: TelegramUpdate = { updateId: 1, kind: 'message', message: { chatType: 'supergroup', chatId: '-44', senderId: '21',
    text, entities: [{ type: 'bot_command', offset: 0, length: 15 }], messageId: 1, triggeredAt: '2026-12-10T00:00:00Z' } };
  const normal: TelegramUpdate[] = [];
  let approvals = 0;
  const save: Parameters<typeof pairing.handle>[1] = (candidate, fence) => {
    assert.equal(fence(), true);
    assert.deepEqual(candidate, { senderId: '21', chatId: '-44' });
    approvals++;
  };
  const admit = (update: TelegramUpdate) => { normal.push(update); };
  const forwarded: TelegramUpdate = { ...message, message: { ...message.message,
    forwardedFrom: { kind: 'hidden_user', name: 'Unknown', date: message.message.triggeredAt } } };
  const caption: TelegramUpdate = { ...message, message: { ...message.message, protectedContent: true,
    attachment: { kind: 'document', fileId: 'temporary', fileUniqueId: 'stable' } } };
  const backlog = { ...message, message: { ...message.message, text: 'eligible backlog' } };
  for (const update of [forwarded, caption, backlog]) {
    assert.equal(isTelegramPairingControl(update), false);
    await pairing.handle(update, save, admit);
  }
  await pairing.handle({ ...message, message: { ...message.message, senderId: '22' } }, save, admit);
  await pairing.handle({ ...message, message: { ...message.message, entities: [] } }, save, admit);
  assert.deepEqual(normal, [forwarded, caption, backlog]);
  assert.equal(approvals, 0);
  await assert.rejects(pairing.handle(message, () => { throw new Error('failed local save'); }, admit), /failed local save/);
  await pairing.handle(message, save, admit);
  await pairing.handle(message, save, admit);
  assert.equal(isTelegramPairingControl(message), true);
  await pairing.handle(forwarded, save, admit);
  assert.deepEqual(normal, [forwarded, caption, backlog, forwarded]);
  assert.equal(approvals, 1);
  assert.equal((await f.accounts.setGroupReception(operation)).canReadAllGroupMessages, true);
  await f.accounts.enablePeerReception(operation);
  assert.equal(f.calls.at(-1), 'setMySettings');
  await operation.close();
});

test('setup sends an ACK only after preceding ordinary backlog and private pairing are saved', async t => {
  const events: string[] = [];
  const { accounts } = await reserved(t, offset => {
    events.push('offset:' + offset);
    if (offset) return [];
    const base = { date: 1796860800, chat: { id: 21, type: 'private' }, from: { id: 21, first_name: 'Human', is_bot: false } };
    return [
      { update_id: 1, message: { ...base, message_id: 10, text: 'eligible backlog' } },
      { update_id: 2, message: { ...base, message_id: 11, text: '/start ' + secret,
        entities: [{ type: 'bot_command', offset: 0, length: 6 }] } },
    ];
  });
  const signal = AbortSignal.timeout(5000);
  const operation = await accounts.open('100', owner, signal);
  const pairing = createTelegramPairing(operation, { kind: 'private' });
  const secret = new URL(pairing.url).searchParams.get('start');
  let paired = false;
  // Advance only after pollTelegram schedules the held backlog retry.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (...args: Parameters<typeof schedule>) => {
    const pending = schedule(...args);
    t.mock.timers.tick(500);
    return pending;
  }, { times: 1 });
  await pollTelegram(operation.client, {
    signal,
    fence: () => { assert.equal(operation.fence(), true); },
    shouldStop: () => paired,
    handle: update => pairing.handle(update, candidate => {
      assert.equal(candidate.chatId, '21');
      assert.equal(candidate.senderId, '21');
      assert.ok(candidate.context?.sender?.name);
      events.push('pairing saved');
      paired = true;
    }, ordinary => {
      assert.equal(ordinary.kind, 'message');
      if (!events.includes('admission blocked')) {
        events.push('admission blocked');
        throw new Error('Inbox unavailable');
      }
      events.push('ordinary saved');
    }),
  });
  await operation.close();
  assert.deepEqual(events, ['offset:undefined', 'admission blocked', 'offset:undefined', 'ordinary saved', 'pairing saved', 'offset:3']);
});

test('managed registration is creator-gated, idempotent and fences the old credential on rotation', async t => {
  const f = fixture(t);
  await f.accounts.importToken(managerToken, { role: 'manager' });
  const manager = await f.accounts.open('200');
  f.accounts.setManagerCreator(manager, '21');
  assert.throws(() => f.accounts.setManagerCreator(manager, '22'), /another creator/);
  await f.accounts.setManagementEnabled(manager);
  assert.match(f.accounts.managedBotLink(manager), /^https:\/\/t\.me\/newbot\/PrimaryBot\/pi_bots_([a-z]+)_[0-9a-z]{5}_bot\?name=\1\+%C2%B7\+Pi\+Bots$/i);
  assert.equal(f.accounts.managedBotLink(manager, 'DedicatedBot', 'Test & Save'), 'https://t.me/newbot/PrimaryBot/DedicatedBot?name=Test+%26+Save');
  const update: TelegramUpdate = { kind: 'managed_bot', updateId: 5, creatorId: '21', botId: '100' };
  assert.equal(await f.accounts.registerManaged(manager, { ...update, creatorId: '22' }), undefined);
  assert.equal(f.calls.includes('getManagedBotToken'), false);
  f.wrongIdentity();
  await assert.rejects(f.accounts.registerManaged(manager, update));
  assert.deepEqual(f.accounts.list().map(account => account.botId), ['200']);
  f.rotate();
  const first = await f.accounts.registerManaged(manager, update);
  assert.equal(first?.needsAttention, false);
  assert.ok(first.managedSetup);
  assert.equal(first.name, 'Fixture');
  assert.equal(first.managedSetup.creatorId, '21');
  const configuration = f.accounts.bindingSnapshot('100').configuration;
  assert.equal(configuration.policy.writesEnabled, true);
  assert.throws(() => statSync(join(f.root, 'config-200')), { code: 'ENOENT' });
  assert.deepEqual(await f.accounts.registerManaged(manager, update), first);
  await assert.rejects(f.accounts.claimBinding('100', owner, f.accounts.bindingSnapshot('100'), undefined, { ...first.managedSetup, creatorId: '22' }), /registration changed/);
  const claim = await f.accounts.claimBinding('100', owner, f.accounts.bindingSnapshot('100'), undefined, first.managedSetup);
  assert.equal(claim.fence(), true);
  await claim.close();
  f.accounts.unreserve('100', claim.owner);
  assert.equal(f.accounts.reservation('100'), undefined);
  f.accounts.reserve('100', owner);
  const agent = await f.accounts.open('100', owner);
  assert.equal((await f.accounts.registerManaged(manager, { ...update, updateId: 6 }))?.needsAttention, true);
  assert.equal(agent.fence(), false);
  await agent.close();
  await assert.rejects(f.accounts.open('100', owner), /needs explicit/);
  await f.accounts.importToken(token, { replaceBotId: '100' });
  assert.deepEqual(f.accounts.bindingSnapshot('100').configuration, configuration);
  f.accounts.unreserve('100', owner);
  await assert.rejects(f.accounts.claimBinding('100', owner, f.accounts.bindingSnapshot('100'), undefined, first.managedSetup), /registration changed/);
  f.accounts.reserve('100', owner);
  const revalidated = await f.accounts.open('100', owner);
  const count = f.calls.length;
  assert.equal((await f.accounts.registerManaged(manager, { ...update, updateId: 7, creatorId: '22' }))?.needsAttention, true);
  assert.equal(f.calls.length, count);
  assert.equal(revalidated.fence(), false);
  const preview = f.accounts.removalSnapshot('100');
  assert.equal(preview.count, 1);
  await f.accounts.retireRegistration('100', preview);
  assert.equal(await f.accounts.registerManaged(manager, update), undefined);
  assert.equal(f.calls.length, count);
  await revalidated.close();
  await f.accounts.importToken(token);
  const fresh = f.accounts.bindingSnapshot('100');
  assert.deepEqual(fresh.configuration.policy, { botId: '100', writesEnabled: true, assignmentFenced: true, senders: {}, chats: {} });
  assert.equal(fresh.reservation, undefined);
  assert.throws(() => f.accounts.reserve('100', owner), /removed/);
  await assert.rejects(f.accounts.claimBinding('100', owner, fresh, undefined, undefined, undefined, owner.assignmentId), /removed/);
  await assert.rejects(f.accounts.retireRegistration('100', preview), /changed/);
  await manager.close();
});

test('brief independent registry contention does not strand a runtime lock', async t => {
  const { root, accounts } = await reserved(t);
  const operation = await accounts.open('100', owner);
  const registry = join(root, 'registry.lock');
  writeFileSync(registry, JSON.stringify({ nonce: '00000000-0000-4000-8000-000000000001', pid: process.pid }), { mode: 0o600, flag: 'wx' });
  const cleanup = operation.close();
  assert.equal(operation.fence(), false);
  assert.ok(accounts.staleLocks().some(lock => lock.name === 'runtime-100'));
  const reopening = accounts.open('100', owner);
  // Queue cleanup first, then let its bounded retry run before reopening.
  rmSync(registry);
  await cleanup;
  const reopened = await reopening;
  assert.equal(reopened.fence(), true);
  await reopened.close();
});


test('dedicated token replacement preserves saved pause and exact-owner policy without rewriting its inbox', async t => {
  const { dir, root, accounts } = fixture(t);
  await accounts.importToken(token);
  const sessionFile = join(dir, 'session.jsonl');
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: owner.sessionId }) + '\n');
  const saved = { ...owner, sessionFile };
  accounts.reserve('100', saved);
  const binding = accounts.bindingSnapshot('100');
  const policy = { ...binding.configuration.policy, writesEnabled: false,
    uploadGrant: { scope: 'assignment' as const, assignmentId: saved.assignmentId } };
  // Existing assignment-scoped grants can come from the legacy migration.
  const configuration = { revision: binding.configuration.revision, policy };
  new BotRegistry(dir, 'telegram', id => id === '100').write('config-100', configuration, true);
  const inbox = new Inbox(dir, saved.sessionId, sessionFile);
  await inbox.saveState({ version: 6, sessionId: saved.sessionId, sessionFile, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: false, activatedAt: new Date().toISOString(), policyRevision: configuration.revision,
      config: projectTelegramConfig(configuration, saved.assignmentId) } });
  const stateBefore = await inbox.peekState();
  const scope = await accounts.tokenSnapshot('100');
  assert.equal(scope.paused, 1);
  assert.equal(scope.eligible, 1);
  assert.equal((await accounts.replaceToken(scope, '100:fixture_new')).pending, false);
  const fresh = accounts.bindingSnapshot('100');
  assert.equal(fresh.reservation?.sessionFile, sessionFile);
  assert.notEqual(fresh.reservation?.assignmentId, saved.assignmentId);
  assert.notEqual(fresh.generation, binding.generation);
  assert.deepEqual(fresh.tokenActivation?.source, saved);
  assert.equal(fresh.tokenActivation?.paused, true);
  assert.equal(fresh.configuration.policy.writesEnabled, false);
  assert.equal(fresh.configuration.policy.assignmentFenced, true);
  assert.equal(fresh.configuration.policy.uploadGrant, undefined);
  assert.equal(accounts.retired('100', saved.assignmentId), true);
  await assert.rejects(accounts.open('100', saved), /moved or disconnected/);
  assert.deepEqual(await inbox.peekState(), stateBefore);
  assert.equal(JSON.parse(readFileSync(join(root, 'account-100'), 'utf8')).token, '100:fixture_new');
  const second = await accounts.tokenSnapshot('100');
  assert.equal(second.paused, 1);
  assert.equal(second.eligible, 1);
  await accounts.replaceToken(second, '100:fixture_next');
  const newest = accounts.bindingSnapshot('100');
  assert.equal(newest.tokenActivation?.source.assignmentId, fresh.reservation?.assignmentId);
  assert.equal(newest.tokenActivation?.projectionAssignmentId, saved.assignmentId);
  assert.deepEqual(await inbox.peekState(), stateBefore);
});

test('only the exact legacy owner seeds policy; interrupted initialization resumes without reimport', async t => {
  const { dir, root, accounts } = await reserved(t);
  const credential = join(root, 'account-100');
  const file = join(root, 'config-100');
  const legacy = JSON.parse(readFileSync(credential, 'utf8'));
  delete legacy.policyInitialized;
  delete legacy.avatarSetupPending;
  writeFileSync(credential, JSON.stringify(legacy));
  rmSync(file);
  const inbox = new Inbox(dir, owner.sessionId, undefined);
  const config = { assignmentId: otherOwner.assignmentId, botId: '100', writesEnabled: false, uploadsEnabled: true as const, senders: {}, chats: {} };
  const state = { version: 6 as const, sessionId: owner.sessionId, messages: {}, replies: {}, reactionTargets: {},
    telegram: { active: false as const, config } };
  await inbox.saveState(state);
  await assert.rejects(accounts.previewBinding('100'), /original Telegram assignment/);
  config.assignmentId = owner.assignmentId;
  await inbox.saveState({ ...state, telegram: { ...state.telegram, policyRevision: owner.assignmentId } });
  await assert.rejects(accounts.previewBinding('100'), /original Telegram assignment/);
  // The old runtime persisted the first transcript before reopening the reservation.
  const sessionFile = join(dir, 'session.jsonl');
  const persisted = new Inbox(dir, owner.sessionId, sessionFile);
  await persisted.saveState(state);
  await assert.rejects(accounts.previewBinding('100'), /different Pi session/);
  const coordinator = new SessionCoordinator({} as SessionCoordinator['pi'], () => dir, () => new Github(dir));
  const ctx = { sessionManager: { getSessionId: () => owner.sessionId, getSessionFile: () => sessionFile },
    ui: { setStatus() {}, notify() {} } } as unknown as SessionRuntime['ctx'];
  const competing = await persisted.claimWriter();
  try {
    await coordinator.start(ctx);
    assert.ok(coordinator.current?.writerBusy);
    assert.deepEqual(accounts.reservation('100'), owner);
  } finally { await competing.close(); }
  await coordinator.start(ctx);
  await coordinator.shutdown(ctx);
  assert.deepEqual(accounts.reservation('100'), { ...owner, sessionFile });
  const { configuration } = accounts.bindingSnapshot('100');
  assert.equal((await persisted.peekState())?.telegram?.policyRevision, configuration.revision);
  assert.deepEqual(projectTelegramConfig(configuration, owner.assignmentId), config);
  assert.equal(projectTelegramConfig(configuration, otherOwner.assignmentId).uploadsEnabled, undefined);
  assert.equal(JSON.parse(readFileSync(credential, 'utf8')).policyInitialized, true);
  writeFileSync(credential, JSON.stringify(legacy)); // durable config, interrupted marker
  config.writesEnabled = true;
  await persisted.saveState(state);
  assert.deepEqual((await accounts.previewBinding('100')).configuration, configuration);
  rmSync(file);
  await assert.rejects(accounts.previewBinding('100'), /storage/);
  await assert.rejects(accounts.importToken(token, { replaceBotId: '100' }), /storage/);
});

test('configuration is protected, validated and retained across token replacement but not re-registration', async t => {
  const { accounts, root } = fixture(t);
  await accounts.importToken(token);
  const file = join(root, 'config-100');
  const snapshot = accounts.bindingSnapshot('100');
  const { configuration: initial } = snapshot;
  assert.deepEqual(initial.policy, { botId: '100', writesEnabled: true, senders: {}, chats: {} });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /token|fixture_agent/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const fields of [{ extra: true }, { assignmentId: owner.assignmentId }, { uploadsEnabled: true },
    { uploadGrant: { scope: 'profile', assignmentId: owner.assignmentId } }, { uploadGrant: { scope: 'assignment' } }]) {
    assert.equal(validTelegramBotConfiguration({ ...initial, policy: { ...initial.policy, ...fields } }), false);
  }
  assert.equal(validTelegramBotConfiguration({ ...initial, revision: 'invalid' }), false);
  writeFileSync(file, JSON.stringify({ ...initial, policy: { ...initial.policy, botId: '101' } }));
  await assert.rejects(accounts.previewBinding('100'), /storage/);
  const senders = Object.fromEntries(Array.from({ length: 2200 }, (_, i) => [i + 101, '2026-01-01T00:00:00.000Z']));
  writeFileSync(file, JSON.stringify({ ...initial, policy: { ...initial.policy, senders } }));
  assert.ok(statSync(file).size > 65536);
  assert.deepEqual(accounts.bindingSnapshot('100').configuration.policy.senders, senders);
  writeFileSync(file, JSON.stringify(initial));
  await assert.rejects(accounts.saveUnassigned('100', snapshot, { ...initial.policy, senders }), /before granting/);
  const changed = await accounts.saveUnassigned('100', snapshot, { ...initial.policy, writesEnabled: false, uploadGrant: { scope: 'profile' } });
  assert.notEqual(changed.revision, initial.revision);
  assert.equal(projectTelegramConfig(changed, owner.assignmentId).uploadsEnabled, true);
  await assert.rejects(accounts.claimBinding('100', owner, snapshot), /settings changed/);
  await assert.rejects(accounts.saveUnassigned('100', snapshot, initial.policy), /settings changed/);
  await assert.rejects(accounts.saveUnassigned('100', accounts.bindingSnapshot('100'), initial.policy), /before enabling/);
  await accounts.importToken('100:fixture_rotated', { replaceBotId: '100' });
  assert.deepEqual(accounts.bindingSnapshot('100').configuration, changed);
  accounts.remove('100');
  assert.throws(() => statSync(file), { code: 'ENOENT' });
  writeFileSync(file, JSON.stringify(changed), { mode: 0o600 }); // interrupted deletion
  await accounts.importToken(token);
  assert.deepEqual(accounts.bindingSnapshot('100').configuration.policy, { ...initial.policy, assignmentFenced: true });
});

test('assigned policy writes require current scoped authority, preserving revision for metadata only', async t => {
  const { accounts, dir } = fixture(t);
  await accounts.importToken(token);
  const snapshot = accounts.bindingSnapshot('100');
  const claim = await accounts.claimBinding('100', owner, snapshot);
  const { policy, revision } = claim.configuration;
  await assert.rejects(accounts.saveUnassigned('100', snapshot, policy), /assignment changed/);
  const escaped = await new TelegramAccounts(dir).withAuthority(claim, authority => {
    const observed = authority.save(revision, { ...policy, metadata: { chats: {}, senders: {} } });
    assert.equal(observed.revision, revision);
    assert.deepEqual(authority.read(), observed);
    const changed = authority.save(revision, { ...policy, writesEnabled: false });
    assert.notEqual(changed.revision, revision);
    assert.throws(() => authority.save(revision, policy), /settings changed/);
    assert.equal(authority.save(changed.revision, changed.policy).revision, changed.revision);
    return authority;
  });
  assert.throws(() => escaped.read(), /lost local authority/);
  await claim.close();
});

test('moves fence stale assignments across A → B → A and protect the displaced session’s new bot', async t => {
  const { accounts } = await reserved(t);
  const previousLock = await accounts.lockBinding('100', owner);
  const stale = accounts.bindingSnapshot('100');
  await previousLock.close();
  const held = await accounts.lockBinding('100', owner);
  await assert.rejects(accounts.claimBinding('100', otherOwner, stale), /operation changed/);
  const b = await accounts.claimBinding('100', otherOwner, accounts.bindingSnapshot('100'));
  assert.ok(b.owner.assignmentId);
  assert.equal(held.fence(), false);
  await held.close();
  assert.equal(b.fence(), true);
  await assert.rejects(accounts.lockBinding('100', owner), /moved or disconnected/);
  const bSnapshot = accounts.bindingSnapshot('100');
  const a = await accounts.claimBinding('100', owner, bSnapshot);
  assert.notEqual(a.owner.assignmentId, b.owner.assignmentId);
  assert.equal(b.fence(), false);
  await b.close();
  assert.equal(a.fence(), true);
  await a.close();
  await assert.rejects(accounts.lockBinding('100', owner), /moved or disconnected/);
  await assert.rejects(accounts.lockBinding('100', b.owner), /moved or disconnected/);
  await assert.rejects(accounts.claimBinding('100', otherOwner, stale), /assignment changed/);
  const reopened = await accounts.lockBinding('100', a.owner);
  assert.ok(reopened.fence());
  await reopened.close();

  await accounts.importToken('101:fixture_agent');
  const current = await accounts.claimBinding('101', otherOwner, accounts.bindingSnapshot('101'));
  await current.close();
  await assert.rejects(accounts.detachMoved('100', b.owner, async () => assert.fail('must not erase current assignment')), /assignment changed/);
  await assert.rejects(accounts.claimBinding('100', otherOwner, accounts.bindingSnapshot('100')), /another bot assignment/);
  assert.deepEqual(accounts.reservation('100'), a.owner);
});

test('reassignment serializes against an old authority-dependent commit', async t => {
  const { accounts, dir, fetcher } = await reserved(t);
  const other = new TelegramAccounts(dir, fetcher);
  const operation = await accounts.open('100', owner);
  const snapshot = other.bindingSnapshot('100');
  let release!: () => void;
  let enter!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let committed = false;
  const work = accounts.withAuthority(operation, async () => {
    enter();
    await held;
    assert.equal(operation.fence(), true);
    committed = true;
  });
  await entered;
  const moving = other.claimBinding('100', otherOwner, snapshot);
  release();
  await work;
  const replacement = await moving;
  assert.equal(committed, true);
  assert.equal(operation.fence(), false);
  await assert.rejects(accounts.withAuthority(operation, () => assert.fail('revoked operation committed')), /lost local authority/);
  await assert.rejects(operation.client.getMe(), { kind: 'conflict' });
  await operation.close();
  assert.equal(replacement.fence(), true);
  await replacement.close();
});

test('replacement validates both assignments before fencing either live receiver', async t => {
  const { accounts, calls } = fixture(t);
  await accounts.importToken(token);
  await accounts.importToken('101:fixture_agent');
  accounts.reserve('100', owner);
  accounts.reserve('101', otherOwner);
  const first = await accounts.open('100', owner);
  const second = await accounts.open('101', otherOwner);
  const snapshot = accounts.bindingSnapshot('101');
  const replace = { botId: '100', owner, generation: accounts.bindingSnapshot('100').generation,
    revision: accounts.bindingSnapshot('100').configuration.revision };
  const transition = { replace, validate: async () => {} };
  calls.length = 0;
  await accounts.preflight('101', snapshot, new AbortController().signal);
  assert.deepEqual(calls, ['getMe', 'getWebhookInfo']);
  await assert.rejects(accounts.claimBinding('101', owner, snapshot, undefined, undefined, {
    ...transition, replace: { ...replace, owner: { ...owner, assignmentId: otherOwner.assignmentId } },
  }), /Current bot changed/);
  await assert.rejects(accounts.claimBinding('101', owner, { ...snapshot, generation: replace.generation },
    undefined, undefined, transition), /registration changed/);
  await assert.rejects(accounts.claimBinding('101', owner, snapshot, undefined, undefined, {
    replace, validate: async () => { throw new Error('stale session'); },
  }), /stale session/);
  await assert.rejects(accounts.claimBinding('101', owner, { ...snapshot, configuration: { ...snapshot.configuration, revision: replace.revision } },
    undefined, undefined, transition), /settings changed/);
  const cancellation = new AbortController();
  await assert.rejects(accounts.claimBinding('101', owner, snapshot, cancellation.signal, undefined, {
    replace, validate: async () => cancellation.abort(),
  }), { name: 'AbortError' });
  assert.ok(first.fence() && second.fence());
  const claim = await accounts.claimBinding('101', owner, snapshot, undefined, undefined, transition);
  assert.equal(first.fence(), false);
  assert.equal(second.fence(), false);
  await Promise.all([first.close(), second.close()]);
  assert.equal(claim.fence(), true);
  assert.equal(accounts.reservation('100'), undefined);
  assert.deepEqual(accounts.reservation('101'), claim.owner);
  await claim.close();
});

test('profile disconnect retires the exact dedicated owner without touching the runtime lock or registration', async t => {
  const { dir, accounts } = await reserved(t);
  const admin = new TelegramAccounts(dir, async () => assert.fail('disconnect must stay offline'));
  const exact = { ...owner, sessionFile: join(dir, 'saved.jsonl') };
  accounts.reserve('100', exact);
  const observed = admin.dedicatedSession('100')!;
  const lock = await accounts.lockBinding('100', exact);
  await assert.rejects(admin.disconnectDedicated('100', observed, () => false));
  assert.ok(lock.fence());
  await admin.disconnectDedicated('100', observed, () => true);
  assert.equal(lock.fence(), false);
  assert.ok(accounts.staleLocks().some(entry => entry.name === 'runtime-100'));
  assert.equal(accounts.retired('100', owner.assignmentId), true);
  assert.equal(accounts.reservation('100'), undefined);
  assert.equal(accounts.list()[0].botId, '100');
  await lock.close();
  assert.throws(() => accounts.reserve('100', owner), /removed/);
  assert.throws(() => accounts.bindingSnapshot('100'), /finish disconnecting/);
  assert.ok((await accounts.previewBinding('100')).configuration.policy.assignmentFenced);
  accounts.reserve('100', otherOwner);
  await assert.rejects(admin.disconnectDedicated('100', observed, () => true));
  assert.deepEqual(accounts.reservation('100'), otherOwner);
});

test('removal rejects stale scope and cancellation, and revokes an active operation without stealing its lock', async t => {
  const f = fixture(t);
  await f.accounts.importToken(token);
  const old = f.accounts.removalSnapshot('100');
  await f.accounts.importToken('100:fixture_rotated', { replaceBotId: '100' });
  await assert.rejects(f.accounts.retireRegistration('100', old), /changed/);
  f.accounts.reserve('100', owner);
  const observed = f.accounts.removalSnapshot('100');
  f.accounts.unreserve('100', owner);
  f.accounts.reserve('100', otherOwner);
  await assert.rejects(f.accounts.retireRegistration('100', observed), /changed/);
  const current = f.accounts.removalSnapshot('100');
  await assert.rejects(f.accounts.retireRegistration('100', current, AbortSignal.abort()), /abort/);
  assert.deepEqual(f.accounts.reservation('100'), otherOwner);
  const lock = await f.accounts.lockBinding('100', otherOwner);
  await f.accounts.retireRegistration('100', current);
  assert.equal(lock.fence(), false);
  assert.ok(f.accounts.staleLocks().some(l => l.name === 'runtime-100'));
  await lock.close();
  assert.equal(f.accounts.reservation('100'), undefined);
  assert.deepEqual(f.accounts.list(), []);
});

test('the first durable removal write alone revokes authority even with the original owner still on disk', async t => {
  const f = await reserved(t);
  const local = new TelegramAccounts(f.dir, async () => assert.fail('removal must stay offline'));
  const operation = await f.accounts.lockBinding('100', owner);
  const write = BotRegistry.prototype.write;
  const fail = t.mock.method(BotRegistry.prototype, 'write', function (this: BotRegistry, name: string, value: object, replace?: boolean) {
    write.call(this, name, value, replace);
    if (name === 'account-100') throw new Error('interrupted');
  });
  await assert.rejects(local.retireRegistration('100', local.removalSnapshot('100')), /interrupted/);
  fail.mock.restore();
  assert.deepEqual(local.reservation('100'), owner);
  assert.equal(operation.fence(), false);
  assert.ok(local.retired('100', owner.assignmentId));
  assert.throws(() => local.bindingSnapshot('100'), /finish local removal/);
  assert.deepEqual(f.accounts.list(), []);
  assert.equal(local.reservation('100'), undefined);
  await operation.close();
});

test('interrupted assignment removal needs no credential', async t => {
  const f = await reserved(t);
  rmSync(join(f.root, 'account-100'));
  const incomplete = f.accounts.removalSnapshot('100');
  await f.accounts.retireRegistration('100', incomplete);
  assert.equal(f.accounts.reservation('100'), undefined);
  assert.deepEqual(f.accounts.list(), []);
});
