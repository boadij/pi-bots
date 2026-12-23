import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import {
  BotRegistry, BotOwnershipError, matchesBotOwner, nonce, ownerOf, sameBinding, storageError,
  type BotOwner, type BotLockInfo,
} from '../core/bot-ownership.ts';
import { ConfigError, object, onlyKeys, samePersistedValue } from '../core/model.ts';
import {
  classifySlackSender, isSlackAccount, isSlackAccountKey, isSlackBotId, isSlackChannelId, isSlackConfig,
  isSlackPolicy, isSlackTeamId, isSlackUserId, slackAccountKey, isSlackEventId, isSlackTs,
  type SlackAccount, type SlackConfig, type SlackIdentity, type SlackPolicy,
} from './model.ts';
import { downloadSlackFile } from './content.ts';
import { SlackClient, SlackError, type SlackAuthority } from './slack.ts';

export type SlackOwner = BotOwner;
export type SlackSnapshot = SlackAccount & {
  generation: string;
  reservation?: SlackOwner;
  lock?: BotLockInfo;
  configuration: { revision: string; policy?: SlackPolicy };
};
export type SlackOperation = {
  identity: SlackAccount;
  bot: SlackClient;
  app: SlackClient;
  download(input: Parameters<typeof downloadSlackFile>[2], maxBytes: number, authority: SlackAuthority): ReturnType<typeof downloadSlackFile>;
  enroll(channelId: string, authority: SlackAuthority, apply: (config: SlackConfig) => Promise<void>): Promise<void>;
  fence(): boolean;
  close(): Promise<void>;
};

const changed = () => new BotOwnershipError('Slack registration, settings or assignment changed. Select the bot again.');
const invalid = () => new Error('Slack did not verify matching workspace, bot and application identities.');
function identity({ teamId, appId, botId, userId }: SlackIdentity) { return { teamId, appId, botId, userId }; }
function account(value: SlackAccount) { return { ...identity(value), name: value.name }; }
function token(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && value.startsWith(prefix) && value.length > prefix.length && /^[!-~]{1,4096}$/.test(value);
}

export function slackConfig(snapshot: SlackSnapshot): SlackConfig {
  const { generation, configuration, reservation } = snapshot;
  const config = { ...configuration.policy, ...identity(snapshot), assignmentId: reservation?.assignmentId,
    credentialGeneration: generation, policyRevision: configuration.revision };
  if (!isSlackConfig(config)) throw changed();
  return config;
}

async function verifyBot(client: SlackClient, authority: SlackAuthority, expected?: SlackIdentity): Promise<SlackAccount> {
  const auth = await client.request('auth.test', authority);
  const { team_id: teamId, bot_id: botId, user_id: userId } = auth;
  if (!isSlackTeamId(teamId) || !isSlackBotId(botId) || !isSlackUserId(userId) || auth.is_enterprise_install) throw invalid();
  const { bot } = await client.request('bots.info', { ...authority, body: { bot: botId } });
  authority.fence();
  if (!object(bot) || bot.id !== botId || bot.user_id !== userId || bot.deleted !== false ||
    (bot.team_id !== undefined && bot.team_id !== teamId) || (auth.app_id !== undefined && bot.app_id !== auth.app_id)) throw invalid();
  const result = { teamId, botId, userId, appId: bot.app_id, name: bot.name };
  if (!isSlackAccount(result) || result.name.length > 256 ||
    (expected && !samePersistedValue(identity(result), identity(expected)))) throw invalid();
  return result;
}

export async function verifySlackSender(bot: SlackClient, account: SlackIdentity, event: unknown, authority: SlackAuthority) {
  authority.fence();
  const peer = classifySlackSender(event, account);
  if (peer || !object(event) || !isSlackUserId(event.user) || event.user === account.userId) return peer;
  const { user } = await bot.request('users.info', { ...authority, body: { user: event.user } });
  authority.fence();
  return classifySlackSender(event, account, user);
}

