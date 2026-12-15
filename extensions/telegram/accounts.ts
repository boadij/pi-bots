import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { samePersistedValue } from '../core/model.ts';
import { Inbox } from '../core/inbox.ts';
import { validTelegramBotConfiguration, type TelegramBotConfiguration, type TelegramBotPolicy } from './model.ts';
import { dirname, isAbsolute, join } from 'node:path';
import { TelegramClient, authoredTelegramControl, type TelegramIdentity, type TelegramUpdate } from './telegram.ts';

export type TelegramReplacement = { botId: string; owner: TelegramOwner; generation: string; revision: string };
export type TelegramOwner = { sessionId: string; sessionFile?: string; assignmentId: string };
export type TelegramAccount = {
  botId: string; username: string; name?: string; role: 'agent' | 'manager'; managerCreatorId?: string; needsAttention?: boolean;
};
export type ManagedTelegramSetup = { managerId: string; creatorId: string; managerGeneration: string; generation: string; botId: string };
export type RegisteredTelegramAccount = TelegramAccount & { managedSetup?: ManagedTelegramSetup };
export type TelegramPolicyAuthority = {
  read(): TelegramBotConfiguration;
  save(expectedRevision: string, next: TelegramBotPolicy): TelegramBotConfiguration;
};
type Credential = TelegramAccount & { avatarSetupPending?: true; policyInitialized?: true; token: string; generation: string; managedBy?: string; managedUpdateId?: number };
export type TelegramLockInfo = { name: string; nonce: string; pid: number };
export type TelegramOperation = {
  readonly identity: TelegramIdentity;
  readonly client: TelegramClient;
  fence(): boolean;
  close(): Promise<void>;
};

const positiveId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
const managedBotNames = [
  'Atlas', 'Nova', 'Orbit', 'Pixel', 'Echo', 'Cosmo', 'Comet', 'Pico',
  'Nimbus', 'Sparky', 'Byte', 'Rocket', 'Zephyr', 'Pebble', 'Astro', 'Quark',
  'Flux', 'Pulsar', 'Nexus', 'Scout', 'Milo', 'Ziggy', 'Pip', 'Tango',
  'Bit', 'Hex', 'Cherry', 'Apple', 'Berry', 'Prime', 'Vector', 'Arc', 'Axis', 'Tau', 'Ion',
];
const username = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(value);
const validToken = (value: unknown): value is string => typeof value === 'string' && /^\d{1,16}:[A-Za-z0-9_-]{1,128}$/.test(value);
const nonce = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
class RegistryBusy extends Error {}
export class TelegramOwnershipError extends Error {}
export class TelegramLockCleanupError extends Error {
  constructor() { super('Telegram runtime lock cleanup failed; confirm the old operation stopped before explicit local recovery.'); }
}
const storageError = () => new Error('Telegram account storage is invalid, unsafe or unavailable.');

function protect(stat: BigIntStats, directory: boolean, forbidden: bigint) {
  if ((directory ? !stat.isDirectory() : !stat.isFile()) ||
    (process.platform !== 'win32' && ((stat.mode & forbidden) !== 0n || Number(stat.uid) !== process.getuid?.()))) throw storageError();
}

function sameFile(expected: BigIntStats, actual: BigIntStats) {
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
}

