import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export type BotOwner = { sessionId: string; sessionFile?: string; assignmentId: string };
export type BotLockInfo = { name: string; nonce: string; pid: number };

export const nonce = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export class RegistryBusy extends Error {}
export class BotOwnershipError extends Error {}
export class BotLockCleanupError extends Error {
  constructor() { super('Bot runtime lock cleanup failed; confirm the old operation stopped before explicit local recovery.'); }
}
export const storageError = () => new Error('Bot account storage is invalid, unsafe or unavailable.');

function protect(stat: BigIntStats, directory: boolean) {
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw storageError();
}

function sameFile(expected: BigIntStats, actual: BigIntStats) {
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino;
}

function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function directory(path: string, readOnly: boolean) {
  if (!readOnly) {
    try { mkdirSync(path, { mode: 0o700 }); syncDirectory(dirname(path)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw storageError();
    }
  }
  protect(lstatSync(path, { bigint: true }), true);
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
  protect(entry, false);
  // Windows requires a trusted private profile: Node does not expose ACL
  // validation or atomic no-follow opens on that platform.
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try { fd = openSync(path, flags); } catch { throw storageError(); }
  try {
    const stat = fstatSync(fd, { bigint: true });
    protect(stat, false);
    if (!sameFile(entry, stat) || (!configuration && stat.size > 65536n) ||
      (!localLinks(path, stat) && fstatSync(fd, { bigint: true }).nlink !== 1n)) throw storageError();
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)));
    const current = lstatSync(path, { bigint: true });
    protect(current, false);
    if (!sameFile(stat, current) || !value || typeof value !== 'object' || Array.isArray(value)) throw storageError();
    return value as Record<string, unknown>;
  } catch { throw storageError(); } finally { closeSync(fd); }
}

export function ownerOf(value: Record<string, unknown>): BotOwner {
  const { sessionId, sessionFile, assignmentId } = value;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || sessionId.includes('\0') || sessionId.includes('\n') || sessionId.includes('\r') ||
    (sessionFile !== undefined && (typeof sessionFile !== 'string' || !isAbsolute(sessionFile) || sessionFile.includes('\0'))) ||
    !nonce(assignmentId)) throw storageError();
  return { sessionId, ...(sessionFile === undefined ? {} : { sessionFile }), assignmentId };
}

export function matchesBotOwner(actual: BotOwner | undefined, expected: BotOwner) {
  return actual?.sessionId === expected.sessionId && actual.assignmentId === expected.assignmentId &&
    (actual.sessionFile === undefined || actual.sessionFile === expected.sessionFile);
}

export function sameAssignment(actual: BotOwner | undefined, expected: BotOwner | undefined) {
  return actual?.sessionId === expected?.sessionId && actual?.sessionFile === expected?.sessionFile &&
    actual?.assignmentId === expected?.assignmentId;
}

type BindingVersion = { generation: string; reservation?: BotOwner; configuration: { revision: string } };
export function sameBinding(current: BindingVersion, expected: BindingVersion) {
  return current.generation === expected.generation && current.configuration.revision === expected.configuration.revision &&
    sameAssignment(current.reservation, expected.reservation);
}

type Credential = { generation: string; token: string };
export function sameCredential(current: Credential, expected?: Credential) {
  return current.generation === expected?.generation && current.token === expected.token;
}

export class BotRegistry {
  readonly #telegram: boolean;
  readonly #base: string;
  readonly root: string;
  readonly #validId: (id: unknown) => boolean;
  readonly #pathId: (id: string) => boolean;