function localConversation(c: unknown, teamId: string) {
  if (object(c) && isSlackChannelId(c.id) && c.is_archived === false && !c.is_mpim && !c.is_shared && !c.is_ext_shared &&
    !c.is_org_shared && !c.is_pending_ext_shared && (c.context_team_id === undefined || c.context_team_id === teamId) &&
    (c.team_id === undefined || c.team_id === teamId)) return c;
}

function channelChoice(value: unknown, teamId: string) {
  const c = localConversation(value, teamId);
  if (!c || !isSlackChannelId(c.id) || c.id.startsWith('D') || c.is_shared !== false || c.is_im !== false || c.is_mpim !== false ||
    typeof c.is_member !== 'boolean' || typeof c.is_private !== 'boolean' || typeof c.name !== 'string' || !c.name.trim() ||
    (c.is_private ? !c.is_member || (c.is_channel !== true && c.is_group !== true) :
      !c.id.startsWith('C') || c.is_channel !== true || c.is_group)) return;
  return { id: c.id, name: c.name, private: c.is_private, join: !c.is_member };
}

export async function verifyPublicInvitation(bot: SlackClient, config: SlackConfig, channelId: string, authority: SlackAuthority) {
  const sender = await verifySlackSender(bot, config, { user: config.operatorId }, authority);
  if (!sender || sender.senderBot) return false;
  const { channel } = await bot.request('conversations.info', { ...authority, body: { channel: channelId } });
  authority.fence();
  const choice = channelChoice(channel, config.teamId);
  return choice?.id === channelId && !choice.private && !choice.join;
}

export async function verifySlackAccess(bot: SlackClient, config: SlackIdentity & { operatorId: string }, channelId: string,
  authority: SlackAuthority): Promise<boolean> {
  if (!isSlackChannelId(channelId)) return false;
  const { channel: c } = await bot.request('conversations.info', { ...authority, body: { channel: channelId } });
  authority.fence();
  if (!object(c) || c.id !== channelId || !localConversation(c, config.teamId)) return false;
  if (channelId.startsWith('D')) return c.is_im === true && !c.is_user_deleted && c.user === config.operatorId &&
    isSlackUserId(c.user) && c.user !== config.userId;
  return c.is_member === true && c.is_shared === false && c.is_im === false && c.is_mpim === false &&
    (c.is_channel === true || c.is_group === true);
}

export class SlackAccounts {
  readonly #store: BotRegistry;

  constructor(agentDir: string) {
    this.#store = new BotRegistry(agentDir, 'slack', isSlackAccountKey);
  }

