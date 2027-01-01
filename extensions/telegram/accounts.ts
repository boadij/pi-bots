import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import {
  BotRegistry, BotOwnershipError as TelegramOwnershipError, matchesBotOwner as matchesTelegramOwner,
  type BotLockInfo as TelegramLockInfo, type BotOwner as TelegramOwner,
  nonce, ownerOf, sameAssignment, sameBinding, sameCredential, storageError,
} from '../core/bot-ownership.ts';
import { archives, commitRemoval, finishRemoval, previewRemoval, removalStorageError, retiredAssignment } from './retirement.ts';
import { TelegramMailbox } from './mailbox.ts';
import { readTokenJournal, startToken, tokenActivation, tokenTarget, tokenWrites,
  type TokenActivation, type TokenJournal } from './token-transition.ts';
import { TelegramTopics, mailboxScope, validateTopics, type TopicScope, type TopicProvisioner, type TopicSnapshot, type TopicState } from './topics.ts';
import {
  confirmMode, fingerprint, modeJournal, modeTarget, modeWrites, remainingWrites, requireMode, savedOwner, startMode, topicState,
  type Conversion, type ModeJournal, type TelegramModeOptions, type TelegramModeSnapshot,
} from './mode.ts';
export type { TelegramModeOptions, TelegramModeSnapshot } from './mode.ts';
import { suggestBotName } from '../core/bot-name.ts';
import { object, onlyKeys, samePersistedValue, timestamp } from '../core/model.ts';
import { Inbox, sessionTranscript } from '../core/inbox.ts';
import { validTelegramBotConfiguration, type TelegramBotConfiguration, type TelegramBotPolicy } from './model.ts';
import { TelegramClient, authoredTelegramControl, type TelegramIdentity, type TelegramUpdate } from './telegram.ts';

export { TelegramOwnershipError, matchesTelegramOwner, type TelegramLockInfo, type TelegramOwner };
export { BotLockCleanupError as TelegramLockCleanupError } from '../core/bot-ownership.ts';
export type TelegramReplacement = { botId: string; owner: TelegramOwner; generation: string; revision: string };
export type TelegramMode = 'dedicated' | 'shared';
export type TelegramAccount = {
  /** Omitted by legacy descriptors only; registry reads always resolve the mode. */
  mode?: TelegramMode;
  modePending?: true;
  tokenPending?: true;
  botId: string; username: string; name?: string; role: 'agent' | 'manager'; managerCreatorId?: string; needsAttention?: boolean;
};
export type ManagedTelegramSetup = { managerId: string; creatorId: string; managerGeneration: string; generation: string; botId: string };
export type RegisteredTelegramAccount = TelegramAccount & { managedSetup?: ManagedTelegramSetup };
export type TelegramPolicyAuthority = {
  read(): TelegramBotConfiguration;
  save(expectedRevision: string, next: TelegramBotPolicy): TelegramBotConfiguration;
};
type Credential = TelegramAccount & { usernames?: readonly string[]; conversion?: Conversion; transition?: ModeJournal; rotation?: TokenJournal; tokenActivation?: TokenActivation; mode: TelegramMode; registrationId?: string; avatarSetupPending?: true; policyInitialized?: true; token: string; generation: string; managedBy?: string; managedUpdateId?: number };
export type TelegramOperation = {
  readonly identity: TelegramIdentity;
  readonly client: TelegramClient;
  fence(): boolean;
  close(): Promise<void>;
};

const positiveId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
const username = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(value);
const validToken = (value: unknown): value is string => typeof value === 'string' && /^\d{1,16}:[A-Za-z0-9_-]{1,128}$/.test(value);
function publicAccount({ mode, transition, rotation, botId, username, name, role, managerCreatorId, needsAttention }: Credential): TelegramAccount {
  return { mode, ...(transition && { modePending: true as const }), ...(rotation && { tokenPending: true as const }), botId, username, ...(name !== undefined && { name }), role, managerCreatorId, needsAttention };
}

export class TelegramAlreadyRegistered extends Error {
  readonly account: TelegramAccount;
  constructor(account: TelegramAccount) {
    super('Telegram account is already registered.');
    this.account = account;
  }
}

export class TelegramAccounts {
  readonly topics: TelegramTopics;
  readonly #agentDir: string;
  static readonly #agents = new WeakMap<object, { root: string; botId: string; fence(): boolean }>();
  readonly #store: BotRegistry;
  readonly #fetcher: typeof fetch;
  readonly #operations = new WeakMap<TelegramOperation, { identity: TelegramIdentity; role: TelegramAccount['role'] }>();

  constructor(agentDir: string, fetcher = fetch) {
    this.#agentDir = agentDir;
    this.#store = new BotRegistry(agentDir, 'telegram', positiveId);
    this.#fetcher = fetcher;
    this.topics = new TelegramTopics(agentDir, this.#store, new TelegramMailbox(agentDir), (botId, localOnly) => {
      const account = this.#shared(botId, localOnly);
      return { generation: account.generation, registrationId: account.registrationId,
        // The fingerprinted dormant policy supplies only a restriction, never grants.
        connectionWrites: () => this.#convertedConfiguration(account)?.policy.writesEnabled !== false };
    }, source => sameBinding(this.bindingSnapshot(source.botId), {
      reservation: source.owner, generation: source.generation, configuration: source,
    }));
  }

  #assertNotChanging(botId: string, orphan = false) {
    if (!positiveId(botId)) throw storageError();
    // Orphan maintenance remains possible when a credential cannot be read.
    // It cannot revive a transition: recovery also requires exact source files.
    let account;
    try { account = this.#store.read('account-' + botId, true); }
    catch (error) { if (orphan) return; throw error; }
    requireMode(account?.retirement === undefined, 'Reopen Telegram settings to finish local removal.');
    requireMode(!account?.rotation, 'Finish replacing the Telegram token first.');
    requireMode(!account?.transition && !account?.transitionToken, 'Finish the Telegram mode change first.');
  }

