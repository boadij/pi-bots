import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import {
  BotRegistry, BotOwnershipError as TelegramOwnershipError, matchesBotOwner as matchesTelegramOwner,
  type BotLockInfo as TelegramLockInfo, type BotOwner as TelegramOwner,
  nonce, ownerOf, sameAssignment, sameBinding, sameCredential, storageError,
} from '../core/bot-ownership.ts';
import { suggestBotName } from '../core/bot-name.ts';
import { samePersistedValue } from '../core/model.ts';
import { Inbox } from '../core/inbox.ts';
import { isValidNamingRecord, type NamingRecord } from '../core/display-name.ts';
import { validTelegramBotConfiguration, type TelegramBotConfiguration, type TelegramBotPolicy } from './model.ts';
import { TelegramClient, authoredTelegramControl, type TelegramIdentity, type TelegramUpdate } from './telegram.ts';

export { TelegramOwnershipError, matchesTelegramOwner, type TelegramLockInfo, type TelegramOwner };
export { BotLockCleanupError as TelegramLockCleanupError } from '../core/bot-ownership.ts';
export type TelegramReplacement = { botId: string; owner: TelegramOwner; generation: string; revision: string };
export type TelegramAccount = {
  botId: string; username: string; name?: string; role: 'agent' | 'manager'; managerCreatorId?: string; needsAttention?: boolean;
};
export type ManagedTelegramSetup = { managerId: string; creatorId: string; managerGeneration: string; generation: string; botId: string };
export type RegisteredTelegramAccount = TelegramAccount & { managedSetup?: ManagedTelegramSetup; fresh?: boolean };
export type TelegramNameRecordStatus = 'absent' | 'valid' | 'malformed';
export type TelegramPolicyAuthority = {
  read(): TelegramBotConfiguration;
  save(expectedRevision: string, next: TelegramBotPolicy): TelegramBotConfiguration;
};
type Credential = TelegramAccount & { avatarSetupPending?: true; policyInitialized?: true; token: string; generation: string; managedBy?: string; managedUpdateId?: number };
export type TelegramOperation = {
  readonly identity: TelegramIdentity;
  readonly client: TelegramClient;
  fence(): boolean;
  close(): Promise<void>;
};

const positiveId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
const username = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(value);
const validToken = (value: unknown): value is string => typeof value === 'string' && /^\d{1,16}:[A-Za-z0-9_-]{1,128}$/.test(value);
function publicAccount({ botId, username, name, role, managerCreatorId, needsAttention }: Credential): TelegramAccount {
  return { botId, username, ...(name !== undefined && { name }), role, managerCreatorId, needsAttention };
}

export class TelegramAccounts {
  readonly #agentDir: string;
  static readonly #agents = new WeakMap<object, { root: string; botId: string; fence(): boolean }>();
  readonly #store: BotRegistry;
  readonly #fetcher: typeof fetch;
  readonly #operations = new WeakMap<TelegramOperation, { identity: TelegramIdentity; role: TelegramAccount['role'] }>();

  constructor(agentDir: string, fetcher = fetch) {
    this.#agentDir = agentDir;
    this.#store = new BotRegistry(agentDir, 'telegram', positiveId);
    this.#fetcher = fetcher;
  }