  #credential(key: string) {
    if (!isSlackAccountKey(key)) throw storageError();
    const value = this.#store.read('account-' + key);
    if (!value) return;
    const { botToken, appToken, generation, ...details } = value;
    if (!isSlackAccount(details) || slackAccountKey(details) !== key || !nonce(generation) ||
      !token(botToken, 'xoxb-') || !token(appToken, 'xapp-')) throw storageError();
    return { ...details, generation, botToken, appToken };
  }

  list(): SlackAccount[] {
    this.#store.ensure();
    return readdirSync(this.#store.root).filter(name => name.startsWith('account-')).sort().flatMap(name => {
      const credential = this.#credential(name.slice(8));
      return credential ? [account(credential)] : [];
    });
  }

  reservation(key: string, options?: { readOnly?: boolean }) { return this.#store.reservation(key, options); }
  reservations() { return this.#store.reservations(); }
  staleLocks(readOnly = false) { return this.#store.staleLocks(readOnly); }
  recoverLock(lock: BotLockInfo, owner?: SlackOwner) { this.#store.recoverLock(lock, owner); }

  bindingSnapshot(key: string): SlackSnapshot {
    this.#store.ensure();
    const credential = this.#credential(key);
    if (!credential) throw changed();
    const value = this.#store.read('config-' + key, true);
    const reservation = this.reservation(key);
    if (!value || !onlyKeys(value, 'key', 'revision', 'policy') || value.key !== key || !nonce(value.revision) ||
      (value.policy !== undefined && !isSlackPolicy(value.policy)) || (reservation && !value.policy)) throw storageError();
    const snapshot = { ...account(credential), generation: credential.generation, reservation, lock: this.#store.lockInfo('runtime-' + key),
      configuration: { revision: value.revision, policy: value.policy } };
    if (reservation) slackConfig(snapshot);
    return snapshot;
  }

  #current(snapshot: SlackSnapshot) {
    const current = this.bindingSnapshot(slackAccountKey(snapshot));
    if (!samePersistedValue(identity(current), identity(snapshot)) || !sameBinding(current, snapshot) ||
      !samePersistedValue(current.configuration, snapshot.configuration)) throw changed();
    return current;
  }

  async importTokens(botToken: string, appToken: string, options: {
    expected?: Pick<SlackIdentity, 'teamId' | 'appId'>; replace?: SlackSnapshot; signal?: AbortSignal; fence?: () => void;
  } = {}) {
    botToken = botToken.trim();
    appToken = appToken.trim();
    if (!token(botToken, 'xoxb-') || !token(appToken, 'xapp-')) throw new Error('Invalid Slack bot or app token format.');
    const { replace, expected } = structuredClone({ replace: options.replace, expected: options.expected });
    const signal = options.signal ?? new AbortController().signal;
    const check = () => { signal.throwIfAborted(); options.fence?.(); };
    check();
    const verified = await verifyBot(new SlackClient(botToken), { signal, fence: check }, replace);
    const key = slackAccountKey(verified);
    if (expected && slackAccountKey(expected) !== key) throw invalid();
    const available = () => {
      check();
      if (replace) this.#current(replace);
      else if (this.#credential(key) || this.reservation(key)) throw new Error('Slack bot already registered. Select it to replace tokens.');
    };
    // Avoid competing with this profile's receiver during the verification hello.
    const lock = await this.#store.mutateRuntime(() => {
      available();
      return this.#store.operationLock('runtime-' + key);
    }, signal);
    try {
      const fence = () => { check(); if (!lock.fence()) throw changed(); };
      const socket = await new SlackClient(appToken, key).socket({ signal, fence, appId: verified.appId, dispatch() {}, failed() {} });
      await socket.stop();
      return await this.#store.mutateRuntime(() => {
        available();
        fence();
        if (!replace) this.#store.write('config-' + key, { key, revision: randomUUID() }, true);
        this.#store.write('account-' + key, { ...verified, botToken, appToken, generation: randomUUID() }, !!replace);
        return verified;
      }, signal);
    } finally { await lock.close(); }
  }

  #clients(snapshot: SlackSnapshot, signal = new AbortController().signal, held?: () => boolean) {
    snapshot = structuredClone(snapshot);
    const key = slackAccountKey(snapshot);
    this.#store.ensure();
    const credential = this.#credential(key);
    if (!credential) throw changed();
    const fence = () => {
      signal.throwIfAborted();
      if (held && !held()) throw changed();
      this.#current(snapshot);
      const current = this.#credential(key);
      if (!current || !samePersistedValue(current, credential)) throw changed();
    };
    fence();
    const bot = new SlackClient(credential.botToken, key);
    const download: SlackOperation['download'] = async (input, maxBytes, caller) => {
      const combined = AbortSignal.any([signal, caller.signal]);
      const check = () => { combined.throwIfAborted(); caller.fence(); fence(); };
      check();
      const result = await downloadSlackFile(bot, credential.botToken, input, maxBytes, { signal: combined, fence: check });
      check();
      return result;
    };
    return { snapshot, bot, app: new SlackClient(credential.appToken, key), authority: { signal, fence }, download };
  }

  connect(snapshot: SlackSnapshot, signal?: AbortSignal) {
    const { bot, authority } = this.#clients(snapshot, signal);
    return { bot, authority };
  }

  inspect(snapshot: SlackSnapshot, signal?: AbortSignal) {
    const { bot, authority } = this.connect(snapshot, signal);
    return verifyBot(bot, authority, snapshot);
  }

  /** A verified operator candidate, never a grant until explicitly confirmed and claimed. */
  async pair(snapshot: SlackSnapshot, operator: string | ((challenge: string) => void), signal?: AbortSignal): Promise<SlackPolicy> {
    snapshot = structuredClone(snapshot);
    const timeout = AbortSignal.timeout(300_000);
    const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const lock = await this.#store.mutateRuntime(() => {
      this.#current(snapshot);
      return this.#store.operationLock('runtime-' + slackAccountKey(snapshot));
    }, cancel);
    try {
      const { bot, app, authority } = this.#clients(snapshot, cancel, lock.fence);
      await verifyBot(bot, authority, snapshot);
      let operatorId: string, channelId: unknown;
      if (typeof operator === 'string') {
        operatorId = operator;
        if (!await verifySlackSender(bot, snapshot, { user: operator }, authority)) throw invalid();
        const { channel } = await bot.request('conversations.open', { ...authority, body: { users: operator } });
        if (!object(channel)) throw invalid();
        channelId = channel.id;
      } else {
        const code = randomUUID();
        type Candidate = { user: string; channel: string } | undefined;
        let complete!: (result: Candidate) => void;
        const candidate = new Promise<Candidate>(resolve => { complete = resolve; });
        const failed = () => complete(undefined);
        const socket = await app.socket({ ...authority, appId: snapshot.appId, failed,
          async dispatch({ type, body, ack }) {
            const event = body.event;
            if (type !== 'events_api' || body.type !== 'event_callback' || body.team_id !== snapshot.teamId ||
              body.api_app_id !== snapshot.appId || !isSlackEventId(body.event_id) || !object(event) || event.type !== 'message' ||
              event.channel_type !== 'im' || !isSlackChannelId(event.channel) || !event.channel.startsWith('D') ||
              event.text !== code || event.subtype !== undefined || !isSlackTs(event.ts) || !isSlackUserId(event.user)) return;
            const sender = await verifySlackSender(bot, snapshot, event, authority);
            if (!sender || sender.senderBot) return;
            await ack();
            complete({ user: sender.senderId, channel: event.channel });
          },
        });
        try {
          cancel.addEventListener('abort', failed, { once: true });
          authority.fence();
          operator(code);
          const result = await candidate;
          authority.fence();
          if (!result) throw new Error('Slack pairing interrupted. Try again.');
          operatorId = result.user;
          channelId = result.channel;
        } finally {
          cancel.removeEventListener('abort', failed);
          await socket.stop();
        }
      }
      if (!isSlackChannelId(channelId) || !channelId.startsWith('D') ||
        !await verifySlackAccess(bot, { ...snapshot, operatorId }, channelId, authority)) throw invalid();
      return { operatorId, senderIds: [], channels: [{ channelId, mode: 'addressed' }],
        writesEnabled: true, uploadsEnabled: false, activityEnabled: false };
    } finally { await lock.close(); }
  }

  async listChannels(snapshot: SlackSnapshot, cursor: string, signal: AbortSignal) {
    const policy = snapshot.configuration.policy;
    if (!snapshot.reservation || !policy) throw changed();
    const includeDm = !policy.channels.some(c => c.channelId.startsWith('D'));
    const { bot, authority } = this.connect(snapshot, signal);
    await verifyBot(bot, authority, snapshot);
    const page = await bot.request('conversations.list', { ...authority, body: {
      types: 'public_channel,private_channel' + (includeDm ? ',im' : ''), exclude_archived: true, limit: 100, cursor: cursor || undefined,
    } });
    authority.fence();
    const next = object(page.response_metadata) ? page.response_metadata.next_cursor : undefined;
    if (!Array.isArray(page.channels) || (next !== undefined && typeof next !== 'string')) throw invalid();
    const channels = page.channels.map(c => {
      if (includeDm && object(c) && isSlackChannelId(c.id) && c.id.startsWith('D') && c.is_im === true &&
        c.user === policy.operatorId && !c.is_user_deleted && localConversation(c, snapshot.teamId)) {
        return { id: c.id, name: 'Operator DM', private: true, join: false };
      }
      return channelChoice(c, snapshot.teamId);
    }).filter(c => c !== undefined);
    return { channels, next };
  }

  async joinPublic(snapshot: SlackSnapshot, channelId: string, signal: AbortSignal, current: () => boolean) {
    const policy = snapshot.configuration.policy;
    if (!snapshot.reservation || !policy || !isSlackChannelId(channelId) || !channelId.startsWith('C')) throw changed();
    // A live receiver already owns the operation lock. Otherwise take it for this mutation only.
    const lock = snapshot.lock ? undefined : await this.withAuthority(snapshot,
      () => this.#store.operationLock('runtime-' + slackAccountKey(snapshot)), signal);
    try {
      const { bot, authority } = this.#clients(snapshot, signal, () => current() && (!lock || lock.fence()));
      await verifyBot(bot, authority, snapshot);
      const options = { ...authority, body: { channel: channelId } };
      const before = channelChoice((await bot.request('conversations.info', options)).channel, snapshot.teamId);
      authority.fence();
      if (!before || before.id !== channelId || before.private) throw invalid();
      if (before.join) {
        try {
          const { channel } = await bot.request('conversations.join', options);
          authority.fence();
          const joined = channelChoice(channel, snapshot.teamId);
          if (!joined || joined.id !== channelId || joined.private || joined.join) throw invalid();
        } catch (error) {
          if (error instanceof SlackError && error.code === 'missing_scope') {
            throw new ConfigError('Invite the bot in Slack, or add channels:join to Bot Token Scopes and reinstall the app. Then select the channel again.');
          }
          throw error;
        }
        // savePolicy already verifies new grants, but unchanged grants can be rejoined too.
        if (policy.channels.some(c => c.channelId === channelId) &&
          !await verifySlackAccess(bot, { ...snapshot, operatorId: policy.operatorId }, channelId, authority)) throw invalid();
      }
    } finally { await lock?.close(); }
  }

  async #validate(snapshot: SlackSnapshot, policy: SlackPolicy, signal?: AbortSignal) {
    if (!isSlackPolicy(policy) || policy.operatorId === snapshot.userId || policy.senderIds.includes(snapshot.userId)) throw storageError();
    const previous = snapshot.configuration.policy;
    const { bot, authority } = this.connect(snapshot, signal);
    for (const user of [policy.operatorId, ...policy.senderIds]) {
      if (previous && (previous.operatorId === user || previous.senderIds.includes(user))) continue;
      if (!await verifySlackSender(bot, snapshot, { user }, authority)) throw new Error('Cannot verify Slack user.');
    }
    for (const { channelId, mode } of policy.channels) {
      if (previous?.operatorId === policy.operatorId && previous.channels.some(c => c.channelId === channelId &&
        (c.mode === mode || mode === 'addressed'))) continue;
      if (!await verifySlackAccess(bot, { ...snapshot, operatorId: policy.operatorId }, channelId, authority)) {
        throw new Error('Cannot verify Slack conversation access.');
      }
    }
  }

  #save(current: SlackSnapshot, policy: SlackPolicy) {
    const key = slackAccountKey(current);
    if (current.configuration.policy && samePersistedValue(current.configuration.policy, policy)) return current.configuration;
    const configuration = { revision: randomUUID(), policy };
    this.#store.write('config-' + key, { key, ...configuration }, true);
    return configuration;
  }

  async claimBinding(snapshot: SlackSnapshot, destination: Omit<SlackOwner, 'assignmentId'>, policy: SlackPolicy,
    signal?: AbortSignal, replace?: SlackSnapshot, assignmentId?: string) {
    snapshot = structuredClone(snapshot);
    replace = structuredClone(replace);
    policy = structuredClone(policy);
    await this.#validate(snapshot, policy, signal);
    const next = ownerOf({ ...destination, assignmentId: assignmentId ?? randomUUID() });
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      const key = slackAccountKey(current);
      if (replace) {
        const previous = this.#current(replace);
        if (slackAccountKey(previous) === key || previous.reservation?.sessionId !== next.sessionId ||
          previous.reservation.sessionFile !== next.sessionFile || previous.lock || current.reservation?.sessionId === next.sessionId) throw changed();
      }
      const commit = this.#store.prepareClaim(key, next, snapshot, replace && slackAccountKey(replace));
      // An expanded policy must never become visible to the displaced receiver.
      if (!current.reservation) this.#save(current, policy);
      commit();
      if (current.reservation) this.#save(current, policy);
      return this.bindingSnapshot(key);
    }, signal);
  }

  /** The session writer verified its durable assignment and stopped the file-less operation. */
  async bindSessionFile(snapshot: SlackSnapshot, owner: SlackOwner & { sessionFile: string }, signal?: AbortSignal) {
    const expected = ownerOf(owner);
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (!expected.sessionFile || current.lock || !matchesBotOwner(current.reservation, expected)) throw changed();
      if (!current.reservation?.sessionFile) this.#store.write('owner-' + slackAccountKey(current), expected, true);
      return { ...current, reservation: expected };
    }, signal);
  }

  async savePolicy(snapshot: SlackSnapshot, policy: SlackPolicy, signal?: AbortSignal) {
    snapshot = structuredClone(snapshot);
    policy = structuredClone(policy);
    await this.#validate(snapshot, policy, signal);
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (!current.reservation) throw changed();
      this.#save(current, policy);
      return this.bindingSnapshot(slackAccountKey(current));
    }, signal);
  }

  /** Serialize local commits only. No network waits while holding the registry lock. */
  withAuthority<T>(snapshot: SlackSnapshot, action: () => T | Promise<T>, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      if (!this.#current(snapshot).reservation) throw changed();
      return action();
    }, signal);
  }

  /** Runtime verifies the app hello on its actual receiver, not a second connection. */
  async open(snapshot: SlackSnapshot, signal?: AbortSignal): Promise<SlackOperation> {
    snapshot = structuredClone(snapshot);
    const lock = await this.withAuthority(snapshot, () => this.#store.operationLock('runtime-' + slackAccountKey(snapshot)), signal);
    try {
      const { bot, app, authority, download, snapshot: held } = this.#clients(snapshot, signal, lock.fence);
      const verified = await verifyBot(bot, authority, snapshot);
      const enroll: SlackOperation['enroll'] = (channelId, caller, apply) => this.withAuthority(held, async () => {
        const policy = held.configuration.policy!;
        if (!isSlackChannelId(channelId) || !channelId.startsWith('C') || policy.channels.some(c => c.channelId === channelId)) throw changed();
        caller.fence();
        authority.fence();
        // Advance only our own operation's fence. A crash before session commit leaves a fail-closed mismatch.
        held.configuration = this.#save(held, { ...policy, channels: [...policy.channels, { channelId, mode: 'addressed' }] });
        await apply(slackConfig(held));
      }, caller.signal);
      return { identity: verified, bot, app, download, enroll, close: lock.close, fence() {
        try { authority.fence(); return true; } catch { return false; }
      } };
    } catch (error) { await lock.close(); throw error; }
  }

  release(snapshot: SlackSnapshot, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (!current.reservation || current.lock) throw changed();
      this.#store.delete('owner-' + slackAccountKey(current));
    }, signal);
  }

  remove(snapshot: SlackSnapshot, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (current.reservation || current.lock) throw changed();
      this.#store.delete('account-' + slackAccountKey(current));
      this.#store.removeConfiguration(slackAccountKey(current));
    }, signal);
  }
}