  #verifyDedicated(account: Credential, identity: TelegramIdentity) {
    requireMode(!account.conversion || identity.hasTopicsEnabled === false,
      'Verify Threaded Mode is off in BotFather before using this dedicated bot.');
  }

  #convertedConfiguration(account: Credential) {
    if (!account.conversion) return;
    const configuration = this.#store.read('config-' + account.botId, true);
    if (!validTelegramBotConfiguration(configuration) || fingerprint(configuration) !== account.conversion.dormant) throw storageError();
    return configuration;
  }

  modeSnapshot(botId: string): TelegramModeSnapshot {
    this.#store.ensure();
    const account = this.#credential(botId, true);
    requireMode(account?.role === 'agent' && !account.needsAttention, 'Select a verified Telegram agent bot.');
    requireMode(!account.rotation, 'Finish replacing the Telegram token first.');
    if (account.transition) return { ...account.transition.source, pending: account.transition.pending,
      ...(account.transition.repairedGeneration && { credentialGeneration: account.generation }) };
    const { mode, generation } = account;
    const source: TelegramModeSnapshot = { botId, mode, generation };
    if (mode === 'shared') {
      source.topics = this.topics.snapshot(botId);
      if (account.conversion) source.configuration = this.#convertedConfiguration(account);
    } else {
      const { configuration, reservation } = this.bindingSnapshot(botId);
      source.configuration = configuration;
      if (reservation) source.reservation = reservation;
      if (account.conversion) {
        const topics = this.#store.read('topics-' + botId, true);
        validateTopics(topics, botId);
        source.topics = { ...topics, generation };
      }
    }
    return source;
  }

  #modeAccount(expected: TelegramModeSnapshot) {
    const current = this.modeSnapshot(expected.botId);
    requireMode(samePersistedValue(current, expected), 'Telegram registration or ownership changed. Check the mode preview again.');
    const account = this.#credential(expected.botId, true);
    requireMode(account && account.generation === (expected.credentialGeneration ?? expected.generation) && !account.needsAttention);
    return account;
  }

  /** No poll or mutation during preview. Only a separate, exclusive operation can pair. */
  async inspectMode(expected: TelegramModeSnapshot, signal?: AbortSignal) {
    const account = this.#modeAccount(expected);
    const fence = () => {
      try { return !signal?.aborted && sameCredential(this.#modeAccount(expected), account); }
      catch { return false; }
    };
    const identity = await this.#verify(expected.botId, new TelegramClient(account.token, this.#fetcher, fence), signal);
    requireMode(fence());
    return identity;
  }

  async openModePairing(expected: TelegramModeSnapshot, signal?: AbortSignal): Promise<TelegramOperation> {
    const { botId } = expected;
    const { account, fence, close } = await this.#store.mutateRuntime(() => {
      const account = this.#modeAccount(expected);
      const policy = expected.configuration?.policy;
      requireMode(!account.transition && !(expected.mode === 'shared' ? expected.topics?.operator :
        policy?.operatorId && policy.chats[policy.operatorId]), 'This Telegram operator is already paired.');
      this.#idle(botId, 'agent');
      return { account, ...this.#store.operationLock('runtime-' + botId, () =>
        !signal?.aborted && sameCredential(this.#modeAccount(expected), account)) };
    }, signal);
    try {
      const client = new TelegramClient(account.token, this.#fetcher, fence);
      const identity = await this.#verify(botId, client, signal);
      requireMode(fence());
      return { client, identity, fence, close };
    } catch (error) { await close(); throw error; }
  }

  /** The caller owns lifecycle and writer checks, and settles the source operation before entry. */
  async beginMode(expected: TelegramModeSnapshot, options: TelegramModeOptions, signal?: AbortSignal) {
    const { botId } = expected;
    const { account, lock } = await this.#store.mutateRuntime(() => {
      const account = this.#modeAccount(expected);
      this.#idle(botId, 'agent');
      requireMode(!this.#store.lockInfo('avatar-' + botId), 'Wait for the Telegram avatar update or recover its lock before changing mode.');
      const journal = account.transition ?? startMode(this.modeSnapshot(botId), options);
      const { session, paused, operatorId } = journal.pending;
      requireMode(paused === options.paused && operatorId === options.operatorId &&
        samePersistedValue({ session }, { session: options.session }) && options.fence());
      if (session) {
        savedOwner(session);
        this.topics.checkModeSlot(this.#store, botId, session);
      }
      if (!account.transition) {
        remainingWrites(this.#store, journal);
        this.#writeCredential({ ...account, transition: journal });
      }
      return { account: { ...account, transition: journal }, lock: this.#store.operationLock('runtime-' + botId) };
    }, signal);
    const { attemptId, targetGeneration, session } = account.transition.pending;
    let verified = false;
    const current = () => {
      requireMode(lock.fence() && !signal?.aborted && options.fence());
      const saved = this.#credential(botId, true);
      requireMode(saved?.transition?.pending.attemptId === attemptId && sameCredential(saved, account) && !saved.needsAttention);
      if (session) {
        savedOwner(session);
        this.topics.checkModeSlot(this.#store, botId, session);
      }
      return saved.transition;
    };
    const fence = () => {
      try { current(); return true; } catch { return false; }
    };
    const save = (journal: ModeJournal) => this.#writeCredential({ ...account, transition: journal });
    const mutate = <T>(action: (journal: ModeJournal) => T) => this.#store.mutateRuntime(() => action(current()), signal);
    const prepared = () => {
      const journal = current();
      requireMode(verified && !journal.commit && session && journal.pending.prepared);
      return journal.pending.prepared;
    };
    // Only the existing prepare/recovery protocol is exposed, not shared routing or activation.
    const topics = new TelegramTopics(this.#agentDir, this.#store, new TelegramMailbox(this.#agentDir),
      () => ({ generation: targetGeneration, registrationId: prepared().registrationId }), () => false, {
        read: () => topicState(prepared()),
        save: (state: TopicState) => {
          const journal = current();
          requireMode(!journal.commit && prepared().registrationId === state.registrationId);
          journal.pending.prepared = { ...state, generation: targetGeneration };
          save(journal);
        },
      });
    const transition = () => { requireMode(session); return { session, fence }; };
    return {
      client: new TelegramClient(account.token, this.#fetcher, fence), fence, close: lock.close,
      submit: () => mutate(journal => {
        requireMode(!journal.pending.submitted && !journal.pending.confirmed && !journal.repairedGeneration,
          'Verify Threaded Mode before continuing. Do not retry the change.');
        journal.pending.submitted = true;
        save(journal);
      }),
      // Only after verified unchanged source, never after a target confirmation.
      cancel: () => mutate(journal => {
        requireMode(!journal.pending.confirmed);
        requireMode(!journal.repairedGeneration,
          'This mode change remains frozen after credential repair. Finish the change or remove the registration.');
        this.#writeCredential({ ...account, transition: undefined });
      }),
      // Fresh provider evidence is required again on every resumed operation.
      confirm: () => mutate(journal => {
        if (!journal.pending.confirmed) {
          confirmMode(journal);
          save(journal);
        }
        verified = true;
      }),
      prepare: (name: string, transport: TopicProvisioner) => topics.prepare(prepared(), transition(), name, transport),
      recover: (id: string, decision: Parameters<TelegramTopics['recover']>[3]) =>
        topics.recover(prepared(), transition(), id, decision),
      observeRecovery: (control: Parameters<TelegramTopics['observeRecovery']>[1]) =>
        topics.observeRecovery(prepared(), control, fence),
      finish: () => mutate(journal => {
        requireMode(verified);
        const first = !journal.commit;
        journal.pending.committing = true;
        journal.commit ??= { since: new Date().toISOString(), revision: randomUUID(), writesEnabled: modeWrites(journal.source) };
        const target = modeTarget(journal);
        if (first) save(journal);
        const writes = remainingWrites(this.#store, journal);
        if (target.mode === 'shared' && session) {
          const snapshot = { ...target.files.topics, generation: targetGeneration };
          const link = snapshot.links.find(l => l.assignment)!;
          new TelegramMailbox(this.#agentDir).initialize(mailboxScope(snapshot, link), fence);
        }
        requireMode(fence());
        for (const write of writes) write();
        const shared = target.mode === 'shared';
        this.#writeCredential({ ...account, mode: target.mode, generation: targetGeneration,
          registrationId: shared ? target.files.topics.registrationId : undefined, conversion: target.conversion, usernames: undefined,
          policyInitialized: shared ? undefined : true, avatarSetupPending: undefined, tokenActivation: undefined, transition: undefined });
      }),
    };
  }

  async #tokenContext(botId: string) {
    const account = this.#credential(botId, true);
    requireMode(account?.role === 'agent', 'Select a Telegram agent bot to replace its token.');
    const { transition, rotation, generation, mode } = account;
    const source = rotation?.source ?? (transition ? {
      reservation: transition.source.reservation, configuration: transition.source.configuration,
      topics: transition.source.topics && topicState(transition.source.topics),
    } : {
      reservation: this.reservation(botId),
      configuration: mode === 'shared' ? this.#convertedConfiguration(account) : this.#configuration(account),
      topics: mode === 'shared' ? this.topics.registration(botId, account.registrationId!) :
        account.conversion ? this.#store.read('topics-' + botId, true) as TopicState : undefined,
    });
    const assignments = source.topics?.links.filter(link => link.assignment) ?? [];
    const provisional = assignments.filter(link => link.assignment!.provisional).length;
    const pendingTopics = source.topics?.attempts.filter(attempt => attempt.status === 'pending').length ?? 0;
    const pendingRenames = source.topics?.links.filter(link => link.rename?.generation === generation).length ?? 0;
    const blockers = new Set<string>();
    let dedicatedPaused = rotation?.paused ?? transition?.pending.paused;
    let projectionAssignmentId = rotation?.projectionAssignmentId;
    let setupIncomplete = rotation?.setupIncomplete;
    const exceptional = new Set(assignments.filter(link => link.assignment!.provisional).map(link => link.sessionId));
    if (!transition) {
      if (provisional) blockers.add('Save and promote unfinished sessions, or retire them in Sessions.');
      if (pendingTopics) blockers.add('Recover or explicitly abandon pending topic creation in Sessions.');
      for (const owner of [...assignments.filter(link => !link.assignment!.provisional), ...(source.reservation ? [source.reservation] : [])]) {
        if (!owner.sessionFile || sessionTranscript(owner.sessionFile, owner.sessionId) !== 'saved') {
          exceptional.add(owner.sessionId);
          blockers.add('Verify the exact saved session or disconnect its assignment in Sessions.');
          continue;
        }
        try { this.topics.checkModeSlot(this.#store, botId, { sessionId: owner.sessionId, sessionFile: owner.sessionFile }); }
        catch (error) {
          if (!(error instanceof TelegramOwnershipError)) throw error;
          exceptional.add(owner.sessionId);
          blockers.add('Repair the conflicting Telegram session assignment in Sessions.');
        }
      }
      const owner = source.reservation;
      if (!rotation?.installed && owner?.sessionFile && !blockers.size) {
        const state = await new Inbox(this.#agentDir, owner.sessionId, owner.sessionFile).peekState();
        const binding = state?.telegram;
        const prior = account.tokenActivation?.assignmentId === owner.assignmentId ? account.tokenActivation : undefined;
        const projected = binding?.config.assignmentId === owner.assignmentId;
        const priorProjection = prior?.projectionAssignmentId ?? prior?.source.assignmentId;
        if (!source.configuration || !binding || binding.config.botId !== botId || binding.config.privateTopicId ||
            state?.sessionFile !== owner.sessionFile || (!projected && binding.config.assignmentId !== priorProjection)) {
          exceptional.add(owner.sessionId);
          blockers.add('Open the exact saved dedicated session to finish setup, or disconnect it in Sessions.');
        } else {
          const paused = projected ? !binding.active : prior!.paused;
          // Keep the durable inactive flag for both states, but do not
          // count or project an exact never-activated source as paused.
          const unfinished = paused && !binding.activatedAt ? true : undefined;
          const projection = projected ? undefined : priorProjection;
          if (rotation && (paused !== rotation.paused || projection !== rotation.projectionAssignmentId ||
              (rotation.setupIncomplete && !unfinished))) {
            exceptional.add(owner.sessionId);
            blockers.add('Dedicated projection changed after fencing. Remove the frozen registration if it cannot be restored.');
          } else {
            dedicatedPaused = paused;
            setupIncomplete = unfinished;
            projectionAssignmentId = projection;
          }
        }
      }
    }
    const count = assignments.length + Number(!!source.reservation);
    const configuration = source.configuration && { ...source.configuration, policy: { ...source.configuration.policy, metadata: undefined } };
    const snapshot = {
      botId, mode, generation, count, eligible: transition ? 0 : count - exceptional.size,
      exceptional: transition ? count : exceptional.size,
      provisional, paused: assignments.filter(link => link.assignment!.paused).length + Number(!!source.reservation && dedicatedPaused === true && !setupIncomplete),
      setupIncomplete: !!setupIncomplete,
      pendingTopics, pendingRenames, modeAttempt: transition?.pending.attemptId,
      modeSubmitted: transition?.pending.submitted, modeCommitting: transition?.pending.committing,
      pending: !!rotation, installed: !!rotation?.installed, blockers: [...blockers],
      scope: fingerprint({ reservation: source.reservation, configuration, topics: source.topics &&
        { ...source.topics, links: source.topics.links.map(({ title: _title, observedEdit: _observedEdit, managed: _managed, ...link }) => link) },
        transition, rotation, dedicatedPaused, setupIncomplete, projectionAssignmentId, attention: account.needsAttention, managed: account.managedUpdateId }),
    };
    return { account, source, dedicatedPaused, projectionAssignmentId, setupIncomplete, snapshot };
  }

  /** Read-only administrative preview. No credential, inbox payload or routing grant leaves the registry. */
  async tokenSnapshot(botId: string) {
    this.#store.ensure();
    const { snapshot } = await this.#store.mutateRuntime(() => this.#tokenContext(botId));
    return { ...snapshot, runtimeLock: this.#store.lockInfo('runtime-' + botId), avatarLock: this.#store.lockInfo('avatar-' + botId) };
  }

  /**
   * Once pending, the credential is fenced even when an existing exclusive
   * operation has not released its lock. Retry after cooperative release.
   * Before install a retry needs the candidate again; after install it does not.
   */
  async replaceToken(expected: Awaited<ReturnType<TelegramAccounts['tokenSnapshot']>>, input?: string, signal?: AbortSignal) {
    const { botId, runtimeLock: _runtime, avatarLock: _avatar, ...scope } = expected;
    const read = async () => {
      const current = await this.#tokenContext(botId);
      requireMode(samePersistedValue(current.snapshot, { botId, ...scope }),
        'Telegram token scope changed. Open the replacement preview again.');
      requireMode(!current.snapshot.blockers.length, current.snapshot.blockers.join(' '));
      return current;
    };
    const previous = await this.#store.mutateRuntime(read, signal);
    const token = input === undefined && previous.account.rotation?.installed ? previous.account.token : input?.trim();
    requireMode(validToken(token), 'Enter a valid replacement Telegram bot token.');
    requireMode(!previous.account.rotation?.installed || token === previous.account.token,
      'Finish the installed Telegram credential before selecting a different token.');
    const identity = await this.#verify(botId, new TelegramClient(token, this.#fetcher), signal);
    if (!previous.account.transition) {
      if (previous.account.mode === 'shared') requireMode(identity.hasTopicsEnabled && identity.hasTopicSidebar !== false,
        'Verify Threaded Mode and the topic sidebar in BotFather.');
      else requireMode(identity.hasTopicsEnabled !== true &&
        (!previous.account.conversion || identity.hasTopicsEnabled === false), 'Verify Threaded Mode is off in BotFather.');
    }
    return this.#store.mutateRuntime(async () => {
      const { account, source, dedicatedPaused, projectionAssignmentId, setupIncomplete } = await read();
      signal?.throwIfAborted();
      requireMode(sameCredential(account, previous.account));
      const updated = { ...account, username: identity.username, name: identity.name,
        usernames: account.mode === 'dedicated' ? identity.usernames : undefined, needsAttention: undefined };
      const result = (credential: Credential) => ({ pending: !!credential.rotation, account: publicAccount(credential) });
      const held = () => this.#store.lockInfo('runtime-' + botId) || this.#store.lockInfo('avatar-' + botId);
      if (account.transition) {
        requireMode(!held(), 'Wait for the Telegram operation to release its lock, or recover the verified stopped lock.');
        if (token !== account.token) {
          updated.generation = randomUUID();
          updated.token = token;
          updated.transition = { ...account.transition, repairedGeneration: updated.generation };
        }
        this.#writeCredential(updated);
        return result(updated);
      }
      if (!account.rotation && token === account.token) {
        this.#writeCredential({ ...updated, needsAttention: account.needsAttention });
        return result({ ...updated, needsAttention: account.needsAttention });
      }
      requireMode(account.rotation?.installed || token !== account.token, 'Enter the new Telegram token, not the previous credential.');
      let rotation = account.rotation;
      if (!rotation) {
        rotation = startToken(botId, account.mode, account.generation, source, dedicatedPaused, projectionAssignmentId, setupIncomplete);
        tokenWrites(this.#store, rotation);
        this.#writeCredential({ ...account, rotation });
      }
      if (held()) return result({ ...account, rotation });
      if (!rotation.installed) {
        rotation = { ...rotation, since: new Date().toISOString(), installed: true };
        this.#writeCredential({ ...updated, token, rotation, generation: rotation.targetGeneration });
      }
      const writes = tokenWrites(this.#store, rotation);
      const { files, activation } = tokenTarget(rotation);
      if (account.mode === 'shared' && files.topics) {
        const snapshot = { ...files.topics, generation: rotation.targetGeneration };
        const mailbox = new TelegramMailbox(this.#agentDir);
        for (const link of snapshot.links) {
          if (link.assignment) mailbox.initialize(mailboxScope(snapshot, link), () => true);
        }
      }
      for (const write of writes) write();
      if (tokenWrites(this.#store, rotation).length) throw storageError();
      const committed = { ...updated, token, generation: rotation.targetGeneration, rotation: undefined,
        tokenActivation: activation, policyInitialized: files.configuration && account.mode === 'dedicated' ? true as const : account.policyInitialized };
      this.#writeCredential(committed);
      const saved = this.#credential(botId);
      requireMode(saved && sameCredential(saved, committed));
      return result(saved);
    }, signal);
  }

  #shared(botId: string, localOnly = false) {
    const credential = this.#credential(botId);
    if (credential?.mode !== 'shared' || !credential.registrationId || (!localOnly && credential.needsAttention)) throw new TelegramOwnershipError('Verify the shared Telegram registration.');
    return { ...credential, registrationId: credential.registrationId };
  }

  #writeCredential(account: Credential, replace = true) {
    const { token, ...fields } = account;
    const pending = account.transition ?? account.rotation;
    if (pending) {
      this.#store.write('account-' + account.botId, { ...fields, transitionToken: token, checksum: fingerprint(pending) }, replace);
      return;
    }
    // Older runtimes require a top-level token. Never expose a shared token in that format.
    this.#store.write('account-' + account.botId, account.mode === 'shared' ? { ...fields, sharedToken: token } : account, replace);
  }

  #credential(botId: string, inspect = false): Credential | undefined {
    if (!positiveId(botId)) throw new Error('Invalid Telegram bot ID.');
    const value = this.#store.read('account-' + botId, true);
    if (!value) return undefined;
    requireMode(value.retirement === undefined, 'Reopen Telegram settings to finish local removal.');
    if (!value.transition && !value.rotation && Buffer.byteLength(JSON.stringify(value)) > 65536) throw storageError();
    const mode = value.mode === undefined ? 'dedicated' : value.mode;
    if (mode !== 'dedicated' && mode !== 'shared') throw storageError();
    const { registrationId, generation, role, managerCreatorId, needsAttention, managedBy, managedUpdateId, policyInitialized, avatarSetupPending, name, usernames } = value;
    if (value.transition !== undefined && value.rotation !== undefined) throw storageError();
    const changing = value.transition !== undefined || value.rotation !== undefined;
    const token = changing ? value.transitionToken : mode === 'shared' ? value.sharedToken : value.token;
    if (changing ? (role !== 'agent' || value.token !== undefined || value.sharedToken !== undefined) :
        (value.transitionToken !== undefined || value.checksum !== undefined)) throw storageError();
    if (mode === 'shared' ? (!nonce(registrationId) || role !== 'agent' || value.token !== undefined ||
        policyInitialized !== undefined || managerCreatorId !== undefined) :
        (registrationId !== undefined || value.sharedToken !== undefined)) throw storageError();
    if (value.botId !== botId || !username(value.username) || !validToken(token) || !nonce(generation) ||
      (role !== 'agent' && role !== 'manager') || (managerCreatorId !== undefined && !positiveId(managerCreatorId)) ||
      (policyInitialized !== undefined && (role !== 'agent' || policyInitialized !== true)) ||
      (avatarSetupPending !== undefined && (role !== 'agent' || avatarSetupPending !== true)) ||
      (managedBy !== undefined && !positiveId(managedBy)) ||
      (managedUpdateId !== undefined && (typeof managedUpdateId !== 'number' || !Number.isSafeInteger(managedUpdateId) || managedUpdateId < 0)) ||
      (needsAttention !== undefined && typeof needsAttention !== 'boolean')) throw storageError();
    if (usernames !== undefined && (!Array.isArray(usernames) ||
        !usernames.every(alias => username(alias) && alias === alias.toLowerCase()) ||
        !usernames.includes(value.username.toLowerCase()) || new Set(usernames).size !== usernames.length)) throw storageError();
    const transition = value.transition !== undefined ? modeJournal(value.transition, value.checksum, botId, generation, mode) : undefined;
    const rotation = value.rotation !== undefined ? readTokenJournal(value.rotation, value.checksum, botId, mode, generation) : undefined;
    if (rotation) {
      if (!inspect) throw new TelegramOwnershipError('Finish replacing the Telegram token first.');
      if (mode === 'shared' && rotation.source.topics?.registrationId !== registrationId) throw storageError();
      tokenWrites(this.#store, rotation);
    }
    const activation = tokenActivation(value.tokenActivation);
    if (activation) {
      const projection = activation.projectionAssignmentId ?? activation.source.assignmentId;
      if (mode !== 'dedicated' || role !== 'agent' || !policyInitialized ||
        !samePersistedValue(activation.source, this.#store.read('disconnected-' + botId + '-' + activation.source.assignmentId) ?? {}) ||
        !samePersistedValue({ ...activation.source, assignmentId: projection },
          this.#store.read('disconnected-' + botId + '-' + projection) ?? {})) throw storageError();
    }
    if (transition && !inspect) throw new TelegramOwnershipError('Finish the Telegram mode change first.');
    if (transition) {
      if (mode === 'shared' ? transition.source.topics?.registrationId !== registrationId :
          !policyInitialized || !!transition.source.configuration?.policy.assignmentFenced !== (!!value.conversion || this.wasRemoved(botId) || this.#hasDisconnectedOwner(botId))) throw storageError();
      remainingWrites(this.#store, transition);
    }
    const marker = value.conversion;
    if (marker !== undefined) {
      if (role !== 'agent' || !object(marker) || !onlyKeys(marker, 'registrationId', 'dormant', 'activation') ||
          !nonce(marker.registrationId) || typeof marker.dormant !== 'string') throw storageError();
      const activation = marker.activation;
      if (activation !== undefined && (mode !== 'dedicated' || !object(activation) ||
          !onlyKeys(activation, 'assignmentId', 'paused', 'since') || !nonce(activation.assignmentId) ||
          typeof activation.paused !== 'boolean' || !timestamp(activation.since))) throw storageError();
      const topics = transition ? transition.source.topics && topicState(transition.source.topics) : this.#store.read('topics-' + botId, true);
      validateTopics(topics, botId);
      const config = transition ? transition.source.configuration : this.#store.read('config-' + botId, true);
      if (!validTelegramBotConfiguration(config) || config.policy.botId !== botId || topics.registrationId !== marker.registrationId ||
          (mode === 'dedicated' ? (!policyInitialized || !config.policy.assignmentFenced || topics.links.some(l => l.assignment) ||
            topics.attempts.some(a => a.status === 'pending') || marker.dormant !== fingerprint(topics)) :
            (registrationId !== marker.registrationId || marker.dormant !== fingerprint(config) ||
              (!transition && this.#store.reservation(botId))))) throw storageError();
    } else if (transition ? (mode === 'dedicated' ? transition.source.topics : transition.source.configuration) :
        this.#store.read((mode === 'dedicated' ? 'topics-' : 'config-') + botId, true)) throw storageError();
    return { ...(transition && { transition }), ...(rotation && { rotation }), ...(activation && { tokenActivation: activation }), ...(marker && { conversion: marker as Conversion }), botId, username: value.username, usernames, name: typeof name === 'string' && name.length <= 512 && !/[\uD800-\uDFFF]/u.test(name) ? name : undefined,
      role, mode, ...(nonce(registrationId) && { registrationId }), token, generation, managerCreatorId, needsAttention, managedBy, managedUpdateId, policyInitialized, avatarSetupPending };
  }

  #configuration(account: Credential): TelegramBotConfiguration | undefined {
    const value = this.#store.read('config-' + account.botId, true);
    if (!value && !account.policyInitialized) return undefined;
    if (!validTelegramBotConfiguration(value) || value.policy.botId !== account.botId) throw storageError();
    const required = !!account.conversion || this.wasRemoved(account.botId);
    if ((!value.policy.assignmentFenced && required) ||
        (value.policy.assignmentFenced && !required && !this.#hasDisconnectedOwner(account.botId))) throw storageError();
    return value;
  }

  #agent(botId: string) {
    const account = this.#credential(botId);
    if (account?.role !== 'agent' || account.mode === 'shared' || account.needsAttention) throw new TelegramOwnershipError('Select a verified agent bot. Replace its token if verification is required.');
    return account;
  }

  #defaults(botId: string): TelegramBotConfiguration {
    return { revision: randomUUID(), policy: { botId, ...(this.wasRemoved(botId) && { assignmentFenced: true as const }), writesEnabled: true, senders: {}, chats: {} } };
  }

  // A crash before publishing a shared credential or after removing it can
  // strand an empty registration. Never inherit its pairing or overwrite evidence.
  #emptyOrphan(botId: string) {
    const orphan = this.#store.read('topics-' + botId, true);
    if (!orphan) return false;
    if (!nonce(orphan.registrationId) || this.#store.read('config-' + botId, true)) throw storageError();
    const { links, attempts } = this.topics.registration(botId, orphan.registrationId);
    if (links.length || attempts.length) throw storageError();
    return true;
  }

  #register(account: Credential, current?: Credential) {
    const { botId } = account;
    if (current?.conversion) account.conversion = current.conversion;
    if (!current) {
      this.#idle(botId, account.role);
      if (this.reservation(botId)) throw new TelegramOwnershipError('Repair the existing Telegram reservation before registering this bot.');
      const orphan = this.#emptyOrphan(botId);
      if (orphan && account.mode !== 'shared') throw storageError();
      if (account.mode === 'shared') {
        if (account.role !== 'agent' || this.#store.read('config-' + botId, true)) throw storageError();
        account.registrationId = randomUUID();
        this.#store.write('topics-' + botId, { botId, registrationId: account.registrationId, links: [], attempts: [] }, orphan);
      } else if (account.role === 'agent') {
        // Never adopt an orphan left by interrupted registration or deletion.
        this.#store.write('config-' + botId, this.#defaults(botId), true);
        account.policyInitialized = true;
      }
      if (account.role === 'agent') account.avatarSetupPending = true;
    } else if (current.mode === 'shared') {
      delete account.avatarSetupPending;
      if (!current.registrationId) throw storageError();
      // Management notifications revoke live access immediately via needsAttention;
      // they never rebind existing mailbox cursors to a new credential generation.
      if (account.needsAttention) account.generation = current.generation;
      else {
        const state = this.topics.registration(botId, current.registrationId);
        const { links, attempts } = state;
        if (links.some(link => link.assignment)) {
          throw new TelegramOwnershipError('Disconnect every shared session, including paused sessions, before replacing this token.');
        }
        if (attempts.some(attempt => attempt.status === 'pending')) {
          throw new TelegramOwnershipError('Recover or explicitly abandon pending topic creation before replacing this token.');
        }
        // The idle import path has no rotation journal. Revoke destructive
        // automation before publishing the new credential, never afterwards.
        if (state.cleanup) {
          delete state.cleanup;
          delete state.cleanupSaved;
          this.#store.write('topics-' + botId, state, true);
        }
      }
      account.registrationId = current.registrationId;
    } else if (current.role === 'agent' && !account.needsAttention && this.#configuration(current)) account.policyInitialized = true;
    this.#writeCredential(account, !!current);
  }

  #idle(botId: string, role: TelegramAccount['role']) {
    if (this.#store.lockInfo('runtime-' + botId) || (role === 'manager' && this.#store.lockInfo('management.lock'))) {
      throw new TelegramOwnershipError('A Telegram operation holds this bot. Stop the other listener before moving or editing it.');
    }
  }

  list(): TelegramAccount[] {
    this.#store.ensure();
    return readdirSync(this.#store.root).filter(name => name.startsWith('account-')).sort().flatMap(name => {
      const botId = name.slice(8);
      if (this.#store.read(name, true)?.retirement !== undefined) {
        if (!positiveId(botId)) throw storageError();
        this.#store.mutate(() => finishRemoval(this.#store, botId));
      }
      const credential = this.#credential(botId, true);
      return credential ? [publicAccount(credential)] : [];
    });
  }

  reservation(botId: string, options?: { readOnly?: boolean }) { return this.#store.reservation(botId, options); }
  reservations() { return this.#store.reservations(); }

  async importToken(token: string, options: { role?: TelegramAccount['role']; mode?: TelegramMode; replaceBotId?: string; signal?: AbortSignal } = {}) {
    token = token.trim();
    if (!validToken(token)) throw new Error('Invalid Telegram bot token format.');
    this.#store.ensure();
    const removed = readdirSync(this.#store.root).filter(n => n.startsWith('retired-'));
    const previous = options.replaceBotId === undefined ? undefined : this.#credential(options.replaceBotId);
    if (options.replaceBotId !== undefined && !previous) throw new Error('Telegram account to replace is not registered.');
    const identity = await new TelegramClient(token, this.#fetcher).getMe(options.signal);
    if (previous && (identity.botId !== previous.botId || (options.role && previous.role !== options.role))) {
      throw new Error('Replacement must verify as the same Telegram account and role.');
    }
    return this.#store.mutate(() => {
      if (options.signal?.aborted) throw new Error('Telegram registration cancelled.');
      const current = this.#credential(identity.botId);
      if (!previous && archives(this.#store, identity.botId).some(r => !removed.includes('retired-' + identity.botId + '-' + r.id))) {
        throw new TelegramOwnershipError('Telegram registration changed. Import the bot again.');
      }
      if (!previous && current?.role === 'agent' && options.role !== 'manager') {
        throw new TelegramAlreadyRegistered(publicAccount(current));
      }
      if (current?.generation !== previous?.generation || current?.needsAttention !== previous?.needsAttention ||
          current?.managedUpdateId !== previous?.managedUpdateId) throw new Error('Telegram account is already registered or changed; reselect it before replacing credentials.');
      const role = previous?.role ?? options.role ?? 'agent';
      const mode = previous?.mode ?? options.mode ?? 'dedicated';
      if ((options.mode && mode !== options.mode) || (mode !== 'dedicated' && (mode !== 'shared' || role !== 'agent'))) {
        throw new TelegramOwnershipError('Telegram registration mode cannot be changed.');
      }
      if (current) this.#idle(identity.botId, role);
      const credential: Credential = {
        botId: identity.botId, username: identity.username, name: identity.name, role, mode, token, generation: randomUUID(),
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
      const account = this.#credential(botId);
      if (account?.role !== 'agent' || account.mode === 'shared') throw new Error('Telegram agent account is not registered.');
      if (this.retired(botId, expected.assignmentId)) throw new TelegramOwnershipError('This Telegram assignment was removed.');
      this.topics.prepareSlot(this.#store, expected);
      if (this.reservations().some(r => r.botId !== botId && r.reservation.sessionId === expected.sessionId)) {
        throw new TelegramOwnershipError('This session already has another bot assignment.');
      }
      const actual = this.reservation(botId);
      if (!actual && this.#hasDisconnectedOwner(botId) && !this.#configuration(this.#agent(botId))?.policy.assignmentFenced) {
        throw new TelegramOwnershipError('Reopen Telegram settings to finish disconnecting the old assignment.');
      }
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
      this.#assertNotChanging(botId);
      if (!matchesTelegramOwner(this.reservation(botId), ownerOf(owner))) throw new Error('Telegram reservation owner changed.');
      this.#idle(botId, 'agent');
      this.#store.delete('owner-' + botId);
    });
  }

  #snapshot(account: Credential, configuration: TelegramBotConfiguration) {
    const reservation = this.reservation(account.botId);
    const activation = account.conversion?.activation;
    const accessRevision = account.conversion && this.#store.read('topics-' + account.botId, true)?.accessRevision;
    return { generation: account.generation, role: account.role, reservation,
      ...(nonce(accessRevision) && { accessRevision }),
      ...(activation && activation.assignmentId === reservation?.assignmentId && { modeActivation: activation }),
      ...(account.tokenActivation && account.tokenActivation.assignmentId === reservation?.assignmentId && { tokenActivation: account.tokenActivation }),
      lock: this.#store.lockInfo('runtime-' + account.botId), configuration };
  }

  bindingSnapshot(botId: string) {
    this.#store.ensure();
    const account = this.#agent(botId);
    if (!account.policyInitialized) throw storageError();
    const configuration = this.#configuration(account);
    if (!configuration) throw storageError();
    if (!configuration.policy.assignmentFenced && this.#hasDisconnectedOwner(botId)) {
      throw new TelegramOwnershipError('Reopen Telegram settings to finish disconnecting the old assignment.');
    }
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
        if (!validTelegramBotConfiguration(configuration) || configuration.policy.assignmentFenced) throw storageError();
        this.#store.write('config-' + botId, configuration);
      }
      if (!configuration.policy.assignmentFenced && this.#hasDisconnectedOwner(botId)) {
        if (this.reservation(botId)) throw storageError();
        // The atomic owner retirement is already authoritative. Until this
        // repair completes, no new owner can claim the unfenced legacy policy.
        configuration = { revision: randomUUID(), policy: { ...configuration.policy, assignmentFenced: true } };
        this.#store.write('config-' + botId, configuration, true);
      }
      if (!account.policyInitialized) this.#store.write('account-' + botId, { ...account, policyInitialized: true }, true);
      return this.#snapshot(account, configuration);
    }, signal);
  }

  #save(previous: TelegramBotConfiguration, expectedRevision: string, policy: TelegramBotPolicy) {
    if (previous.revision !== expectedRevision) throw new TelegramOwnershipError('Telegram settings changed. Select the bot again.');
    if (previous.policy.assignmentFenced !== policy.assignmentFenced || previous.policy.botId !== policy.botId || !validTelegramBotConfiguration({ revision: expectedRevision, policy })) throw storageError();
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
      if (current.configuration.revision !== snapshot.configuration.revision) {
        throw new TelegramOwnershipError('Telegram settings changed. Select the bot again.');
      }
      const previous = current.configuration.policy;
      if (!previous.writesEnabled && next.writesEnabled) {
        throw new TelegramOwnershipError('Connect the bot before enabling Telegram sends and feedback.');
      }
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
      return !signal.aborted && current?.role === 'agent' && current.mode !== 'shared' && current.role === snapshot.role &&
        !current.needsAttention && current.generation === snapshot.generation && sameCredential(current, credential);
    };
    if (!credential || !fence()) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
    const identity = await this.#verify(botId, new TelegramClient(credential.token, this.#fetcher, fence), signal);
    this.#verifyDedicated(credential, identity);
    signal.throwIfAborted();
    if (!fence()) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
  }

  /** New assignment or explicitly confirmed move, including a held operation. */
  async claimBinding(botId: string, destination: Omit<TelegramOwner, 'assignmentId'>, snapshot: ReturnType<TelegramAccounts['bindingSnapshot']>, signal?: AbortSignal, setup?: ManagedTelegramSetup,
    transition?: { validate(): Promise<void>; replace?: TelegramReplacement; replaceTopic?: TopicScope }, assignmentId?: string) {
    const observed = snapshot.reservation;
    // Automatic_switch moves supply the UUID prepared in the destination
    // projection before this commit; interactive claims mint their own.
    const next = ownerOf({ ...destination, assignmentId: assignmentId ?? randomUUID() });
    return this.#store.mutateRuntime(async () => {
      const account = this.#agent(botId);
      if (assignmentId && this.retired(botId, assignmentId)) throw new TelegramOwnershipError('This Telegram assignment was removed.');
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
      if (transition?.replace && transition.replaceTopic) throw storageError();
      const releaseTopic = this.topics.prepareSlot(this.#store, next, transition?.replaceTopic);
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
      if (!account.policyInitialized || !configuration || configuration.revision !== snapshot.configuration.revision ||
          (!configuration.policy.assignmentFenced && this.#hasDisconnectedOwner(botId))) {
        throw new TelegramOwnershipError('Telegram settings changed. Select the bot again.');
      }
      // Only local snapshot validation under the session writer and registry lock.
      if (transition) await transition.validate();
      signal?.throwIfAborted();
      releaseTopic?.();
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
      this.topics.prepareSlot(this.#store, former);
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
      this.#assertNotChanging(botId, true);
      if (!sameAssignment(this.reservation(botId), observed)) throw new TelegramOwnershipError('Bot assignment changed. Inspect it again.');
      this.#idle(botId, 'agent');
      if (!await isOrphan()) throw new TelegramOwnershipError('The assigned session still has this binding. Move the bot instead.');
      signal?.throwIfAborted();
      this.#store.delete('owner-' + botId);
    }, signal);
  }

  #hasDisconnectedOwner(botId: string) {
    return readdirSync(this.#store.root).some(name => {
      const prefix = 'disconnected-' + botId + '-';
      if (!name.startsWith(prefix)) return false;
      const row = this.#store.read(name);
      const owner = row && ownerOf(row);
      if (owner?.assignmentId !== name.slice(prefix.length) || !owner.sessionFile) throw storageError();
      return true;
    });
  }

  dedicatedSession(botId: string) {
    const account = this.#credential(botId);
    if (account?.role !== 'agent' || account.mode !== 'dedicated') return;
    const owner = this.reservation(botId);
    if (!owner) return;
    const configuration = this.#configuration(account);
    return { generation: account.generation, owner, revision: configuration?.revision, policy: configuration?.policy };
  }

  disconnectDedicated(botId: string, expected: NonNullable<ReturnType<TelegramAccounts['dedicatedSession']>>,
    fence: () => boolean, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.dedicatedSession(botId);
      if (!current || current.generation !== expected.generation || current.revision !== expected.revision ||
          !sameAssignment(current.owner, expected.owner) || !current.owner.sessionFile || !fence()) {
        throw new TelegramOwnershipError('Cannot verify this exact saved assignment. Inspect Sessions again.');
      }
      this.#store.retire('owner-' + botId, 'disconnected-' + botId + '-' + current.owner.assignmentId);
    }, signal);
  }

  credentialChanging(botId: string) {
    if (!positiveId(botId)) throw storageError();
    this.#store.ensure();
    // A hold only denies authority. Even a partially published journal must
    // prevent an owner from interpreting intermediate files as detachment.
    const account = this.#store.read('account-' + botId, true);
    return account?.rotation !== undefined || account?.transition !== undefined;
  }

  wasRemoved(botId: string) {
    if (!positiveId(botId)) throw storageError();
    this.#store.ensure();
    return this.#store.read('account-' + botId, true)?.retirement !== undefined || archives(this.#store, botId).length > 0;
  }

  retired(botId: string, assignmentId: string) {
    if (!positiveId(botId) || !nonce(assignmentId)) throw storageError();
    this.#store.ensure();
    const owner = this.#store.read('disconnected-' + botId + '-' + assignmentId);
    if (owner && ownerOf(owner).assignmentId !== assignmentId) throw storageError();
    return !!owner || this.topics.retired(botId, assignmentId) || retiredAssignment(this.#store, botId, assignmentId);
  }

  #previewRemoval(botId: string) {
    try { return this.#inspectRemoval(botId); }
    catch (error) {
      if (error instanceof TelegramOwnershipError) throw error;
      throw removalStorageError();
    }
  }

  #inspectRemoval(botId: string) {
    this.#store.ensure();
    const account = this.#credential(botId, true);
    const reservation = this.reservation(botId);
    if (account?.role === 'manager') throw new TelegramOwnershipError('Remove creation accounts in the creation account settings.');
    if (!account && !reservation) throw new TelegramOwnershipError('Telegram registration changed. Select the bot again.');
    const source = account?.transition?.source;
    const rotating = account?.rotation?.source;
    let topics = rotating?.topics ?? (source?.topics && topicState(source.topics));
    if (!source && !rotating) {
      if (account?.mode === 'shared' || account?.conversion) {
        const value = this.#store.read('topics-' + botId, true);
        validateTopics(value, botId);
        if (account.mode === 'shared' && (reservation || value.registrationId !== account.registrationId)) throw storageError();
        topics = value;
      } else if (this.#store.read('topics-' + botId, true)) throw storageError();
      if (account?.mode === 'dedicated') this.#configuration(account);
      if (!account) {
        const config = this.#store.read('config-' + botId, true);
        if (config && (!validTelegramBotConfiguration(config) || config.policy.botId !== botId)) throw storageError();
      }
    }
    const preview = previewRemoval(this.#store, botId, account, source ? source.reservation : rotating ? rotating.reservation : reservation, topics);
    if (rotating) {
      preview.snapshot.uncertain = true;
      preview.retirement.uncertain = true;
    }
    return preview;
  }

  removalSnapshot(botId: string) {
    return this.#previewRemoval(botId).snapshot;
  }

  async retireRegistration(botId: string, observed: ReturnType<TelegramAccounts['removalSnapshot']>, signal?: AbortSignal) {
    await this.#store.mutateRuntime(() => {
      const current = this.#previewRemoval(botId);
      if (!samePersistedValue(current.snapshot, observed)) {
        throw new TelegramOwnershipError('Telegram registration or assignment changed. Check the removal preview again.');
      }
      commitRemoval(this.#store, current);
    }, signal);
  }

  remove(botId: string): void {
    this.#store.mutate(() => {
      const credential = this.#credential(botId);
      if (!credential) {
        if (this.#emptyOrphan(botId)) {
          this.#idle(botId, 'agent');
          this.#store.delete('topics-' + botId);
        }
        return;
      }
      this.#idle(botId, credential.role);
      if (this.reservation(botId)) throw new Error('Unbind this Telegram account before removing it.');
      if (credential.role === 'manager') {
        this.#store.delete('account-' + botId);
        return;
      }
      const preview = this.#previewRemoval(botId);
      const topics = preview.retirement.topics;
      if (topics && (topics.links.length || topics.attempts.length)) throw new TelegramOwnershipError('Telegram topic history remains.');
      commitRemoval(this.#store, preview);
    });
  }

  staleLocks() { return this.#store.staleLocks(); }
  receiverClaimed(botId: string) { return !!this.#store.lockInfo('runtime-' + botId); }
  recoverLock(observed: TelegramLockInfo, owner?: TelegramOwner) {
    // A prior dedicated assignment is not authority to displace a mode operation.
    this.#store.recoverLock(observed, owner, owner && observed.name.startsWith('runtime-')
      ? () => this.#assertNotChanging(observed.name.slice(8)) : undefined);
  }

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
    this.#assertNotChanging(botId);
    if (this.#store.read('topics-' + botId, true) && this.#credential(botId)?.mode !== 'dedicated') throw storageError();
    const stillOwned = () => {
      this.#assertNotChanging(botId);
      return matchesTelegramOwner(this.reservation(botId), expected);
    };
    if (!stillOwned()) throw new TelegramOwnershipError('Telegram bot was moved or disconnected. Choose a bot in /bot.');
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

  /** Only the newly registered managed bot may use the live, verified creator instead of pairing. */
  pairManagedTopic(setup: ManagedTelegramSetup, fence: () => boolean) {
    const target = this.topics.snapshot(setup.botId);
    return this.topics.pair(target, setup.creatorId, () => {
      const current = this.#shared(setup.botId);
      const manager = this.#credential(setup.managerId);
      return !target.accessRevision && current.generation === setup.generation && current.managedBy === setup.managerId &&
        manager?.role === 'manager' && !manager.needsAttention && manager.generation === setup.managerGeneration &&
        manager.managerCreatorId === setup.creatorId && fence();
    });
  }

  #identityClient(expected: Credential, fence: () => boolean) {
    return new TelegramClient(expected.token, this.#fetcher, fence, async ({ botId, name, username, usernames }, signal) => {
      const current = () => {
        const saved = this.#credential(expected.botId);
        if (!saved || botId !== expected.botId || saved.mode !== expected.mode || saved.role !== expected.role ||
            saved.registrationId !== expected.registrationId || !sameCredential(saved, expected) || !fence()) {
          throw new TelegramOwnershipError('Telegram account operation lost local authority.');
        }
        return saved;
      };
      const matches = (saved: Credential) => saved.name === name && saved.username === username &&
        (saved.mode !== 'dedicated' || samePersistedValue(saved.usernames ?? [], usernames));
      if (matches(current())) return;
      await this.#store.mutateRuntime(() => {
        const saved = current();
        if (!matches(saved)) this.#writeCredential({ ...saved, name, username, usernames: saved.mode === 'dedicated' ? usernames : undefined });
      }, signal);
    });
  }

  /** Session-owned shared calls require their own scope fence, independent of receiver ownership. */
  sharedClient(botId: string, generation: string, fence: () => boolean) {
    const credential = this.#shared(botId);
    if (credential.generation !== generation) throw new TelegramOwnershipError('Shared Telegram credential changed.');
    this.topics.registration(botId, credential.registrationId);
    const current = () => {
      try { return fence() && sameCredential(this.#shared(botId), credential); } catch { return false; }
    };
    return this.#identityClient(credential, current);
  }

  async openReceiver(botId: string, generation: string, signal?: AbortSignal, pairing?: TopicSnapshot): Promise<TelegramOperation> {
    const lock = await this.#store.mutateRuntime(() => {
      const current = this.topics.snapshot(botId);
      if (current.generation !== generation || (pairing && (current.operator ||
          current.accessRevision !== pairing.accessRevision || current.registrationId !== pairing.registrationId))) {
        throw new TelegramOwnershipError('Shared Telegram registration or access changed.');
      }
      const credential = this.#shared(botId);
      return this.#store.operationLock('runtime-' + botId, () =>
        !signal?.aborted && sameCredential(this.#shared(botId), credential) &&
        this.topics.snapshot(botId).accessRevision === current.accessRevision);
    }, signal);
    try {
      const client = this.sharedClient(botId, generation, lock.fence);
      const identity = await this.#verify(botId, client, signal);
      if (!identity.hasTopicsEnabled) throw new TelegramOwnershipError('Enable private topics for this Telegram bot before receiving.');
      if (!lock.fence()) throw new TelegramOwnershipError('Telegram receiver lost local authority.');
      return { identity, client, ...lock };
    } catch (error) { await lock.close(); throw error; }
  }

  async open(botId: string, owner?: TelegramOwner, signal?: AbortSignal): Promise<TelegramOperation> {
    const { credential, fence: ownsLock, close } = await this.#store.mutateRuntime(() => {
      const saved = this.#credential(botId);
      if (!saved || saved.mode === 'shared') throw new Error('Telegram account is not registered.');
      if (saved.needsAttention) throw new Error('Telegram account needs explicit credential revalidation.');
      if (saved.role === 'agent' ? !owner : !!owner) throw new Error('Telegram account is not reserved for this operation.');
      const lock = owner ? this.#bindingLock(botId, owner) : this.#store.operationLock('management.lock');
      return { credential: saved, ...lock };
    }, signal);
    const ownedCredential = () => {
      try {
        if (signal?.aborted || !ownsLock()) return;
        const current = this.#credential(botId);
        if (current && !current.needsAttention && current.mode === credential.mode && current.role === credential.role &&
            current.registrationId === credential.registrationId && sameCredential(current, credential)) return current;
      } catch { /* The operation has no authority if its credential cannot be read. */ }
    };
    const fence = () => !!ownedCredential();
    try {
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      const client = this.#identityClient(credential, fence);
      const identity = await this.#verify(botId, client, signal);
      this.#verifyDedicated(credential, identity);
      if (!fence()) throw new TelegramOwnershipError('Telegram account operation lost local authority.');
      const state = { identity, role: credential.role };
      // The registry is the cross-process handoff for verified addresses; the
      // owner retains its own capability checks, client, assignment and poll.
      const currentIdentity = () => {
        const identity = state.identity;
        const saved = owner && ownedCredential();
        if (!saved?.usernames) return identity;
        return { ...identity, name: saved.name, username: saved.username, usernames: saved.usernames };
      };
      const operation = { get identity() { return currentIdentity(); }, client, fence, close };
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

  /** Bot-wide profile access is independent of session and receiver claims. */
  profile(botId: string, live: () => boolean) {
    const expected = this.#credential(botId);
    if (expected?.role !== 'agent' || expected.needsAttention) throw new TelegramOwnershipError('Verify the Telegram registration.');
    const current = () => {
      const account = this.#credential(botId);
      if (!account || account.role !== expected.role || account.mode !== expected.mode ||
          account.registrationId !== expected.registrationId || account.needsAttention ||
          !sameCredential(account, expected) || !live()) {
        throw new TelegramOwnershipError('Telegram profile authority changed. Reopen settings.');
      }
      return account;
    };
    const fence = () => {
      try { return !!current(); } catch { return false; }
    };
    const { username, name, mode } = expected;
    const client = this.#identityClient(expected, fence);
    return {
      identity: { botId, username, name, mode },
      fence,
      client: {
        getMe: (signal: AbortSignal) => client.getMe(signal),
        getProfileDescriptions: (signal: AbortSignal) => client.getProfileDescriptions(signal),
      },
      claimAvatar: async (signal: AbortSignal) => {
        const lock = await this.#claimAvatar(botId, current, false, signal);
        if (!lock) return;
        const avatar = this.#identityClient(expected, lock.fence);
        return { ...lock, client: {
          getMe: () => avatar.getMe(signal),
          setProfilePhoto: (bytes: Buffer) => avatar.setProfilePhoto(bytes, signal),
        } };
      },
    };
  }

  /** Automatic shared setup still requires the exact saved, active assignment. */
  async claimSharedAvatar(scope: TopicScope, registrationId: string, live: () => boolean, signal: AbortSignal) {
    const { botId, generation } = scope;
    if (!this.#shared(botId).avatarSetupPending) return;
    const current = () => {
      const account = this.#shared(botId);
      const assignment = this.topics.current(scope);
      if (account.registrationId !== registrationId || account.generation !== generation || assignment.provisional ||
          assignment.paused || signal.aborted || !live() ||
          sessionTranscript(scope.sessionFile, scope.sessionId) !== 'saved') {
        throw new TelegramOwnershipError('Telegram avatar authority changed.');
      }
      return account;
    };
    return this.#claimAvatar(botId, current, true, signal);
  }

  #claimAvatar(botId: string, current: () => Credential, automatic: boolean, signal: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      signal.throwIfAborted();
      const account = current();
      if (automatic && !account.avatarSetupPending) return;
      const name = 'avatar-' + botId;
      if (this.#store.lockInfo(name)) {
        if (automatic) return;
        throw new TelegramOwnershipError('Avatar update in progress or unconfirmed. Check the profile and avatar lock.');
      }
      if (account.avatarSetupPending) {
        delete account.avatarSetupPending;
        this.#writeCredential(account);
      }
      return this.#store.operationLock(name, () => !signal.aborted && sameCredential(current(), account));
    }, signal);
  }

  /** Consume the one-shot first-connection opportunity before any remote mutation. */
  async claimDedicatedAvatarSetup(operation: TelegramOperation, signal: AbortSignal) {
    const { identity } = this.#operation(operation, 'agent');
    if (!this.#credential(identity.botId)?.avatarSetupPending) return;
    return this.#claimAvatar(identity.botId, () => {
      this.#operation(operation, 'agent');
      return this.#agent(identity.botId);
    }, true, signal);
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

  managedBotLink(operation: TelegramOperation, suggestedUsername?: string, name?: string): string {
    this.#manager(operation);
    const { nickname, displayName } = suggestBotName();
    suggestedUsername ??= 'pi_bots_' + nickname.toLowerCase() + '_' + randomInt(36 ** 5).toString(36).padStart(5, '0') + '_bot';
    if (!username(suggestedUsername)) throw new Error('Invalid suggested Telegram bot username.');
    // Telegram's web redirect can fail without prefilled registration details.
    const url = new URL('https://t.me/newbot/' + operation.identity.username + '/' + suggestedUsername);
    url.searchParams.set('name', name ?? displayName);
    return url.href;
  }

  async registerManaged(operation: TelegramOperation, update: TelegramUpdate, signal?: AbortSignal, mode: TelegramMode = 'dedicated'): Promise<RegisteredTelegramAccount | undefined> {
    if (update.kind !== 'managed_bot') return undefined;
    if (mode !== 'dedicated' && mode !== 'shared') throw storageError();
    const manager = this.#manager(operation);
    if (update.botId === manager.botId || this.wasRemoved(update.botId)) return undefined;
    if (update.creatorId !== manager.managerCreatorId) {
      // A verified update about a previously registered bot may report an
      // ownership change. Fence it without retrieving or adopting a token.
      return this.#store.mutate(() => {
        this.#manager(operation);
        if (signal?.aborted) throw new Error('Telegram managed registration cancelled.');
        const current = this.#credential(update.botId);
        if (!current || current.managedBy !== manager.botId) return undefined;
        if (current.needsAttention && current.managedUpdateId === update.updateId) return publicAccount(current);
        const next = { ...current, generation: current.mode === 'shared' ? current.generation : randomUUID(),
          needsAttention: true, managedUpdateId: update.updateId };
        this.#writeCredential(next);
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
      if (this.wasRemoved(update.botId)) return undefined;
      const current = this.#credential(update.botId);
      const topics = current && this.#store.read('topics-' + update.botId, true);
      // A creator event can still flag a changed owner above, but must never
      // bootstrap the creator again after explicit operator revocation.
      if (current && topics?.accessRevision) return publicAccount(current);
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
      if (current?.managedUpdateId === update.updateId && (current.token === token || current.needsAttention)) {
        return current.mode === 'shared' ? publicAccount(current) : registered(current);
      }
      const credential: Credential = {
        ...(current ?? { botId: identity.botId, role: 'agent', mode, token }),
        name: identity.name, username: identity.username, usernames: undefined,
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