  #credential(botId: string): Credential | undefined {
    if (!positiveId(botId)) throw new Error('Invalid Telegram bot ID.');
    const value = this.#store.read('account-' + botId);
    if (!value) return undefined;
    const { token, generation, role, managerCreatorId, needsAttention, managedBy, managedUpdateId, policyInitialized, avatarSetupPending, name } = value;
    if (value.botId !== botId || !username(value.username) || !validToken(token) || !nonce(generation) ||
      (role !== 'agent' && role !== 'manager') || (managerCreatorId !== undefined && !positiveId(managerCreatorId)) ||
      (policyInitialized !== undefined && (role !== 'agent' || policyInitialized !== true)) ||
      (avatarSetupPending !== undefined && (role !== 'agent' || avatarSetupPending !== true)) ||
      (managedBy !== undefined && !positiveId(managedBy)) ||
      (managedUpdateId !== undefined && (typeof managedUpdateId !== 'number' || !Number.isSafeInteger(managedUpdateId) || managedUpdateId < 0)) ||
      (needsAttention !== undefined && typeof needsAttention !== 'boolean')) throw storageError();
    return { botId, username: value.username, name: typeof name === 'string' && name.length <= 512 && !/[\uD800-\uDFFF]/u.test(name) ? name : undefined,
      role, token, generation, managerCreatorId, needsAttention, managedBy, managedUpdateId, policyInitialized, avatarSetupPending };
  }

  #configuration(account: Credential): TelegramBotConfiguration | undefined {
    const value = this.#store.read('config-' + account.botId, true);
    if (!value && !account.policyInitialized) return undefined;
    if (!validTelegramBotConfiguration(value) || value.policy.botId !== account.botId) throw storageError();
    return value;
  }

  #agent(botId: string) {
    const account = this.#credential(botId);
    if (account?.role !== 'agent' || account.needsAttention) throw new TelegramOwnershipError('Select a verified agent bot. Replace its token if verification is required.');
    return account;
  }

  #defaults(botId: string): TelegramBotConfiguration {
    return { revision: randomUUID(), policy: { botId, writesEnabled: true, senders: {}, chats: {} } };
  }

  #register(account: Credential, current?: Credential) {
    const { botId } = account;
    if (!current && this.#store.read('name-' + botId)) this.#store.delete('name-' + botId);
    if (!current) {
      this.#idle(botId, account.role);
      if (this.reservation(botId)) throw new TelegramOwnershipError('Repair the existing Telegram reservation before registering this bot.');
      if (account.role === 'agent') {
        // Never adopt an orphan left by interrupted registration or deletion.
        this.#store.write('config-' + botId, this.#defaults(botId), true);
        account.policyInitialized = true;
        account.avatarSetupPending = true;
      }
    } else if (current.role === 'agent' && !account.needsAttention && this.#configuration(current)) account.policyInitialized = true;
    this.#store.write('account-' + botId, account, !!current);
    if (current && account.role === 'agent' && current.generation !== account.generation) {
      this.#migrateNameRecord(botId, current.generation, account.generation);
    }
  }

  #migrateNameRecord(botId: string, previousGeneration: string, generation: string) {
    const raw = this.#store.read('name-' + botId);
    if (raw && raw.generation === previousGeneration && isValidNamingRecord(raw, id => id === 'default', { allowOverride: false })) {
      this.#store.write('name-' + botId, { ...raw, generation }, true);
    }
  }

  #idle(botId: string, role: TelegramAccount['role']) {
    if (this.#store.lockInfo('runtime-' + botId) || (role === 'manager' && this.#store.lockInfo('management.lock'))) {
      throw new TelegramOwnershipError('A Telegram operation holds this bot. Stop the other listener before moving or editing it.');
    }
  }

  list(): TelegramAccount[] {
    this.#store.ensure();
    return readdirSync(this.#store.root).filter(name => name.startsWith('account-')).sort().flatMap(name => {
      const credential = this.#credential(name.slice(8));
      return credential ? [publicAccount(credential)] : [];
    });
  }

  #rawNameRecord(botId: string): unknown {
    if (!positiveId(botId)) throw new Error('Invalid Telegram bot ID.');
    return this.#store.read('name-' + botId);
  }

  nameGeneration(botId: string): string {
    const credential = this.#credential(botId);
    if (!credential || credential.role !== 'agent') throw new Error('Telegram agent account is not registered.');
    return credential.generation;
  }

  nameRecordStatus(botId: string): TelegramNameRecordStatus {
    try {
      const raw = this.#rawNameRecord(botId);
      if (!raw) return 'absent';
      if (!isValidNamingRecord(raw, id => id === 'default', { allowOverride: false })) return 'malformed';
      return raw.generation === this.#credential(botId)?.generation ? 'valid' : 'malformed';
    } catch { return 'malformed'; }
  }

  nameRecord(botId: string): NamingRecord | undefined {
    const raw = this.#rawNameRecord(botId);
    if (!raw) return undefined;
    if (!isValidNamingRecord(raw, id => id === 'default', { allowOverride: false }) ||
      raw.generation !== this.#credential(botId)?.generation) throw storageError();
    return raw;
  }

  saveNameRecord(botId: string, generation: string, revision: string, next: NamingRecord, signal?: AbortSignal, assignmentId?: string): Promise<NamingRecord> {
    return this.#store.mutateRuntime(() => {
      const credential = this.#credential(botId);
      if (!credential || credential.role !== 'agent' || credential.generation !== generation || credential.needsAttention) {
        throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
      }
      if (assignmentId !== undefined && this.reservation(botId)?.assignmentId !== assignmentId) {
        throw new TelegramOwnershipError('Telegram assignment changed. Select the bot again.');
      }
      const current = this.nameRecord(botId);
      if ((current?.revision ?? '') !== revision || next.generation !== generation ||
        !isValidNamingRecord(next, id => id === 'default', { allowOverride: false })) throw storageError();
      this.#store.write('name-' + botId, next, true);
      return next;
    }, signal);
  }

  async observedDisplayName(botId: string, generation: string, signal?: AbortSignal): Promise<string> {
    const credential = this.#credential(botId);
    if (!credential || credential.role !== 'agent' || credential.generation !== generation || credential.needsAttention) {
      throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
    }
    const name = await new TelegramClient(credential.token, this.#fetcher).getMyName(signal);
    if (this.#credential(botId)?.generation !== generation) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
    return name;
  }

  attachCreatedDisplayName(setup: ManagedTelegramSetup, generatedName: string, source: string | undefined, observed: string, signal?: AbortSignal): Promise<NamingRecord> {
    return this.#store.mutateRuntime(() => {
      const manager = this.#credential(setup.managerId);
      const current = this.#credential(setup.botId);
      if (!current || current.generation !== setup.generation || current.needsAttention || current.managedBy !== setup.managerId ||
        !manager || manager.role !== 'manager' || manager.needsAttention || manager.generation !== setup.managerGeneration ||
        manager.managerCreatorId !== setup.creatorId) {
        throw new TelegramOwnershipError('Managed registration changed. Select the bot again.');
      }
      const existing = this.nameRecord(setup.botId);
      const target = existing?.targets.default ?? {};
      const next: NamingRecord = {
        v: 1, generation: current.generation, revision: randomUUID(), generatedName,
        ...(source ? { source } : {}),
        targets: { default: { ...target, ...(Object.hasOwn(target, 'expected') ? {} : { expected: observed }) } },
      };
      if (!isValidNamingRecord(next, id => id === 'default', { allowOverride: false })) throw storageError();
      this.#store.write('name-' + setup.botId, next, true);
      return next;
    }, signal);
  }

  reservation(botId: string, options?: { readOnly?: boolean }) { return this.#store.reservation(botId, options); }
  reservations() { return this.#store.reservations(); }

  async importToken(token: string, options: { role?: TelegramAccount['role']; replaceBotId?: string; signal?: AbortSignal } = {}) {
    token = token.trim();
    if (!validToken(token)) throw new Error('Invalid Telegram bot token format.');
    this.#store.ensure();
    const previous = options.replaceBotId === undefined ? undefined : this.#credential(options.replaceBotId);
    if (options.replaceBotId !== undefined && !previous) throw new Error('Telegram account to replace is not registered.');
    const identity = await new TelegramClient(token, this.#fetcher).getMe(options.signal);
    if (previous && (identity.botId !== previous.botId || (options.role && previous.role !== options.role))) {
      throw new Error('Replacement must verify as the same Telegram account and role.');
    }
    return this.#store.mutate(() => {
      if (options.signal?.aborted) throw new Error('Telegram registration cancelled.');
      const current = this.#credential(identity.botId);
      if (current?.generation !== previous?.generation) throw new Error('Telegram account is already registered or changed; reselect it before replacing credentials.');
      const role = previous?.role ?? options.role ?? 'agent';
      if (current) this.#idle(identity.botId, role);
      const credential: Credential = {
        botId: identity.botId, username: identity.username, name: identity.name, role, token, generation: randomUUID(),
        managerCreatorId: previous?.managerCreatorId, managedBy: previous?.managedBy, managedUpdateId: previous?.managedUpdateId,
        avatarSetupPending: previous?.avatarSetupPending,
      };
      this.#register(credential, current);
      return publicAccount(credential);
    });
  }

  reserve(botId: string, owner: TelegramOwner, { existingOnly = false } = {}): void {
    const expected = ownerOf(owner);
    this.#store.mutate(() => {
      if (this.#credential(botId)?.role !== 'agent') throw new Error('Telegram agent account is not registered.');
      const actual = this.reservation(botId);
      const name = 'owner-' + botId;
      if (!actual) {
        if (existingOnly) throw new TelegramOwnershipError('Telegram reservation owner changed.');
        this.#store.write(name, expected);
      } else if (!matchesTelegramOwner(actual, expected)) throw new Error('Telegram account is reserved by another session.');
      else if (!actual.sessionFile && expected.sessionFile) this.#store.write(name, expected, true);
    });
  }

  unreserve(botId: string, owner: TelegramOwner): void {
    this.#store.mutate(() => {
      if (!matchesTelegramOwner(this.reservation(botId), ownerOf(owner))) throw new Error('Telegram reservation owner changed.');
      this.#idle(botId, 'agent');
      this.#store.delete('owner-' + botId);
    });
  }

  #snapshot(account: Credential, configuration: TelegramBotConfiguration) {
    return { generation: account.generation, role: account.role, reservation: this.reservation(account.botId),
      lock: this.#store.lockInfo('runtime-' + account.botId), configuration };
  }

  bindingSnapshot(botId: string) {
    this.#store.ensure();
    const account = this.#agent(botId);
    if (!account.policyInitialized) throw storageError();
    const configuration = this.#configuration(account);
    if (!configuration) throw storageError();
    return this.#snapshot(account, configuration);
  }

  /** Only the exact reserved v6 inbox can seed a legacy registration. */
  previewBinding(botId: string, signal?: AbortSignal) {
    return this.#store.mutateRuntime(async () => {
      const account = this.#agent(botId);
      let configuration = this.#configuration(account);
      if (!configuration) {
        const owner = this.reservation(botId);
        configuration = this.#defaults(botId);
        if (owner) {
          const state = await new Inbox(this.#agentDir, owner.sessionId, owner.sessionFile).peekState();
          signal?.throwIfAborted();
          if (!state?.telegram || state.sessionFile !== owner.sessionFile || state.telegram.policyRevision ||
            state.telegram.config.botId !== botId || state.telegram.config.assignmentId !== owner.assignmentId ||
            !sameAssignment(this.reservation(botId), owner) || this.#agent(botId).generation !== account.generation) {
            throw new TelegramOwnershipError('Cannot verify the original Telegram assignment. Repair it before continuing.');
          }
          const { assignmentId, uploadsEnabled, ...policy } = state.telegram.config;
          configuration.policy = uploadsEnabled ? { ...policy, uploadGrant: { scope: 'assignment', assignmentId } } : policy;
        }
        if (!validTelegramBotConfiguration(configuration)) throw storageError();
        this.#store.write('config-' + botId, configuration);
      }
      if (!account.policyInitialized) this.#store.write('account-' + botId, { ...account, policyInitialized: true }, true);
      return this.#snapshot(account, configuration);
    }, signal);
  }

  #save(previous: TelegramBotConfiguration, expectedRevision: string, policy: TelegramBotPolicy) {
    if (previous.revision !== expectedRevision) throw new TelegramOwnershipError('Telegram settings changed. Select the bot again.');
    if (previous.policy.botId !== policy.botId || !validTelegramBotConfiguration({ revision: expectedRevision, policy })) throw storageError();
    if (policy.uploadGrant?.scope === 'assignment' && (previous.policy.uploadGrant?.scope !== 'assignment' ||
      previous.policy.uploadGrant.assignmentId !== policy.uploadGrant.assignmentId)) throw storageError();
    if (samePersistedValue(previous.policy, policy)) return previous;
    const metadataOnly = samePersistedValue({ ...previous.policy, metadata: undefined }, { ...policy, metadata: undefined });
    const configuration = { revision: metadataOnly ? previous.revision : randomUUID(), policy };
    this.#store.write('config-' + policy.botId, configuration, true);
    return configuration;
  }

  saveUnassigned(botId: string, snapshot: ReturnType<TelegramAccounts['bindingSnapshot']>, next: TelegramBotPolicy, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.bindingSnapshot(botId);
      if (current.reservation || snapshot.reservation || current.lock || snapshot.lock || current.generation !== snapshot.generation ||
        current.role !== snapshot.role) throw new TelegramOwnershipError('Telegram registration or assignment changed. Select the bot again.');
      const previous = current.configuration.policy;
      const events = { ...previous.membershipEvents };
      for (const [id, since] of Object.entries(previous.chats)) {
        if (!id.startsWith('-') || Object.hasOwn(next.chats, id)) continue;
        const removal = next.membershipEvents?.[id];
        if (!removal || removal.updateId !== undefined || Date.parse(removal.at) < Math.max(Date.parse(since), Date.parse(events[id]?.at ?? since))) {
          throw new TelegramOwnershipError('Missing Telegram chat revocation.');
        }
        events[id] = removal;
      }
      if (Object.entries(next.senders).some(([id, since]) => previous.senders[id] !== since) ||
        Object.entries(next.chats).some(([id, since]) => previous.chats[id] !== since) ||
        (next.operatorId && next.operatorId !== previous.operatorId) || !samePersistedValue(next.membershipEvents ?? {}, events)) {
        throw new TelegramOwnershipError('Connect the bot before granting Telegram access.');
      }
      return this.#save(current.configuration, snapshot.configuration.revision, next);
    }, signal);
  }

  /** Read-only checks: neither claim the runtime lock nor consume updates. */
  async preflight(botId: string, snapshot: ReturnType<TelegramAccounts['bindingSnapshot']>, signal: AbortSignal) {
    const credential = this.#credential(botId);
    const fence = () => {
      const current = this.#credential(botId);
      return !signal.aborted && current?.role === 'agent' && current.role === snapshot.role &&
        !current.needsAttention && current.generation === snapshot.generation && sameCredential(current, credential);
    };
    if (!credential || !fence()) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
    await this.#verify(botId, new TelegramClient(credential.token, this.#fetcher, fence), signal);
    signal.throwIfAborted();
    if (!fence()) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
  }

  /** New assignment or explicitly confirmed move, including a held operation. */
  async claimBinding(botId: string, destination: Omit<TelegramOwner, 'assignmentId'>, snapshot: ReturnType<TelegramAccounts['bindingSnapshot']>, signal?: AbortSignal, setup?: ManagedTelegramSetup,
    transition?: { validate(): Promise<void>; replace?: TelegramReplacement }, assignmentId?: string) {
    const observed = snapshot.reservation;
    // Automatic_switch moves supply the UUID prepared in the destination
    // projection before this commit; interactive claims mint their own.
    const next = ownerOf({ ...destination, assignmentId: assignmentId ?? randomUUID() });
    return this.#store.mutateRuntime(async () => {
      const account = this.#agent(botId);
      const verifiedSetup = () => {
        if (!setup) return true;
        const manager = this.#credential(setup.managerId);
        const current = this.#credential(botId);
        return !observed && setup.botId === botId && current?.generation === setup.generation &&
          !current.needsAttention && current.managedBy === setup.managerId &&
          manager?.role === 'manager' && !manager.needsAttention && manager.generation === setup.managerGeneration &&
          manager.managerCreatorId === setup.creatorId;
      };
      if (!verifiedSetup()) throw new TelegramOwnershipError('Managed registration changed. Select the bot and pair it again.');
      const commit = this.#store.prepareClaim(botId, next, snapshot, transition?.replace?.botId);
      const replace = transition?.replace;
      const previous = replace && this.bindingSnapshot(replace.botId);
      if (replace && previous && (replace.botId === botId || observed?.sessionId === next.sessionId || replace.owner.sessionId !== next.sessionId ||
          (replace.owner.sessionFile && replace.owner.sessionFile !== next.sessionFile) ||
          !sameBinding(previous, { reservation: replace.owner, generation: replace.generation, configuration: replace }))) {
        throw new TelegramOwnershipError('Current bot changed. Select it again.');
      }
      if (account.generation !== snapshot.generation || account.role !== snapshot.role) {
        throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
      }
      const configuration = this.#configuration(account);
      if (!account.policyInitialized || !configuration || configuration.revision !== snapshot.configuration.revision) {
        throw new TelegramOwnershipError('Telegram settings changed. Select the bot again.');
      }
      // Only local snapshot validation under the session writer and registry lock.
      if (transition) await transition.validate();
      signal?.throwIfAborted();
      commit();
      const lock = this.#bindingLock(botId, next);
      const claim = { owner: next, configuration, close: lock.close, fence: () => lock.fence() && verifiedSetup() };
      TelegramAccounts.#agents.set(claim, { root: this.#store.root, botId, fence: claim.fence });
      return claim;
    }, signal);
  }

  /** Only for a stale local binding; never edit or release its new owner's state. */
  async detachMoved<T>(botId: string, former: TelegramOwner, detach: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.#store.mutateRuntime(async () => {
      if (matchesTelegramOwner(this.reservation(botId), former) ||
        this.reservations().some(r => r.reservation.sessionId === former.sessionId)) {
        throw new TelegramOwnershipError('Session assignment changed. Reopen the session or repair its incomplete assignment.');
      }
      // Only local snapshot validation and a durable write may run here.
      // Holding the registry lock prevents another claim for this session
      // while detaching its obsolete configuration.
      return detach();
    }, signal);
  }

  /** Recheck the missing binding under the registry lock; no operation may start in between. */
  async recoverReservation(botId: string, observed: TelegramOwner, isOrphan: () => Promise<boolean>, signal?: AbortSignal): Promise<void> {
    await this.#store.mutateRuntime(async () => {
      if (!sameAssignment(this.reservation(botId), observed)) throw new TelegramOwnershipError('Bot assignment changed. Inspect it again.');
      this.#idle(botId, 'agent');
      if (!await isOrphan()) throw new TelegramOwnershipError('The assigned session still has this binding. Move the bot instead.');
      signal?.throwIfAborted();
      this.#store.delete('owner-' + botId);
    }, signal);
  }

  removalSnapshot(botId: string) {
    this.#store.ensure();
    const credential = this.#credential(botId);
    return { generation: credential?.generation, role: credential?.role, reservation: this.reservation(botId) };
  }

  /** Revoke the confirmed registration and assignment together; local detachment must precede credential deletion. */
  async removeRegistration(botId: string, observed: ReturnType<TelegramAccounts['removalSnapshot']>,
    detach: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    return this.#store.mutateRuntime(async () => {
      const actual = this.removalSnapshot(botId);
      if (actual.generation !== observed.generation || actual.role !== observed.role ||
          !sameAssignment(actual.reservation, observed.reservation)) {
        throw new TelegramOwnershipError('Telegram registration or assignment changed. Select the bot again.');
      }
      if (actual.role === 'manager') throw new TelegramOwnershipError('Remove creation accounts in the creation account settings.');
      this.#idle(botId, 'agent');
      if (!await detach()) return false;
      // Do not yield or honor cancellation between the committed detachment and registry cleanup.
      if (this.#store.read('name-' + botId)) this.#store.delete('name-' + botId);
      if (actual.reservation) this.#store.delete('owner-' + botId);
      if (actual.generation) this.#store.delete('account-' + botId);
      this.#store.removeConfiguration(botId);
      return true;
    }, signal);
  }

  remove(botId: string): void {
    this.#store.mutate(() => {
      const credential = this.#credential(botId);
      if (!credential) return;
      this.#idle(botId, credential.role);
      if (this.reservation(botId)) throw new Error('Unbind this Telegram account before removing it.');
      if (credential.role === 'agent' && this.#store.read('name-' + botId)) this.#store.delete('name-' + botId);
      this.#store.delete('account-' + botId);
      if (credential.role === 'agent') this.#store.removeConfiguration(botId);
    });
  }

  staleLocks() { return this.#store.staleLocks(); }
  recoverLock(observed: TelegramLockInfo, owner?: TelegramOwner) { this.#store.recoverLock(observed, owner); }

  /** Serialize authority-dependent local writes against explicit reassignment. No network waits here. */
  withAuthority<T>(authority: { fence(): boolean }, action: (policy: TelegramPolicyAuthority) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.#store.mutateRuntime(async () => {
      let active = true;
      const read = () => {
        const agent = TelegramAccounts.#agents.get(authority);
        if (!active || agent?.root !== this.#store.root || !agent.fence()) throw new TelegramOwnershipError('Telegram operation lost local authority.');
        return this.bindingSnapshot(agent.botId).configuration;
      };
      if (!authority.fence()) throw new TelegramOwnershipError('Telegram operation lost local authority.');
      try { return await action({ read, save: (revision, next) => this.#save(read(), revision, next) }); }
      finally { active = false; }
    }, signal);
  }

  #bindingLock(botId: string, owner: TelegramOwner) {
    const expected = ownerOf(owner);
    const stillOwned = () => matchesTelegramOwner(this.reservation(botId), expected);
    if (!stillOwned()) throw new TelegramOwnershipError('Telegram bot was moved or disconnected. Choose a bot in /bot-config.');
    const lock = this.#store.operationLock('runtime-' + botId, stillOwned);
    TelegramAccounts.#agents.set(lock, { root: this.#store.root, botId, fence: lock.fence });
    return lock;
  }

  /** Local binding maintenance only; grants no authority to poll or publish. */
  lockBinding(botId: string, owner: TelegramOwner, signal?: AbortSignal): Promise<{ fence(): boolean; close(): Promise<void> }> {
    return this.#store.mutateRuntime(() => this.#bindingLock(botId, owner), signal);
  }

  async #verify(botId: string, client: TelegramClient, signal?: AbortSignal) {
    const identity = await client.getMe(signal);
    if (identity.botId !== botId) throw new TelegramOwnershipError('Telegram credential does not match the registered bot ID.');
    if ((await client.getWebhookInfo(signal)).active) throw new TelegramOwnershipError('Telegram webhook is active; polling was not started.');
    return identity;
  }

  async open(botId: string, owner?: TelegramOwner, signal?: AbortSignal): Promise<TelegramOperation> {
    const { credential, fence: ownsLock, close } = await this.#store.mutateRuntime(() => {
      const saved = this.#credential(botId);
      if (!saved) throw new Error('Telegram account is not registered.');
      if (saved.needsAttention) throw new Error('Telegram account needs explicit credential revalidation.');
      if (saved.role === 'agent' ? !owner : !!owner) throw new Error('Telegram account is not reserved for this operation.');
      const lock = owner ? this.#bindingLock(botId, owner) : this.#store.operationLock('management.lock');
      return { credential: saved, ...lock };
    }, signal);
    const fence = () => {
      try {
        if (signal?.aborted || !ownsLock()) return false;
        const current = this.#credential(botId);
        return !!current && sameCredential(current, credential) && !current.needsAttention;
      } catch { return false; }
    };
    try {
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      const client = new TelegramClient(credential.token, this.#fetcher, fence);
      const identity = await this.#verify(botId, client, signal);
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      // Refresh descriptive identity only after verification, under the existing registry and operation fences.
      if (identity.name !== credential.name || identity.username !== credential.username) {
        await this.#store.mutateRuntime(() => {
          if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
          const current = this.#credential(botId)!;
          this.#store.write('account-' + botId, { ...current, name: identity.name, username: identity.username }, true);
        }, signal);
      }
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      const state = { identity, role: credential.role };
      const operation = { get identity() { return state.identity; }, client, fence, close };
      this.#operations.set(operation, state);
      if (owner) TelegramAccounts.#agents.set(operation, { root: this.#store.root, botId, fence: operation.fence });
      return operation;
    } catch (error) { await close(); throw error; }
  }

  #operation(operation: TelegramOperation, role: TelegramAccount['role']) {
    const state = this.#operations.get(operation);
    if (!state || state.role !== role || !operation.fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
    return state;
  }

  /** Consume the one-shot first-connection opportunity before any remote mutation. */
  async takeAvatarSetup(operation: TelegramOperation, signal: AbortSignal): Promise<boolean> {
    const { identity } = this.#operation(operation, 'agent');
    if (!this.#credential(identity.botId)?.avatarSetupPending) return false;
    return this.#store.mutateRuntime(() => {
      this.#operation(operation, 'agent');
      const current = this.#agent(identity.botId);
      if (!current.avatarSetupPending) return false;
      delete current.avatarSetupPending;
      this.#store.write('account-' + identity.botId, current, true);
      return true;
    }, signal);
  }

  setManagerCreator(operation: TelegramOperation, creatorId: string): void {
    if (!positiveId(creatorId)) throw new Error('Invalid Telegram creator ID.');
    this.#store.mutate(() => {
      const { identity } = this.#operation(operation, 'manager');
      const manager = this.#credential(identity.botId);
      if (!manager || (manager.managerCreatorId && manager.managerCreatorId !== creatorId)) {
        throw new Error('Telegram manager is already paired to another creator.');
      }
      if (!manager.managerCreatorId) this.#store.write('account-' + identity.botId, { ...manager, managerCreatorId: creatorId }, true);
    });
  }

  async #enable(operation: TelegramOperation, role: TelegramAccount['role'], signal?: AbortSignal) {
    const state = this.#operation(operation, role);
    const { identity, client } = operation;
    if (role === 'manager') {
      if (!this.#credential(identity.botId)?.managerCreatorId) throw new Error('Pair the Telegram manager creator first.');
      if (!identity.canManageBots) await client.setMySettings({ can_manage_bots: true }, signal);
    } else {
      if (!identity.canJoinGroups) throw new Error('Telegram bot is not permitted to join groups.');
      if (!identity.canReadAllGroupMessages) await client.setMySettings({ can_read_all_group_messages: true }, signal);
    }
    this.#operation(operation, role);
    const verified = await client.getMe(signal);
    this.#operation(operation, role);
    if (verified.botId !== identity.botId || !(role === 'manager' ? verified.canManageBots : verified.canJoinGroups && verified.canReadAllGroupMessages)) {
      throw new Error('Telegram did not verify the requested bot capability. Check the setting in BotFather.');
    }
    state.identity = verified;
    return verified;
  }

  setManagementEnabled(operation: TelegramOperation, signal?: AbortSignal) { return this.#enable(operation, 'manager', signal); }
  setGroupReception(operation: TelegramOperation, signal?: AbortSignal) { return this.#enable(operation, 'agent', signal); }

  async enablePeerReception(operation: TelegramOperation, signal?: AbortSignal) {
    this.#operation(operation, 'agent');
    if (!operation.identity.canJoinGroups) throw new Error('Telegram bot is not permitted to join groups.');
    await operation.client.setMySettings({ can_communicate_with_bots: true }, signal);
    this.#operation(operation, 'agent');
    // getMe has no documented peer-mode flag. The successful request is not proof of actual group coverage.
  }

  #manager(operation: TelegramOperation) {
    const { identity } = this.#operation(operation, 'manager');
    const manager = this.#credential(identity.botId);
    if (!identity.canManageBots || !manager?.managerCreatorId) throw new Error('Telegram manager must be paired and management enabled.');
    return manager;
  }

  managedBotLink(operation: TelegramOperation, suggestedUsername?: string, name?: string, nickname?: string): string {
    this.#manager(operation);
    const suggested = nickname ? { nickname, displayName: name ?? nickname + ' · Pi Bots' } : suggestBotName();
    const { nickname: word, displayName } = suggested;
    suggestedUsername ??= 'pi_bots_' + word.toLowerCase() + '_' + randomInt(36 ** 5).toString(36).padStart(5, '0') + '_bot';
    if (!username(suggestedUsername)) throw new Error('Invalid suggested Telegram bot username.');
    // Telegram's web redirect can fail without prefilled registration details.
    const url = new URL('https://t.me/newbot/' + operation.identity.username + '/' + suggestedUsername);
    url.searchParams.set('name', name ?? displayName);
    return url.href;
  }

  async registerManaged(operation: TelegramOperation, update: TelegramUpdate, signal?: AbortSignal): Promise<RegisteredTelegramAccount | undefined> {
    if (update.kind !== 'managed_bot') return undefined;
    const manager = this.#manager(operation);
    if (update.botId === manager.botId) return undefined;
    if (update.creatorId !== manager.managerCreatorId) {
      // A verified update about a previously registered bot may report an
      // ownership change. Fence it without retrieving or adopting a token.
      return this.#store.mutate(() => {
        this.#manager(operation);
        if (signal?.aborted) throw new Error('Telegram managed registration cancelled.');
        const current = this.#credential(update.botId);
        if (!current || current.managedBy !== manager.botId) return undefined;
        if (current.needsAttention && current.managedUpdateId === update.updateId) return publicAccount(current);
        const next = { ...current, generation: randomUUID(), needsAttention: true, managedUpdateId: update.updateId };
        this.#store.write('account-' + update.botId, next, true);
        this.#migrateNameRecord(update.botId, current.generation, next.generation);
        return publicAccount(next);
      });
    }
    const token = await operation.client.getManagedBotToken(update.botId, signal);
    if (!validToken(token)) throw new Error('Telegram returned an invalid managed credential.');
    this.#manager(operation);
    const identity = await new TelegramClient(token, this.#fetcher).getMe(signal);
    if (identity.botId !== update.botId) throw new Error('Managed Telegram credential does not match the event bot ID.');
    return this.#store.mutate(() => {
      if (signal?.aborted || this.#manager(operation).managerCreatorId !== update.creatorId) {
        throw new Error('Telegram managed registration lost local authority.');
      }
      const current = this.#credential(update.botId);
      if (current && (current.role !== 'agent' || (current.managedBy && current.managedBy !== manager.botId))) {
        throw new Error('Managed Telegram account conflicts with an existing registry owner.');
      }
      const registered = (credential: Credential, fresh = false): RegisteredTelegramAccount => ({
        ...publicAccount(credential),
        ...(fresh ? { fresh: true } : {}),
        managedSetup: credential.needsAttention ? undefined : {
          managerId: manager.botId, creatorId: update.creatorId, managerGeneration: manager.generation,
          generation: credential.generation, botId: credential.botId,
        },
      });
      if (current?.managedUpdateId === update.updateId && (current.token === token || current.needsAttention)) return registered(current);
      const credential: Credential = {
        ...(current ?? { botId: identity.botId, role: 'agent', token }),
        name: identity.name, username: identity.username,
        generation: randomUUID(), managedBy: manager.botId, managedUpdateId: update.updateId,
        needsAttention: !!current,
      };
      this.#register(credential, current);
      return registered(credential, !current);
    });
  }
}

