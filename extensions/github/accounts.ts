import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { BotRegistry, type BotLockInfo, type BotOwner, matchesBotOwner, ownerOf, sameAssignment, storageError } from "../core/bot-ownership.ts";
import { ConfigError, onlyKeys, samePersistedValue } from "../core/model.ts";
import { type GitHubRegistration, isGitHubRegistration, isGitHubUuid } from "./model.ts";

export type GitHubSnapshot = {
  registration: GitHubRegistration;
  reservation?: BotOwner;
  lock?: BotLockInfo;
};

function changed() {
  return new ConfigError("GitHub registration, assignment or operation changed. Reopen /bot to check ownership.");
}

export class GitHubAccounts {
  readonly #store: BotRegistry;

  constructor(agentDir: string) {
    this.#store = new BotRegistry(agentDir, "github", isGitHubUuid);
  }

  #registration(botId: string): GitHubRegistration | undefined {
    if (!isGitHubUuid(botId)) throw storageError();
    const value = this.#store.read("config-" + botId, true);
    if (!value) return undefined;
    if (!isGitHubRegistration(value) || value.botId !== botId) throw storageError();
    return value;
  }

  #reservation(botId: string) {
    const value = this.#store.read("owner-" + botId);
    if (!value) return undefined;
    if (!onlyKeys(value, "sessionId", "sessionFile", "assignmentId") || !isGitHubUuid(value.assignmentId)) throw storageError();
    return ownerOf(value);
  }

  registryLock() {
    try { this.#store.ensure(true); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    return this.#store.lockInfo("registry.lock");
  }

  staleLocks() {
    return this.#store.staleLocks(true).filter(lock => lock.name === "registry.lock");
  }

  // This is a refusal check, not proof that all profile writers are stopped.
  canRecoverRegistryLock(observed: BotLockInfo) {
    return observed.name === "registry.lock" && this.operationStopped(observed);
  }

  operationStopped(observed: BotLockInfo) {
    if (observed.pid === process.pid || observed.pid > 0x7fffffff) return false;
    try { process.kill(observed.pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }

  recoverLock(observed: BotLockInfo) {
    const current = this.staleLocks()[0];
    if (!current || !samePersistedValue(current, observed) || !this.canRecoverRegistryLock(current)) throw changed();
    this.#store.recoverLock(current);
  }

  recoverOperation(expected: GitHubSnapshot, owner: BotOwner, fence: () => void) {
    const { lock, registration } = expected;
    if (!lock || lock.name !== "runtime-" + registration.botId || !isGitHubUuid(owner.assignmentId)) throw changed();
    this.#store.recoverLock(lock, owner, () => {
      fence();
      const current = this.#current(expected);
      if (!current.lock || !samePersistedValue(current.lock, lock) ||
        !matchesBotOwner(current.reservation, owner) || !this.operationStopped(current.lock)) throw changed();
    });
  }

  setupReservations() {
    this.#store.ensure();
    return this.#store.reservations();
  }

  list() {
    this.#store.ensure();
    return readdirSync(this.#store.root).filter(name => name.startsWith("config-") && isGitHubUuid(name.slice(7)))
      .sort().map(name => this.bindingSnapshot(name.slice(7)));
  }

  bindingSnapshot(botId: string): GitHubSnapshot {
    this.#store.ensure();
    const registration = this.#registration(botId);
    if (!registration) throw changed();
    return { registration, reservation: this.#reservation(botId), lock: this.#store.lockInfo("runtime-" + botId) };
  }

  #current(expected: GitHubSnapshot) {
    const current = this.bindingSnapshot(expected.registration.botId);
    if (!sameAssignment(current.reservation, expected.reservation) || current.lock?.nonce !== expected.lock?.nonce ||
      !samePersistedValue(current.registration, expected.registration)) throw changed();
    return current;
  }

  createVerified(draft: Omit<GitHubRegistration, "botId" | "revision">, signal?: AbortSignal) {
    const registration = { ...draft, botId: randomUUID(), revision: randomUUID() };
    return this.#store.mutateRuntime(() => {
      if (!isGitHubRegistration(registration) || this.#reservation(registration.botId) || this.#registration(registration.botId) ||
        this.#store.lockInfo("runtime-" + registration.botId)) throw storageError();
      this.#store.write("config-" + registration.botId, registration);
      return this.bindingSnapshot(registration.botId);
    }, signal);
  }

  /** Only a durable, writer-fenced adoption intent may call this entry point. */
  adopt(registration: GitHubRegistration, destination: BotOwner, fence: () => void, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      fence();
      if (!isGitHubRegistration(registration) || !isGitHubUuid(destination.assignmentId)) throw storageError();
      const botId = registration.botId;
      const owner = ownerOf(destination);
      const saved = this.#registration(botId);
      const reservation = this.#reservation(botId);
      if (this.#store.lockInfo("runtime-" + botId) || (reservation && !sameAssignment(reservation, owner)) ||
        (saved && (!reservation || !samePersistedValue(registration, saved)))) throw changed();
      // Reserve first so a partial adoption cannot look unassigned and be removed.
      if (!reservation) this.#store.prepareClaim(botId, owner, {})();
      if (!saved) this.#store.write("config-" + botId, registration);
      return this.bindingSnapshot(botId);
    }, signal);
  }

  claimBinding(expected: GitHubSnapshot, destination: BotOwner, fence: () => void, signal?: AbortSignal,
    replace?: GitHubSnapshot) {
    return this.#store.mutateRuntime(() => {
      fence();
      const current = this.#current(expected);
      if (current.reservation || current.lock || !isGitHubUuid(destination.assignmentId)) throw changed();
      const next = ownerOf(destination);
      const previous = replace && this.#current(replace);
      if (previous && (!previous.reservation || previous.lock || previous.reservation.sessionId !== next.sessionId ||
        previous.reservation.sessionFile !== next.sessionFile || previous.registration.botId === current.registration.botId)) throw changed();
      this.#store.prepareClaim(current.registration.botId, next, current, previous?.registration.botId)();
      return this.bindingSnapshot(current.registration.botId);
    }, signal);
  }

  moveOwnership(botId: string, revision: string, from: BotOwner, to: BotOwner, fence: () => void, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      fence();
      const current = this.bindingSnapshot(botId);
      if (current.registration.revision !== revision || current.lock ||
        !isGitHubUuid(from.assignmentId) || !isGitHubUuid(to.assignmentId)) throw changed();
      if (sameAssignment(current.reservation, to)) return current;
      if (!matchesBotOwner(current.reservation, from)) throw changed();
      this.#store.prepareClaim(botId, ownerOf(to), current)();
      return this.bindingSnapshot(botId);
    }, signal);
  }

  savePolicy(expected: GitHubSnapshot, draft: Omit<GitHubRegistration, "botId" | "revision">,
    fence: () => void, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      fence();
      const { registration, reservation, lock } = this.#current(expected);
      if (!reservation || lock) throw changed();
      const update = { ...draft, botId: registration.botId, revision: registration.revision };
      if (!isGitHubRegistration(update)) throw storageError();
      if (!samePersistedValue(update, registration)) {
        this.#store.write("config-" + registration.botId, { ...update, revision: randomUUID() }, true);
      }
      return this.bindingSnapshot(registration.botId);
    }, signal);
  }

  release(expected: GitHubSnapshot, fence: () => void, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      fence();
      const { registration, reservation, lock } = this.#current(expected);
      if (!reservation || lock) throw changed();
      this.#store.delete("owner-" + registration.botId);
    }, signal);
  }

  removeRegistration(expected: GitHubSnapshot, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const { registration, reservation, lock } = this.#current(expected);
      if (reservation || lock) throw changed();
      this.#store.removeConfiguration(registration.botId);
    }, signal);
  }

  open(expected: GitHubSnapshot, fence: () => void, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      fence();
      const { registration, reservation, lock } = this.#current(expected);
      if (!reservation || lock) throw changed();
      return this.#store.operationLock("runtime-" + registration.botId, () => {
        fence();
        const latest = this.bindingSnapshot(registration.botId);
        return sameAssignment(latest.reservation, reservation) && samePersistedValue(latest.registration, registration);
      });
    }, signal);
  }
}