  constructor(agentDir: string, provider: 'telegram' | 'discord' | 'slack' | 'github', validId: (id: unknown) => boolean) {
    this.#telegram = provider === 'telegram';
    this.#base = join(agentDir, 'pi-bots');
    this.root = join(this.#base, provider);
    this.#validId = validId;
    // Numeric registries discover even out-of-range IDs so damaged assignments fail closed.
    this.#pathId = provider === 'slack' || provider === 'github' ? validId : id => /^[1-9]\d*$/.test(id);
  }

  read(name: string, configuration = false) {
    return read(join(this.root, name), configuration);
  }

  ensure(readOnly = false) {
    directory(this.#base, readOnly);
    directory(this.root, readOnly);
  }

  write(name: string, value: object, replace = false) {
    const temp = join(this.root, '.tmp-' + randomUUID());
    const target = join(this.root, name);
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
      if (replace) renameSync(temp, target);
      else { linkSync(temp, target); unlinkSync(temp); }
      syncDirectory(this.root);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* No temporary file or storage unavailable. */ }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (name === 'registry.lock') throw new RegistryBusy('Bot registry is busy; check local ownership if it persists.');
        throw new Error('Bot account or operation is already claimed.');
      }
      throw storageError();
    }
  }

  /** Atomically move a validated record to an unused name under registry.lock. */
  retire(name: string, evidence: string) {
    if (this.read(evidence)) throw storageError();
    try { renameSync(join(this.root, name), join(this.root, evidence)); syncDirectory(this.root); }
    catch { throw storageError(); }
  }

  delete(name: string) {
    try { unlinkSync(join(this.root, name)); syncDirectory(this.root); } catch { throw storageError(); }
  }

  removeConfiguration(botId: string) {
    if (!this.#validId(botId)) throw new Error('Invalid bot ID.');
    try { unlinkSync(join(this.root, 'config-' + botId)); }
    catch (error) {
      if (absent(error)) return;
      throw new Error('Bot registration removed, but local configuration cleanup is incomplete.');
    }
    syncDirectory(this.root);
  }

  lockInfo(name: string): BotLockInfo | undefined {
    const value = read(join(this.root, name));
    if (!value) return undefined;
    const { nonce: key, pid } = value;
    if (!nonce(key) || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw storageError();
    return { name, nonce: key, pid };
  }

  #lock(name: string) {
    const key = randomUUID();
    this.write(name, { nonce: key, pid: process.pid });
    return {
      owns: () => this.lockInfo(name)?.nonce === key,
      release: () => { if (this.lockInfo(name)?.nonce === key) this.delete(name); },
    };
  }

  mutate<T>(action: () => T): T {
    this.ensure();
    const lock = this.#lock('registry.lock');
    try { return action(); } finally { lock.release(); }
  }

  async mutateRuntime<T>(action: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const deadline = performance.now() + 1000;
    for (;;) {
      signal?.throwIfAborted();
      this.ensure();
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

  reservation(botId: string, { readOnly = false } = {}): BotOwner | undefined {
    if (!this.#validId(botId)) throw new Error('Invalid bot ID.');
    this.ensure(readOnly);
    const value = read(join(this.root, 'owner-' + botId));
    return value && ownerOf(value);
  }

  // Ownership must remain inspectable even when an account credential is missing or damaged.
  reservations(): { botId: string; reservation: BotOwner }[] {
    this.ensure();
    return readdirSync(this.root).filter(name => name.startsWith('owner-') && this.#pathId(name.slice(6))).sort().flatMap(name => {
      const botId = name.slice(6);
      const reservation = this.reservation(botId);
      return reservation ? [{ botId, reservation }] : [];
    });
  }

  #operationName(name: string) {
    return (this.#telegram && name.startsWith('avatar-') && this.#validId(name.slice(7))) ||
      name === 'management.lock' || (name.startsWith('runtime-') && this.#pathId(name.slice(8)));
  }

  // These are held locks, not proof of stale processes. Never recover based on PID or age alone.
  staleLocks(readOnly = false): BotLockInfo[] {
    this.ensure(readOnly);
    return readdirSync(this.root).filter(name => name === 'registry.lock' || this.#operationName(name))
      .flatMap(name => this.lockInfo(name) ?? []);
  }

  /** Verify the old operation stopped, or hold the matching session writer for reconnect. Registry recovery requires all profile writers stopped. */
  recoverLock(observed: BotLockInfo, owner?: BotOwner, fence?: () => void): void {
    const { name, nonce: key } = observed;
    const recover = () => {
      fence?.();
      if (owner && (!name.startsWith('runtime-') || !matchesBotOwner(this.reservation(name.slice(8)), owner))) {
        throw new BotOwnershipError('Bot assignment changed. Select the bot again.');
      }
      if (this.lockInfo(name)?.nonce !== key) throw new BotOwnershipError('Bot lock changed; inspect it again.');
      this.delete(name);
    };
    if (name === 'registry.lock') { this.ensure(); recover(); }
    else if (this.#operationName(name)) this.mutate(recover);
    else throw new Error('Invalid bot lock name.');
  }

  operationLock(name: string, stillOwned: () => boolean = () => true) {
    if (!this.#operationName(name)) throw new Error('Invalid bot lock name.');
    const lock = this.#lock(name);
    let closed = false;
    return {
      fence: () => {
        try {
          if (closed) return false;
          this.ensure();
          return lock.owns() && stillOwned();
        } catch { return false; }
      },
      close: async () => {
        closed = true;
        // Serialize the ownership check and unlink with recovery and reacquisition.
        try { if (lock.owns()) await this.mutateRuntime(lock.release); }
        catch { throw new BotLockCleanupError(); }
      },
    };
  }

  /** Validate and commit under the same registry lock, allowing only local validation between. */
  prepareClaim(botId: string, next: BotOwner, snapshot: { reservation?: BotOwner; lock?: BotLockInfo }, replace?: string) {
    if (replace && !this.#validId(replace)) throw new Error('Invalid bot ID.');
    const observed = snapshot.reservation;
    const actual = this.reservation(botId);
    if (!sameAssignment(actual, observed)) throw new BotOwnershipError('Bot assignment changed. Select it again.');
    if (actual?.sessionId === next.sessionId && actual.sessionFile && actual.sessionFile !== next.sessionFile) {
      throw new BotOwnershipError('Bot assignment belongs to another session file. Check ownership before continuing.');
    }
    if (this.reservations().some(r => r.botId !== botId && r.botId !== replace && r.reservation.sessionId === next.sessionId)) {
      throw new BotOwnershipError('This session already has another bot assignment. Disconnect or repair it first.');
    }
    const held = this.lockInfo('runtime-' + botId);
    if (held && (!observed || held.nonce !== snapshot.lock?.nonce)) {
      throw new BotOwnershipError('Bot operation changed. Select the bot again.');
    }
    return () => {
      // Never give the destination two owners. From here, interruption means
      // reconnect or finish setup, not rollback to a revoked assignment.
      if (replace) this.delete('owner-' + replace);
      this.write('owner-' + botId, next, !!actual);
      if (held) this.delete(held.name);
    };
  }
}