function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function directory(path: string, privateDirectory: boolean, readOnly: boolean) {
  if (!readOnly) {
    try { mkdirSync(path, { mode: 0o700 }); syncDirectory(dirname(path)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw storageError();
    }
  }
  protect(lstatSync(path, { bigint: true }), true, privateDirectory ? 0o077n : 0o022n);
}

// A crash can leave the staging link of a completed no-replace claim. Do not
// follow links outside the protected directory or require automatic cleanup.
function localLinks(path: string, stat: BigIntStats) {
  if (stat.nlink === 1n) return true;
  const parent = dirname(path);
  return stat.nlink === 2n && readdirSync(parent).some(name => {
    if (!name.startsWith('.tmp-') || !nonce(name.slice(5))) return false;
    try {
      return sameFile(stat, lstatSync(join(parent, name), { bigint: true }));
    } catch (error) {
      if (absent(error)) return false;
      throw error;
    }
  });
}

function read(path: string, configuration = false): Record<string, unknown> | undefined {
  let entry: BigIntStats;
  try { entry = lstatSync(path, { bigint: true }); }
  catch (error) {
    if (absent(error)) return undefined;
    throw storageError();
  }
  protect(entry, false, 0o077n);
  // Windows requires a trusted private profile: Node does not expose ACL
  // validation or atomic no-follow opens on that platform.
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try { fd = openSync(path, flags); } catch { throw storageError(); }
  try {
    const stat = fstatSync(fd, { bigint: true });
    protect(stat, false, 0o077n);
    if (!sameFile(entry, stat) || (!configuration && stat.size > 65536n) ||
      (!localLinks(path, stat) && fstatSync(fd, { bigint: true }).nlink !== 1n)) throw storageError();
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)));
    const current = lstatSync(path, { bigint: true });
    protect(current, false, 0o077n);
    if (!sameFile(stat, current) || !value || typeof value !== 'object' || Array.isArray(value)) throw storageError();
    return value as Record<string, unknown>;
  } catch { throw storageError(); } finally { closeSync(fd); }
}

function ownerOf(value: Record<string, unknown>): TelegramOwner {
  const { sessionId, sessionFile, assignmentId } = value;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || sessionId.includes('\0') || sessionId.includes('\n') || sessionId.includes('\r') ||
    (sessionFile !== undefined && (typeof sessionFile !== 'string' || !isAbsolute(sessionFile) || sessionFile.includes('\0'))) ||
    !nonce(assignmentId)) throw storageError();
  return { sessionId, ...(sessionFile === undefined ? {} : { sessionFile }), assignmentId };
}

export function matchesTelegramOwner(actual: TelegramOwner | undefined, expected: TelegramOwner) {
  return actual?.sessionId === expected.sessionId && actual.assignmentId === expected.assignmentId &&
    (actual.sessionFile === undefined || actual.sessionFile === expected.sessionFile);
}

function sameAssignment(actual: TelegramOwner | undefined, expected: TelegramOwner | undefined) {
  return actual?.sessionId === expected?.sessionId && actual?.sessionFile === expected?.sessionFile &&
    actual?.assignmentId === expected?.assignmentId;
}

function publicAccount({ botId, username, name, role, managerCreatorId, needsAttention }: Credential): TelegramAccount {
  return { botId, username, ...(name !== undefined && { name }), role, managerCreatorId, needsAttention };
}

export class TelegramAccounts {
  readonly #agentDir: string;
  static readonly #agents = new WeakMap<object, { root: string; botId: string; fence(): boolean }>();
  readonly #base: string;
  readonly #root: string;
  readonly #fetcher: typeof fetch;
  readonly #operations = new WeakMap<TelegramOperation, { identity: TelegramIdentity; role: TelegramAccount['role'] }>();

  constructor(agentDir: string, fetcher = fetch) {
    this.#agentDir = agentDir;
    this.#base = join(agentDir, 'pi-bots');
    this.#root = join(this.#base, 'telegram');
    this.#fetcher = fetcher;
  }

