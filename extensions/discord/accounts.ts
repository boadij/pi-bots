import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import {
  BotRegistry, BotOwnershipError, matchesBotOwner, nonce, ownerOf, sameBinding, sameCredential, storageError,
  type BotOwner, type BotLockInfo,
} from '../core/bot-ownership.ts';
import { object, onlyKeys, samePersistedValue } from '../core/model.ts';
import { isValidNamingRecord, type NamingRecord } from '../core/display-name.ts';
import { isDiscordConfig, isDiscordPolicy, isDiscordSnowflake, type DiscordConfig, type DiscordPolicy } from './model.ts';

export type DiscordOwner = BotOwner;
export type DiscordAccount = { botId: string; applicationId: string; username: string };
export type DiscordIdentity = DiscordAccount & { messageContent: boolean; externalInteractions: boolean; ownerId?: string };
export type DiscordVerify = (token: string, fence: () => boolean, signal?: AbortSignal) => Promise<{ user: unknown; application: unknown }>;
type Factory<T> = (token: string, fence: () => boolean) => T;
export type DiscordOperation = {
  identity: DiscordIdentity;
  fence(): boolean;
  close(): Promise<void>;
  connect<T>(factory: Factory<T>): T;
};
type Credential = DiscordAccount & { generation: string; token: string };
export type DiscordNameRecordStatus =
  | { kind: 'absent' }
  | { kind: 'ok'; record: NamingRecord }
  | { kind: 'malformed' };
export type DiscordSnapshot = DiscordAccount & {
  generation: string;
  reservation?: DiscordOwner;
  lock?: BotLockInfo;
  configuration: { revision: string; policy?: DiscordPolicy };
};

const changed = () => new BotOwnershipError('Discord registration, settings or assignment changed. Select the bot again.');
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,4096}$/.test(value);
const validName = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 128 && !/[\p{Cc}\p{Cs}]/u.test(value);

// GET /users/@me and /applications/@me using the same bot credential.
async function verifyIdentity(verify: DiscordVerify, token: string, fence: () => boolean, signal?: AbortSignal): Promise<DiscordIdentity> {
  if (!fence()) throw changed();
  let response;
  try { response = await verify(token, fence, signal); }
  catch { throw new Error('Cannot verify Discord bot and application. Check the token and connection.'); }
  if (!fence()) throw changed();
  const { user, application } = response;
  if (!object(user) || user.bot !== true || !isDiscordSnowflake(user.id) || !validName(user.username) ||
    !object(application) || !isDiscordSnowflake(application.id) ||
    (application.bot !== undefined && (!object(application.bot) || application.bot.id !== user.id))) {
    throw new Error('Discord did not verify matching bot and application identities.');
  }
  const { flags, owner } = application;
  return {
    botId: user.id, username: user.username, applicationId: application.id,
    messageContent: typeof flags === 'number' && Number.isSafeInteger(flags) && flags >= 0 && !!(flags & ((1 << 18) | (1 << 19))),
    externalInteractions: !!application.interactions_endpoint_url,
    // Neither application ownership nor team membership grants Pi access.
    ownerId: application.team == null && object(owner) && !owner.bot && isDiscordSnowflake(owner.id) && owner.id !== user.id ? owner.id : undefined,
  };
}

export function discordConfig(snapshot: DiscordSnapshot): DiscordConfig {
  const { botId, applicationId, generation, configuration, reservation } = snapshot;
  const config = { ...configuration.policy, botId, applicationId, assignmentId: reservation?.assignmentId,
    credentialGeneration: generation, policyRevision: configuration.revision };
  if (!isDiscordConfig(config)) throw changed();
  return config;
}

function account({ botId, applicationId, username }: DiscordAccount) { return { botId, applicationId, username }; }

export class DiscordAccounts {
  readonly #store: BotRegistry;

  constructor(agentDir: string) {
    this.#store = new BotRegistry(agentDir, 'discord', isDiscordSnowflake);
  }