export type TelegramPairingCandidate = { senderId: string; chatId: string; context?: import('./model.ts').TelegramContext; triggeredAt?: string };

/** A handler for the existing receiver, not a second poller. Normal must finish durable admission before returning. */
export function createTelegramPairing(
  operation: Pick<TelegramOperation, 'identity' | 'fence'>,
  options: { kind: 'private' | 'group'; authorizedHumans?: readonly string[] },
) {
  const challenge = randomBytes(24).toString('base64url');
  const started = Date.now();
  const monotonic = performance.now();
  const lifetime = 5 * 60_000;
  const humans = new Set(options.authorizedHumans);
  const url = 'https://t.me/' + operation.identity.username + '?' + (options.kind === 'private' ? 'start=' : 'startgroup=') + challenge;
  let consumed = false;
  return {
    url,
    async handle(
      update: TelegramUpdate,
      confirmAndSave: (candidate: TelegramPairingCandidate, fence: () => boolean) => void | Promise<void>,
      normal: (update: TelegramUpdate) => void | Promise<void>,
    ) {
      if (update.kind !== 'message' || !authoredTelegramControl(update.message)) return normal(update);
      const { chatType, chatId, senderId, text, entities } = update.message;
      if (!text?.includes(challenge)) {
        if (!isTelegramPairingControl(update)) await normal(update);
        return;
      }
      const start = /^\/start(?:@([A-Za-z0-9_]+))? ([A-Za-z0-9_-]{32})$/.exec(text);
      const address = start?.[1]?.toLowerCase();
      const commandLength = text.indexOf(' ');
      const fence = () => {
        const elapsed = Date.now() - started;
        return !consumed && elapsed >= 0 && elapsed < lifetime && performance.now() - monotonic < lifetime && operation.fence();
      };
      if (update.message.senderBot || !fence() || start?.[0] !== text || start[2] !== challenge ||
        (address !== undefined && ![operation.identity.username, ...operation.identity.usernames].some(value => value.toLowerCase() === address)) ||
        !entities.some(entity => entity.type === 'bot_command' && entity.offset === 0 && entity.length === commandLength) ||
        !positiveId(senderId) || (options.kind === 'private' ? chatType !== 'private' || chatId !== senderId :
          chatType === 'private' || !humans.has(senderId))) return;
      await confirmAndSave({ senderId, chatId, ...(update.message.context ? {
        context: update.message.context, triggeredAt: update.message.triggeredAt,
      } : {}) }, fence);
      consumed = true;
    },
  };
}

/** Suppress replayed setup control messages even outside a live pairing window. */
export function isTelegramPairingControl(update: TelegramUpdate): boolean {
  const text = update.kind === 'message' && authoredTelegramControl(update.message) ? update.message.text : undefined;
  return !!text && /^\/start(?:@[A-Za-z0-9_]+)? [A-Za-z0-9_-]{32}$/.exec(text)?.[0] === text;
}