  #ensure(readOnly = false) {
    directory(this.#base, false, readOnly);
    directory(this.#root, true, readOnly);
  }

  #write(name: string, value: object, replace = false) {
    const temp = join(this.#root, '.tmp-' + randomUUID());
    const target = join(this.#root, name);
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
      if (replace) renameSync(temp, target);
      else { linkSync(temp, target); unlinkSync(temp); }
      syncDirectory(this.#root);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* No temporary file or storage unavailable. */ }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (name === 'registry.lock') throw new RegistryBusy('Telegram registry is busy; check local ownership if it persists.');
        throw new Error('Telegram account or operation is already claimed.');
      }
      throw storageError();
    }
  }

  #delete(name: string) {
    try { unlinkSync(join(this.#root, name)); syncDirectory(this.#root); } catch { throw storageError(); }
  }

  #credential(botId: string): Credential | undefined {
    if (!positiveId(botId)) throw new Error('Invalid Telegram bot ID.');
    const value = read(join(this.#root, 'account-' + botId));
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
    const value = read(join(this.#root, 'config-' + account.botId), true);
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
    if (!current) {
      this.#idle(botId, account.role);
      if (this.reservation(botId)) throw new TelegramOwnershipError('Repair the existing Telegram reservation before registering this bot.');
      if (account.role === 'agent') {
        // Never adopt an orphan left by interrupted registration or deletion.
        this.#write('config-' + botId, this.#defaults(botId), true);
        account.policyInitialized = true;
        account.avatarSetupPending = true;
      }
    } else if (current.role === 'agent' && !account.needsAttention && this.#configuration(current)) account.policyInitialized = true;
    this.#write('account-' + botId, account, !!current);
  }

  #removeConfiguration(botId: string) {
    try { unlinkSync(join(this.#root, 'config-' + botId)); }
    catch (error) {
      if (absent(error)) return;
      throw new Error('Telegram registration removed, but local configuration cleanup is incomplete.');
    }
    syncDirectory(this.#root);
  }

  #lockInfo(name: string): TelegramLockInfo | undefined {
    const value = read(join(this.#root, name));
    if (!value) return undefined;
    const { nonce: key, pid } = value;
    if (!nonce(key) || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw storageError();
    return { name, nonce: key, pid };
  }

  #lock(name: string) {
    const key = randomUUID();
    this.#write(name, { nonce: key, pid: process.pid });
    return {
      owns: () => this.#lockInfo(name)?.nonce === key,
      release: () => { if (this.#lockInfo(name)?.nonce === key) this.#delete(name); },
    };
  }

  #mutate<T>(action: () => T): T {
    this.#ensure();
    const lock = this.#lock('registry.lock');
    try { return action(); } finally { lock.release(); }
  }

  async #mutateRuntime<T>(action: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const deadline = performance.now() + 1000;
    for (;;) {
      signal?.throwIfAborted();
      this.#ensure();
      let lock;
      try { lock = this.#lock('registry.lock'); }
      catch (error) {
        if (!(error instanceof RegistryBusy) || performance.now() >= deadline) throw error;
        await delay(20, undefined, { signal });
        continue;
      }
      try {
        signal?.throwIfAborted();
        const result = action();
        return result instanceof Promise ? await result : result;
      } finally { lock.release(); }
    }
  }

  #idle(botId: string, role: TelegramAccount['role']) {
    if (this.#lockInfo('runtime-' + botId) || (role === 'manager' && this.#lockInfo('management.lock'))) {
      throw new TelegramOwnershipError('A Telegram operation holds this bot. Stop the other listener before moving or editing it.');
    }
  }

  list(): TelegramAccount[] {
    this.#ensure();
    return readdirSync(this.#root).filter(name => name.startsWith('account-')).sort().flatMap(name => {
      const credential = this.#credential(name.slice(8));
      return credential ? [publicAccount(credential)] : [];
    });
  }

  reservation(botId: string, { readOnly = false } = {}): TelegramOwner | undefined {
    if (!positiveId(botId)) throw new Error('Invalid Telegram bot ID.');
    this.#ensure(readOnly);
    const value = read(join(this.#root, 'owner-' + botId));
    return value && ownerOf(value);
  }

  // Ownership must remain inspectable even when an account credential is missing or damaged.
  reservations(): { botId: string; reservation: TelegramOwner }[] {
    this.#ensure();
    return readdirSync(this.#root).filter(name => /^owner-[1-9]\d*$/.test(name)).sort().flatMap(name => {
      const botId = name.slice(6);
      const reservation = this.reservation(botId);
      return reservation ? [{ botId, reservation }] : [];
    });
  }

  async importToken(token: string, options: { role?: TelegramAccount['role']; replaceBotId?: string; signal?: AbortSignal } = {}) {
    token = token.trim();
    if (!validToken(token)) throw new Error('Invalid Telegram bot token format.');
    this.#ensure();
    const previous = options.replaceBotId === undefined ? undefined : this.#credential(options.replaceBotId);
    if (options.replaceBotId !== undefined && !previous) throw new Error('Telegram account to replace is not registered.');
    const identity = await new TelegramClient(token, this.#fetcher).getMe(options.signal);
    if (previous && (identity.botId !== previous.botId || (options.role && previous.role !== options.role))) {
      throw new Error('Replacement must verify as the same Telegram account and role.');
    }
    return this.#mutate(() => {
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
    this.#mutate(() => {
      if (this.#credential(botId)?.role !== 'agent') throw new Error('Telegram agent account is not registered.');
      const actual = this.reservation(botId);
      const name = 'owner-' + botId;
      if (!actual) {
        if (existingOnly) throw new TelegramOwnershipError('Telegram reservation owner changed.');
        this.#write(name, expected);
      } else if (!matchesTelegramOwner(actual, expected)) throw new Error('Telegram account is reserved by another session.');
      else if (!actual.sessionFile && expected.sessionFile) this.#write(name, expected, true);
    });
  }

  unreserve(botId: string, owner: TelegramOwner): void {
    this.#mutate(() => {
      if (!matchesTelegramOwner(this.reservation(botId), ownerOf(owner))) throw new Error('Telegram reservation owner changed.');
      this.#idle(botId, 'agent');
      this.#delete('owner-' + botId);
    });
  }

  #snapshot(account: Credential, configuration: TelegramBotConfiguration) {
    return { generation: account.generation, role: account.role, reservation: this.reservation(account.botId),
      lock: this.#lockInfo('runtime-' + account.botId), configuration };
  }

  bindingSnapshot(botId: string) {
    this.#ensure();
    const account = this.#agent(botId);
    if (!account.policyInitialized) throw storageError();
    const configuration = this.#configuration(account);
    if (!configuration) throw storageError();
    return this.#snapshot(account, configuration);
  }

  /** Only the exact reserved v6 inbox can seed a legacy registration. */
  previewBinding(botId: string, signal?: AbortSignal) {
    return this.#mutateRuntime(async () => {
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
        this.#write('config-' + botId, configuration);
      }
      if (!account.policyInitialized) this.#write('account-' + botId, { ...account, policyInitialized: true }, true);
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
    this.#write('config-' + policy.botId, configuration, true);
    return configuration;
  }

  saveUnassigned(botId: string, snapshot: ReturnType<TelegramAccounts['bindingSnapshot']>, next: TelegramBotPolicy, signal?: AbortSignal) {
    return this.#mutateRuntime(() => {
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
        !current.needsAttention && current.generation === snapshot.generation && current.token === credential?.token;
    };
    if (!credential || !fence()) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
    await this.#verify(botId, new TelegramClient(credential.token, this.#fetcher, fence), signal);
    signal.throwIfAborted();
    if (!fence()) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
  }

  /** New assignment or explicitly confirmed move, including a held operation. */
  async claimBinding(botId: string, destination: Omit<TelegramOwner, 'assignmentId'>, snapshot: ReturnType<TelegramAccounts['bindingSnapshot']>, signal?: AbortSignal, setup?: ManagedTelegramSetup,
    transition?: { validate(): Promise<void>; replace?: TelegramReplacement }) {
    const observed = snapshot.reservation;
    const next = ownerOf({ ...destination, assignmentId: randomUUID() });
    return this.#mutateRuntime(async () => {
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
      const actual = this.reservation(botId);
      if (!sameAssignment(actual, observed)) throw new TelegramOwnershipError('Bot assignment changed. Select it again.');
      if (actual?.sessionId === next.sessionId && actual.sessionFile && actual.sessionFile !== next.sessionFile) {
        throw new TelegramOwnershipError('Bot assignment belongs to another session file. Check ownership before continuing.');
      }
      const replace = transition?.replace;
      const previous = replace && this.bindingSnapshot(replace.botId);
      if (replace && previous && (replace.botId === botId || actual?.sessionId === next.sessionId || replace.owner.sessionId !== next.sessionId ||
          (replace.owner.sessionFile && replace.owner.sessionFile !== next.sessionFile) ||
          !sameAssignment(previous.reservation, replace.owner) || previous.configuration.revision !== replace.revision ||
          previous.generation !== replace.generation)) {
        throw new TelegramOwnershipError('Current bot changed. Select it again.');
      }
      if (this.reservations().some(r => r.botId !== botId && r.botId !== replace?.botId && r.reservation.sessionId === next.sessionId)) {
        throw new TelegramOwnershipError('This session already has another bot assignment. Disconnect or repair it first.');
      }
      if (account.generation !== snapshot.generation || account.role !== snapshot.role) {
        throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
      }
      const held = this.#lockInfo('runtime-' + botId);
      if (held && (!observed || held.nonce !== snapshot.lock?.nonce)) {
        throw new TelegramOwnershipError('Telegram operation changed. Select the bot again.');
      }
      const configuration = this.#configuration(account);
      if (!account.policyInitialized || !configuration || configuration.revision !== snapshot.configuration.revision) {
        throw new TelegramOwnershipError('Telegram settings changed. Select the bot again.');
      }
      // Only local snapshot validation under the session writer and registry lock.
      if (transition) await transition.validate();
      signal?.throwIfAborted();
      // Never give the destination two owners. From here, interruption means
      // reconnect or finish setup, not rollback to a revoked assignment.
      if (replace) this.#delete('owner-' + replace.botId);
      this.#write('owner-' + botId, next, !!actual);
      if (held) this.#delete(held.name);
      const lock = this.#bindingLock(botId, next);
      const claim = { owner: next, configuration, close: lock.close, fence: () => lock.fence() && verifiedSetup() };
      TelegramAccounts.#agents.set(claim, { root: this.#root, botId, fence: claim.fence });
      return claim;
    }, signal);
  }

  /** Only for a stale local binding; never edit or release its new owner's state. */
  async detachMoved<T>(botId: string, former: TelegramOwner, detach: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.#mutateRuntime(async () => {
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
    await this.#mutateRuntime(async () => {
      if (!sameAssignment(this.reservation(botId), observed)) throw new TelegramOwnershipError('Bot assignment changed. Inspect it again.');
      this.#idle(botId, 'agent');
      if (!await isOrphan()) throw new TelegramOwnershipError('The assigned session still has this binding. Move the bot instead.');
      signal?.throwIfAborted();
      this.#delete('owner-' + botId);
    }, signal);
  }

  removalSnapshot(botId: string) {
    this.#ensure();
    const credential = this.#credential(botId);
    return { generation: credential?.generation, role: credential?.role, reservation: this.reservation(botId) };
  }

  /** Revoke the confirmed registration and assignment together; local detachment must precede credential deletion. */
  async removeRegistration(botId: string, observed: ReturnType<TelegramAccounts['removalSnapshot']>,
    detach: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    return this.#mutateRuntime(async () => {
      const actual = this.removalSnapshot(botId);
      if (actual.generation !== observed.generation || actual.role !== observed.role ||
          !sameAssignment(actual.reservation, observed.reservation)) {
        throw new TelegramOwnershipError('Telegram registration or assignment changed. Select the bot again.');
      }
      if (actual.role === 'manager') throw new TelegramOwnershipError('Remove creation accounts in the creation account settings.');
      this.#idle(botId, 'agent');
      if (!await detach()) return false;
      // Do not yield or honor cancellation between the committed detachment and registry cleanup.
      if (actual.reservation) this.#delete('owner-' + botId);
      if (actual.generation) this.#delete('account-' + botId);
      this.#removeConfiguration(botId);
      return true;
    }, signal);
  }

  remove(botId: string): void {
    this.#mutate(() => {
      const credential = this.#credential(botId);
      if (!credential) return;
      this.#idle(botId, credential.role);
      if (this.reservation(botId)) throw new Error('Unbind this Telegram account before removing it.');
      this.#delete('account-' + botId);
      if (credential.role === 'agent') this.#removeConfiguration(botId);
    });
  }

  // These are held locks, not proof of stale processes. Never recover based on PID or age alone.
  staleLocks(): TelegramLockInfo[] {
    this.#ensure();
    return readdirSync(this.#root).filter(name => /^(registry\.lock|management\.lock|runtime-[1-9]\d*)$/.test(name))
      .flatMap(name => this.#lockInfo(name) ?? []);
  }

  /** Verify the old operation stopped, or hold the matching session writer for reconnect. Registry recovery requires all profile writers stopped. */
  recoverLock(observed: TelegramLockInfo, owner?: TelegramOwner): void {
    const { name, nonce: key } = observed;
    const recover = () => {
      if (owner && (!name.startsWith('runtime-') || !matchesTelegramOwner(this.reservation(name.slice(8)), owner))) {
        throw new TelegramOwnershipError('Telegram assignment changed. Select the bot again.');
      }
      if (this.#lockInfo(name)?.nonce !== key) throw new TelegramOwnershipError('Telegram lock changed; inspect it again.');
      this.#delete(name);
    };
    if (name === 'registry.lock') { this.#ensure(); recover(); }
    else if (/^(management\.lock|runtime-[1-9]\d*)$/.test(name)) this.#mutate(recover);
    else throw new Error('Invalid Telegram lock name.');
  }

  /** Serialize authority-dependent local writes against explicit reassignment. No network waits here. */
  withAuthority<T>(authority: { fence(): boolean }, action: (policy: TelegramPolicyAuthority) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.#mutateRuntime(async () => {
      let active = true;
      const read = () => {
        const agent = TelegramAccounts.#agents.get(authority);
        if (!active || agent?.root !== this.#root || !agent.fence()) throw new TelegramOwnershipError('Telegram operation lost local authority.');
        return this.bindingSnapshot(agent.botId).configuration;
      };
      if (!authority.fence()) throw new TelegramOwnershipError('Telegram operation lost local authority.');
      try { return await action({ read, save: (revision, next) => this.#save(read(), revision, next) }); }
      finally { active = false; }
    }, signal);
  }

  #operationLock(name: string, stillOwned: () => boolean = () => true) {
    const lock = this.#lock(name);
    let closed = false;
    return {
      fence: () => {
        try {
          if (closed) return false;
          this.#ensure();
          return lock.owns() && stillOwned();
        } catch { return false; }
      },
      close: async () => {
        closed = true;
        // Serialize the ownership check and unlink with recovery and reacquisition.
        try { if (lock.owns()) await this.#mutateRuntime(lock.release); }
        catch { throw new TelegramLockCleanupError(); }
      },
    };
  }

  #bindingLock(botId: string, owner: TelegramOwner) {
    const expected = ownerOf(owner);
    const stillOwned = () => matchesTelegramOwner(this.reservation(botId), expected);
    if (!stillOwned()) throw new TelegramOwnershipError('Telegram bot was moved or disconnected. Choose a bot in /bot-config.');
    const lock = this.#operationLock('runtime-' + botId, stillOwned);
    TelegramAccounts.#agents.set(lock, { root: this.#root, botId, fence: lock.fence });
    return lock;
  }

  /** Local binding maintenance only; grants no authority to poll or publish. */
  lockBinding(botId: string, owner: TelegramOwner, signal?: AbortSignal): Promise<{ fence(): boolean; close(): Promise<void> }> {
    return this.#mutateRuntime(() => this.#bindingLock(botId, owner), signal);
  }

  async #verify(botId: string, client: TelegramClient, signal?: AbortSignal) {
    const identity = await client.getMe(signal);
    if (identity.botId !== botId) throw new TelegramOwnershipError('Telegram credential does not match the registered bot ID.');
    if ((await client.getWebhookInfo(signal)).active) throw new TelegramOwnershipError('Telegram webhook is active; polling was not started.');
    return identity;
  }

  async open(botId: string, owner?: TelegramOwner, signal?: AbortSignal): Promise<TelegramOperation> {
    const { credential, fence: ownsLock, close } = await this.#mutateRuntime(() => {
      const saved = this.#credential(botId);
      if (!saved) throw new Error('Telegram account is not registered.');
      if (saved.needsAttention) throw new Error('Telegram account needs explicit credential revalidation.');
      if (saved.role === 'agent' ? !owner : !!owner) throw new Error('Telegram account is not reserved for this operation.');
      const lock = owner ? this.#bindingLock(botId, owner) : this.#operationLock('management.lock');
      return { credential: saved, ...lock };
    }, signal);
    const fence = () => {
      try {
        if (signal?.aborted || !ownsLock()) return false;
        const current = this.#credential(botId);
        return current?.generation === credential.generation && current.token === credential.token && !current.needsAttention;
      } catch { return false; }
    };
    try {
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      const client = new TelegramClient(credential.token, this.#fetcher, fence);
      const identity = await this.#verify(botId, client, signal);
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      // Refresh descriptive identity only after verification, under the existing registry and operation fences.
      if (identity.name !== credential.name || identity.username !== credential.username) {
        await this.#mutateRuntime(() => {
          if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
          const current = this.#credential(botId)!;
          this.#write('account-' + botId, { ...current, name: identity.name, username: identity.username }, true);
        }, signal);
      }
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      const state = { identity, role: credential.role };
      const operation = { get identity() { return state.identity; }, client, fence, close };
      this.#operations.set(operation, state);
      if (owner) TelegramAccounts.#agents.set(operation, { root: this.#root, botId, fence: operation.fence });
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
    return this.#mutateRuntime(() => {
      this.#operation(operation, 'agent');
      const current = this.#agent(identity.botId);
      if (!current.avatarSetupPending) return false;
      delete current.avatarSetupPending;
      this.#write('account-' + identity.botId, current, true);
      return true;
    }, signal);
  }

  setManagerCreator(operation: TelegramOperation, creatorId: string): void {
    if (!positiveId(creatorId)) throw new Error('Invalid Telegram creator ID.');
    this.#mutate(() => {
      const { identity } = this.#operation(operation, 'manager');
      const manager = this.#credential(identity.botId);
      if (!manager || (manager.managerCreatorId && manager.managerCreatorId !== creatorId)) {
        throw new Error('Telegram manager is already paired to another creator.');
      }
      if (!manager.managerCreatorId) this.#write('account-' + identity.botId, { ...manager, managerCreatorId: creatorId }, true);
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

  managedBotLink(operation: TelegramOperation, suggestedUsername?: string, name?: string): string {
    this.#manager(operation);
    const nickname = managedBotNames[randomInt(managedBotNames.length)];
    suggestedUsername ??= 'pi_bots_' + nickname.toLowerCase() + '_' + randomInt(36 ** 5).toString(36).padStart(5, '0') + '_bot';
    if (!username(suggestedUsername)) throw new Error('Invalid suggested Telegram bot username.');
    // Telegram's web redirect can fail without prefilled registration details.
    const url = new URL('https://t.me/newbot/' + operation.identity.username + '/' + suggestedUsername);
    url.searchParams.set('name', name ?? nickname + ' · Pi Bots');
    return url.href;
  }

  async registerManaged(operation: TelegramOperation, update: TelegramUpdate, signal?: AbortSignal): Promise<RegisteredTelegramAccount | undefined> {
    if (update.kind !== 'managed_bot') return undefined;
    const manager = this.#manager(operation);
    if (update.botId === manager.botId) return undefined;
    if (update.creatorId !== manager.managerCreatorId) {
      // A verified update about a previously registered bot may report an
      // ownership change. Fence it without retrieving or adopting a token.
      return this.#mutate(() => {
        this.#manager(operation);
        if (signal?.aborted) throw new Error('Telegram managed registration cancelled.');
        const current = this.#credential(update.botId);
        if (!current || current.managedBy !== manager.botId) return undefined;
        if (current.needsAttention && current.managedUpdateId === update.updateId) return publicAccount(current);
        const next = { ...current, generation: randomUUID(), needsAttention: true, managedUpdateId: update.updateId };
        this.#write('account-' + update.botId, next, true);
        return publicAccount(next);
      });
    }
    const token = await operation.client.getManagedBotToken(update.botId, signal);
    if (!validToken(token)) throw new Error('Telegram returned an invalid managed credential.');
    this.#manager(operation);
    const identity = await new TelegramClient(token, this.#fetcher).getMe(signal);
    if (identity.botId !== update.botId) throw new Error('Managed Telegram credential does not match the event bot ID.');
    return this.#mutate(() => {
      if (signal?.aborted || this.#manager(operation).managerCreatorId !== update.creatorId) {
        throw new Error('Telegram managed registration lost local authority.');
      }
      const current = this.#credential(update.botId);
      if (current && (current.role !== 'agent' || (current.managedBy && current.managedBy !== manager.botId))) {
        throw new Error('Managed Telegram account conflicts with an existing registry owner.');
      }
      const registered = (credential: Credential): RegisteredTelegramAccount => ({
        ...publicAccount(credential),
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
      return registered(credential);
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