  #credential(botId: string): Credential | undefined {
    if (!isDiscordSnowflake(botId)) throw storageError();
    const value = this.#store.read('account-' + botId);
    if (!value) return undefined;
    const { token, generation, username, applicationId } = value;
    if (!onlyKeys(value, 'botId', 'applicationId', 'username', 'token', 'generation') || value.botId !== botId ||
      !isDiscordSnowflake(applicationId) || !validName(username) || !validToken(token) || !nonce(generation)) throw storageError();
    return { botId, applicationId, username, token, generation };
  }

  username(botId: string) {
    this.#store.ensure(true);
    return this.#credential(botId)?.username;
  }

  list(): DiscordAccount[] {
    this.#store.ensure();
    return readdirSync(this.#store.root).filter(name => name.startsWith('account-')).sort().flatMap(name => {
      const credential = this.#credential(name.slice(8));
      return credential ? [account(credential)] : [];
    });
  }

  reservation(botId: string, options?: { readOnly?: boolean }) { return this.#store.reservation(botId, options); }
  reservations() { return this.#store.reservations(); }
  staleLocks(readOnly = false) { return this.#store.staleLocks(readOnly); }
  recoverLock(lock: BotLockInfo, owner?: DiscordOwner) { this.#store.recoverLock(lock, owner); }

  bindingSnapshot(botId: string): DiscordSnapshot {
    this.#store.ensure();
    const credential = this.#credential(botId);
    if (!credential) throw changed();
    const value = this.#store.read('config-' + botId, true);
    const reservation = this.reservation(botId);
    if (!value || !onlyKeys(value, 'botId', 'revision', 'policy') || value.botId !== botId || !nonce(value.revision) ||
      (value.policy !== undefined && (!isDiscordPolicy(value.policy) || value.policy.operatorId === botId)) ||
      (reservation && value.policy === undefined)) throw storageError();
    const snapshot = { ...account(credential), generation: credential.generation, reservation, lock: this.#store.lockInfo('runtime-' + botId),
      configuration: { revision: value.revision, policy: value.policy } };
    if (reservation) discordConfig(snapshot);
    return snapshot;
  }

  #current(snapshot: DiscordSnapshot) {
    const current = this.bindingSnapshot(snapshot.botId);
    if (current.applicationId !== snapshot.applicationId || !sameBinding(current, snapshot) ||
      !samePersistedValue(current.configuration, snapshot.configuration)) throw changed();
    return current;
  }

  async importToken(token: string, verify: DiscordVerify, options: { replaceBotId?: string; signal?: AbortSignal } = {}) {
    token = token.trim();
    if (!validToken(token)) throw new Error('Invalid Discord bot token format.');
    const { replaceBotId, signal } = options;
    const previous = replaceBotId === undefined ? undefined : this.bindingSnapshot(replaceBotId);
    const identity = await verifyIdentity(verify, token, () => !signal?.aborted, signal);
    const { botId, applicationId } = identity;
    return this.#store.mutateRuntime(() => {
      if (previous && (previous.botId !== botId || previous.applicationId !== applicationId)) throw changed();
      if (this.#store.lockInfo('runtime-' + botId)) throw new Error('Stop this Discord bot before replacing its token.');
      if (previous) this.#current(previous);
      else {
        if (this.#credential(botId) || this.reservation(botId)) throw new Error('Discord bot already registered. Select it to replace its token.');
        // Never inherit a policy left by interrupted registration or deletion.
        this.#store.write('config-' + botId, { botId, revision: randomUUID() }, true);
      }
      this.#store.write('account-' + botId, { ...account(identity), token, generation: randomUUID() }, !!previous);
      return identity;
    }, signal);
  }

  /** Configuration reads and challenge setup before assignment; not publication authority. */
  connect<T>(snapshot: DiscordSnapshot, factory: Factory<T>, signal?: AbortSignal): T {
    snapshot = structuredClone(snapshot);
    this.#store.ensure();
    const credential = this.#credential(snapshot.botId);
    const fence = () => {
      try {
        if (signal?.aborted || !credential) return false;
        this.#current(snapshot);
        const current = this.#credential(snapshot.botId);
        return !!current && sameCredential(current, credential);
      } catch { return false; }
    };
    if (!credential || !fence()) throw changed();
    return factory(credential.token, fence);
  }

  async inspect(snapshot: DiscordSnapshot, verify: DiscordVerify, signal?: AbortSignal) {
    const identity = await this.connect(snapshot, (token, fence) => verifyIdentity(verify, token, fence, signal), signal);
    if (identity.botId !== snapshot.botId || identity.applicationId !== snapshot.applicationId) throw changed();
    return identity;
  }

  #save(current: DiscordSnapshot, policy: DiscordPolicy) {
    const { botId, configuration } = current;
    if (!isDiscordPolicy(policy) || policy.operatorId === botId) throw storageError();
    if (configuration.policy && samePersistedValue(configuration.policy, policy)) return;
    this.#store.write('config-' + botId, { botId, revision: randomUUID(), policy }, true);
  }

  claimBinding(snapshot: DiscordSnapshot, destination: Omit<DiscordOwner, 'assignmentId'>, policy: DiscordPolicy,
    signal?: AbortSignal, replace?: DiscordSnapshot, assignmentId?: string) {
    const next = ownerOf({ ...destination, assignmentId: assignmentId ?? randomUUID() });
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      const { botId } = current;
      if (replace) {
        const previous = this.#current(replace);
        if (previous.botId === botId || previous.reservation?.sessionId !== next.sessionId ||
          previous.reservation.sessionFile !== next.sessionFile || previous.lock || current.reservation?.sessionId === next.sessionId) throw changed();
      }
      const commit = this.#store.prepareClaim(botId, next, snapshot, replace?.botId);
      if (!isDiscordPolicy(policy) || policy.operatorId === botId) throw storageError();
      // An expanded policy must never become visible to the displaced receiver.
      if (!current.reservation) this.#save(current, policy);
      commit();
      if (current.reservation) this.#save(current, policy);
      return this.bindingSnapshot(botId);
    }, signal);
  }

  /** The session writer verified its durable assignment and stopped the file-less operation. */
  async bindSessionFile(snapshot: DiscordSnapshot, owner: DiscordOwner & { sessionFile: string }, signal?: AbortSignal) {
    const expected = ownerOf(owner);
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (!expected.sessionFile || current.lock || !matchesBotOwner(current.reservation, expected)) throw changed();
      if (!current.reservation?.sessionFile) this.#store.write('owner-' + current.botId, expected, true);
      return { ...current, reservation: expected };
    }, signal);
  }

  savePolicy(snapshot: DiscordSnapshot, policy: DiscordPolicy, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (!current.reservation) throw changed();
      this.#save(current, policy);
      return this.bindingSnapshot(current.botId);
    }, signal);
  }

  /** Serialize local commits only. No network waits while holding the registry lock. */
  withAuthority<T>(snapshot: DiscordSnapshot, action: () => T | Promise<T>, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      if (!this.#current(snapshot).reservation) throw changed();
      return action();
    }, signal);
  }

  async open(snapshot: DiscordSnapshot, verify: DiscordVerify, signal?: AbortSignal): Promise<DiscordOperation> {
    snapshot = structuredClone(snapshot);
    const lock = await this.withAuthority(snapshot, () => this.#store.operationLock('runtime-' + snapshot.botId), signal);
    try {
      return await this.connect(snapshot, async (token, current) => {
        const fence = () => lock.fence() && current();
        const identity = await verifyIdentity(verify, token, fence, signal);
        if (identity.botId !== snapshot.botId || identity.applicationId !== snapshot.applicationId) throw changed();
        return { identity, fence, close: lock.close, connect<T>(factory: Factory<T>) {
          if (!fence()) throw changed();
          return factory(token, fence);
        } };
      }, signal);
    } catch (error) { await lock.close(); throw error; }
  }

  release(snapshot: DiscordSnapshot, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (!current.reservation || current.lock) throw changed();
      this.#store.delete('owner-' + current.botId);
    }, signal);
  }

  nameRecordStatus(botId: string): DiscordNameRecordStatus {
    if (!isDiscordSnowflake(botId)) throw storageError();
    this.#store.ensure(true);
    let value;
    try { value = this.#store.read('name-' + botId); }
    catch { return { kind: 'malformed' }; }
    if (!value) return { kind: 'absent' };
    return isValidNamingRecord(value, isDiscordSnowflake) ? { kind: 'ok', record: value } : { kind: 'malformed' };
  }

  nameRecord(botId: string): NamingRecord | undefined {
    const status = this.nameRecordStatus(botId);
    if (status.kind === 'malformed') throw storageError();
    return status.kind === 'ok' ? status.record : undefined;
  }

  saveNameRecord(snapshot: DiscordSnapshot, expectedRevision: string | undefined, record: NamingRecord, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      this.#current(snapshot);
      const status = this.nameRecordStatus(snapshot.botId);
      if (status.kind === 'malformed') throw storageError();
      const currentRevision = status.kind === 'ok' ? status.record.revision : undefined;
      if (currentRevision !== expectedRevision) throw changed();
      if (!isValidNamingRecord(record, isDiscordSnowflake)) throw storageError();
      if (status.kind === 'absent' && record.generation !== snapshot.generation) throw changed();
      this.#store.write('name-' + snapshot.botId, record, status.kind === 'ok');
      return structuredClone(record);
    }, signal);
  }

  remove(snapshot: DiscordSnapshot, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.#current(snapshot);
      if (current.reservation || current.lock) throw changed();
      if (this.nameRecordStatus(current.botId).kind !== 'absent') this.#store.delete('name-' + current.botId);
      this.#store.delete('account-' + current.botId);
      this.#store.removeConfiguration(current.botId);
    }, signal);
  }
}
