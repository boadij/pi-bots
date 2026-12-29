import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { Type, type Static, type TProperties } from 'typebox';
import { Check } from 'typebox/value';
import { BotOwnershipError, BotRegistry, ownerOf, storageError } from '../core/bot-ownership.ts';
import { Inbox, sessionTranscript, type SessionWriterInfo } from '../core/inbox.ts';
import { timestamp } from '../core/model.ts';
import type { TelegramMailbox, TelegramMailboxScope } from './mailbox.ts';
import type { TelegramObservation } from './model.ts';
import { archiveAccess, recordRevokedCreation, retiredAccessAssignment, revokedTopic } from './retirement.ts';
import type { TelegramReplacement } from './accounts.ts';

const record = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const key = Type.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' });
const id = Type.String({ pattern: '^[1-9][0-9]*$' });
const thread = Type.Integer({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER });
const title = Type.String({ minLength: 1, maxLength: 128 });
const session = { sessionId: Type.String(), sessionFile: Type.String() };
const operator = record({ chatId: id, since: Type.String(), revision: key });
const provisional = Type.Optional(record({ nonce: key, pid: Type.Integer({ minimum: 1, maximum: 0x7fffffff }) }));
const assignment = record({
  provisional, savedObserved: Type.Optional(Type.Literal(true)),
  assignmentId: key, revision: key, since: Type.String(), paused: Type.Boolean(),
  writesEnabled: Type.Boolean(), uploadsEnabled: Type.Boolean(), typingEnabled: Type.Boolean(),
});
const attempt = record({
  ...session, provisional, attemptId: key, generation: key, title, startedAt: Type.String(),
  status: Type.Union([Type.Literal('pending'), Type.Literal('rejected'), Type.Literal('replaced'), Type.Literal('resolved')]),
  replaceAttemptId: Type.Optional(key),
  writesBlocked: Type.Optional(Type.Literal(true)),
  prepared: Type.Optional(record({ nextAssignmentId: key, managed: Type.Boolean() })),
  result: Type.Optional(thread), abandonedCandidate: Type.Optional(thread),
  challenge: Type.Optional(record({ code: Type.String({ pattern: '^[A-Za-z0-9_-]{32}$' }), generation: key,
    expires: Type.Integer(), candidate: Type.Optional(thread) })),
});
const link = record({
  ...session, topicId: thread, attemptId: key, title, managed: Type.Boolean(), assignment: Type.Optional(assignment),
  nextAssignmentId: key, retired: Type.Array(key),
  disconnected: Type.Optional(Type.Array(key)),
  writesBlocked: Type.Optional(Type.Literal(true)),
  unavailable: Type.Optional(Type.Literal(true)),
  observedEdit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  rename: Type.Optional(record({ attemptId: key, generation: key, assignmentId: key, revision: key, title, managed: Type.Boolean() })),
});
const schema = record({
  botId: id, registrationId: key, operator: Type.Optional(operator), attempts: Type.Array(attempt), links: Type.Array(link),
  retiredLinks: Type.Optional(Type.Array(link)), accessRevision: Type.Optional(key),
});
export type TopicState = Static<typeof schema>;
type State = TopicState;
export type TopicAssignment = Static<typeof assignment>;
export type TopicLink = Static<typeof link>;
export type TopicSnapshot = State & { generation: string };
export type TopicSession = { sessionId: string; sessionFile: string };
export type TopicScope = TopicSession & {
  botId: string; generation: string; chatId: string; operatorRevision: string; topicId: number;
  assignmentId: string; revision: string;
};
type Target = Pick<TopicSnapshot, 'botId' | 'generation' | 'operator' | 'accessRevision'>;
type Source = TelegramReplacement | TopicScope;
export type TopicTransition = {
  provisional?: SessionWriterInfo; session: TopicSession; replace?: Source; replaceLink?: TopicLink;
  parent?: TopicScope; readOnly?: boolean; expectedWrites?: boolean; fence(): boolean;
};
export type TopicProvisioner = {
  /** Verify current bot, permissions, webhook and private topics before any mutation. */
  verify(fence: () => boolean): Promise<void>;
  /** Only report rejected for definite rejection/non-submission. Any exception is ambiguous. */
  create(chatId: string, title: string, fence: () => boolean): Promise<{ topicId: number } | { rejected: string }>;
};

/** A new assignment can inherit restrictions, never permission to override a restriction. */
export function newTopicWrites(defaultWrites: boolean, ...blocks: (boolean | undefined)[]) {
  return defaultWrites && !blocks.some(Boolean);
}

function requireAuthority(ok: unknown): asserts ok {
  if (!ok) throw new BotOwnershipError('Telegram topic authority changed or is unavailable. Check the connection again.');
}

function sameSession(a: TopicSession, b: TopicSession) {
  return a.sessionId === b.sessionId && a.sessionFile === b.sessionFile;
}

function unique<T>(items: T[], field: keyof T) {
  return new Set(items.map(item => item[field])).size === items.length;
}

export function validateTopics(value: unknown, botId: string): asserts value is State {
  if (!Check(schema, value) || value.botId !== botId || !Number.isSafeInteger(Number(botId)) || Number(botId) >= 2 ** 52) throw storageError();
  const { operator: human, attempts, links: current, retiredLinks = [] } = value;
  const links = [...current, ...retiredLinks];
  const pending = attempts.filter(a => a.status === 'pending');
  const assignments = links.flatMap(l => [l.nextAssignmentId, ...l.retired, ...(l.assignment ? [l.assignment.assignmentId] : [])]);
  const reserved = pending.filter(a => a.prepared);
  assignments.push(...reserved.map(a => a.prepared!.nextAssignmentId));
  if ((!human && (attempts.length || links.length)) ||
      (human && (!timestamp(human.since) || !Number.isSafeInteger(Number(human.chatId)) || Number(human.chatId) >= 2 ** 52 || human.chatId === botId)) ||
      !unique(current, 'sessionId') || retiredLinks.some(l => l.assignment) ||
      !unique(links, 'topicId') || !unique(links, 'attemptId') || !unique(reserved, 'result') ||
      reserved.some(a => links.some(l => l.topicId === a.result)) ||
      new Set(assignments).size !== assignments.length || !unique(attempts, 'attemptId') ||
      !unique(pending, 'sessionId')) throw storageError();
  const owners = new Map<string, string>();
  const resolved = new Map(links.map(l => [l.attemptId, l]));
  for (const entry of [...attempts, ...links]) {
    ownerOf({ ...entry, assignmentId: entry.attemptId });
    if (!entry.title.trim() || /[\uD800-\uDFFF]/u.test(entry.title) ||
        (owners.has(entry.sessionId) && owners.get(entry.sessionId) !== entry.sessionFile)) throw storageError();
    owners.set(entry.sessionId, entry.sessionFile);
  }
  for (const l of links) {
    if ((l.assignment?.savedObserved && !l.assignment.provisional) ||
        (l.disconnected && (new Set(l.disconnected).size !== l.disconnected.length ||
          l.disconnected.some(id => !l.retired.includes(id))))) throw storageError();
    if (l.rename && (l.managed || !l.rename.title.trim() || /[\uD800-\uDFFF]/u.test(l.rename.title) ||
        (l.rename.assignmentId !== l.assignment?.assignmentId && !l.retired.includes(l.rename.assignmentId)))) throw storageError();
  }
  // Resolved attempts form one append-only replacement chain per session.
  const latest = new Map<string, TopicLink>();
  for (const a of attempts) {
    const l = resolved.get(a.attemptId);
    if ((l || a.status === 'pending') && a.replaceAttemptId !== latest.get(a.sessionId)?.attemptId) throw storageError();
    if (a.replaceAttemptId && (a.writesBlocked || (a.status === 'pending' && a.provisional))) throw storageError();
    if (l) latest.set(l.sessionId, l);
    if (a.prepared && (a.status !== 'pending' || !a.replaceAttemptId || a.challenge || !a.result)) throw storageError();
    if (!timestamp(a.startedAt) || Date.parse(a.startedAt) < Date.parse(human!.since) ||
        (a.abandonedCandidate !== undefined && a.status !== 'replaced') ||
        (a.status === 'rejected' && a.result !== undefined) || (a.challenge && a.status !== 'pending') || (a.status === 'resolved') !== !!l ||
        (l && (!sameSession(l, a) || (l.managed && l.topicId !== a.result) ||
          (l.assignment && (!isDeepStrictEqual(a.provisional, l.assignment.provisional) ||
            !timestamp(l.assignment.since) || Date.parse(l.assignment.since) < Date.parse(a.startedAt)))))) throw storageError();
    resolved.delete(a.attemptId);
  }
  if (resolved.size || latest.size !== current.length || current.some(l => latest.get(l.sessionId) !== l)) throw storageError();
}

function occupied(state: State, topicId: number, except?: string) {
  return state.links.some(l => l.topicId === topicId) || state.retiredLinks?.some(l => l.topicId === topicId) ||
    state.attempts.some(a => a.attemptId !== except && a.prepared && a.result === topicId);
}

export function topicScope(snapshot: TopicSnapshot, link: TopicLink): TopicScope {
  const { botId, generation, operator } = snapshot;
  const { sessionId, sessionFile, topicId, assignment } = link;
  requireAuthority(operator && assignment);
  return { botId, generation, chatId: operator.chatId, operatorRevision: operator.revision, sessionId, sessionFile,
    topicId, assignmentId: assignment.assignmentId, revision: assignment.revision };
}

export function mailboxScope(snapshot: TopicSnapshot, link: TopicLink): TelegramMailboxScope {
  const { botId, generation, operator } = snapshot;
  const { sessionId, sessionFile, topicId, assignment } = link;
  requireAuthority(operator && assignment);
  return { botId, generation, sessionId, sessionFile, topicId, operatorId: operator.chatId, chatId: operator.chatId,
    operatorSince: operator.since, assignedAt: assignment.since, assignmentId: assignment.assignmentId, revision: assignment.revision };
}

/** All topic mutations share Telegram's short registry lock, never the receiver lock. */
export class TelegramTopics {
  readonly #agentDir: string;
  readonly #store: BotRegistry;
  readonly #mailbox: TelegramMailbox;
  readonly #identity: TelegramTopicsIdentity;
  readonly #checkDedicated: (source: TelegramReplacement) => boolean;

  readonly #conversion?: { read(): State; save(state: State): void };

  constructor(agentDir: string, store: BotRegistry, mailbox: TelegramMailbox, identity: TelegramTopicsIdentity, checkDedicated: (source: TelegramReplacement) => boolean,
    conversion?: { read(): State; save(state: State): void }) {
    this.#conversion = conversion;
    this.#agentDir = agentDir;
    this.#store = store;
    this.#mailbox = mailbox;
    this.#identity = identity;
    this.#checkDedicated = checkDedicated;
  }

  #read(botId: string): State {
    if (!Check(id, botId)) throw storageError();
    const value = this.#conversion?.read() ?? this.#store.read('topics-' + botId, true);
    validateTopics(value, botId);
    return value;
  }

  #save(state: State) {
    validateTopics(state, state.botId);
    if (this.#conversion) return this.#conversion.save(state);
    this.#store.write('topics-' + state.botId, state, true);
  }

  registration(botId: string, registrationId: string) {
    const state = this.#read(botId);
    if (registrationId !== state.registrationId || (!this.#conversion && this.#store.reservation(botId))) throw storageError();
    return state;
  }

  connectionWrites(target: Target, link?: TopicLink, readOnly?: boolean, parent?: TopicScope) {
    const identity = this.#identity(target.botId, false);
    requireAuthority(identity.generation === target.generation && identity.connectionWrites);
    let parentBlocked = false;
    if (parent) {
      requireAuthority(parent.botId === target.botId && parent.generation === target.generation &&
        parent.operatorRevision === target.operator?.revision);
      const assignment = this.current(parent);
      requireAuthority(!assignment.paused && !assignment.provisional && sessionTranscript(parent.sessionFile, parent.sessionId) === 'saved');
      parentBlocked = !assignment.writesEnabled;
    }
    return newTopicWrites(identity.connectionWrites(), link?.writesBlocked, link?.assignment?.writesEnabled === false,
      readOnly, parentBlocked);
  }

  #connectionWrites(target: Target, transition: TopicTransition, link?: TopicLink, attempts?: State['attempts']) {
    const pendingBlock = attempts?.some(a => a.status === 'pending' && a.writesBlocked && sameSession(a, transition.session));
    const writes = this.connectionWrites(target, link, transition.readOnly || pendingBlock, transition.parent);
    requireAuthority(transition.expectedWrites === undefined || transition.expectedWrites === writes);
    return writes;
  }

  snapshot(botId: string) { return this.#snapshot(botId, false); }

  /** For verified local revocation only. Never grants authority to use a credential. */
  disconnectSnapshot(botId: string) { return this.#snapshot(botId, true); }

  retired(botId: string, assignmentId: string) {
    const state = this.#store.read('topics-' + botId, true);
    if (state) validateTopics(state, botId);
    return !!state && [...state.links, ...(state.retiredLinks ?? [])].some(link => link.disconnected?.includes(assignmentId)) ||
      retiredAccessAssignment(this.#store, botId, state?.operator, assignmentId);
  }

  #snapshot(botId: string, localOnly: boolean): TopicSnapshot {
    this.#store.ensure();
    const { generation, registrationId } = this.#identity(botId, localOnly);
    return { ...this.registration(botId, registrationId), generation };
  }

  #current(target: Target, localOnly = false) {
    const { generation, ...state } = this.#snapshot(target.botId, localOnly);
    requireAuthority(generation === target.generation && state.accessRevision === target.accessRevision &&
      state.operator?.revision === target.operator?.revision &&
      state.operator?.chatId === target.operator?.chatId);
    return state;
  }

  /** Replace the entire live namespace only after its inert evidence is durable. */
  revokeAccess(target: TopicSnapshot, fence: () => boolean, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => {
      const current = this.#current(target, true);
      // Ignore title edits and observations; compare exact claims, policy,
      // pending operations and their known outcomes from the preview.
      const scope = (state: State) => ({
        registrationId: state.registrationId, operator: state.operator,
        links: state.links.map(({ title: _title, managed: _managed, unavailable: _unavailable, observedEdit: _edit, ...link }) => link),
        attempts: state.attempts.filter(a => a.status === 'pending'),
      });
      if (!current.operator || !isDeepStrictEqual(scope(current), scope(target)) || !fence()) {
        throw new BotOwnershipError('Telegram access changed. Review the affected connections again.');
      }
      archiveAccess(this.#store, current);
      const reset = { botId: current.botId, registrationId: current.registrationId,
        accessRevision: randomUUID(), links: [], attempts: [] };
      this.#save(reset);
      const unpaired: TopicSnapshot = { ...reset, generation: target.generation };
      return unpaired;
    }, signal);
  }

  wasRevokedTopic(snapshot: TopicSnapshot, topicId: number) {
    return revokedTopic(this.#store, snapshot, topicId);
  }

  pair(target: Target, chatId: string, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target);
      requireAuthority(!state.operator && fence());
      state.operator = { chatId, since: new Date().toISOString(), revision: randomUUID() };
      this.#save(state);
    });
  }

  /** Include orphaned topic files in slot checks even if credentials are unavailable. */
  #active(sessionId: string, freshFile?: string) {
    const names = readdirSync(this.#store.root);
    const topics = new Set(names.filter(n => n.startsWith('topics-')).map(n => n.slice(7)));
    for (const name of names) {
      if (name.startsWith('account-') && !topics.has(name.slice(8)) &&
          this.#store.read(name, true)?.mode === 'shared') throw storageError();
    }
    return [...topics].flatMap(botId => {
      const state = this.#read(botId);
      if (freshFile) requireAuthority(state.attempts.every(a =>
        a.sessionId === sessionId ? a.sessionFile === freshFile && a.provisional : a.sessionFile !== freshFile));
      return state.links.filter(l => l.sessionId === sessionId && l.assignment).map(l => ({ botId, link: l }));
    });
  }

  /** Cold repair may discover a paused assignment, never adopt a different transcript. */
  forSession(session: TopicSession, { localOnly = false } = {}): TopicScope | undefined {
    this.#store.ensure();
    const active = this.#active(session.sessionId);
    const dedicated = this.#store.reservations().filter(r => r.reservation.sessionId === session.sessionId);
    requireAuthority(active.length + dedicated.length <= 1 &&
      (!dedicated[0]?.reservation.sessionFile || dedicated[0].reservation.sessionFile === session.sessionFile));
    if (!active.length) return;
    const { botId, link } = active[0];
    requireAuthority(sameSession(link, session));
    const snapshot = this.#snapshot(botId, localOnly);
    const current = snapshot.links.find(l => sameSession(l, session));
    requireAuthority(current?.assignment && current.assignment.assignmentId === link.assignment?.assignmentId);
    return topicScope(snapshot, current);
  }

  #scoped(scope: TopicScope, localOnly = false) {
    const { generation, ...state } = this.#snapshot(scope.botId, localOnly);
    const link = state.links.find(l => l.topicId === scope.topicId);
    requireAuthority(generation === scope.generation && state.operator?.chatId === scope.chatId &&
      state.operator.revision === scope.operatorRevision && link?.assignment && sameSession(link, scope) &&
      link.assignment.assignmentId === scope.assignmentId && link.assignment.revision === scope.revision);
    return { state, link, assignment: link.assignment };
  }

  current(scope: TopicScope) { return this.#scoped(scope).assignment; }

  #inbox(session: TopicSession) {
    return new Inbox(this.#agentDir, session.sessionId, session.sessionFile);
  }

  /** Promotion changes neither policy revision nor the mailbox address. A newly
   * claimed writer may repair only after Pi has saved this exact session. */
  promote(scope: TopicScope, proof: SessionWriterInfo, fence: () => boolean) {
    return this.#store.mutateRuntime(async () => {
      const { state, link, assignment } = this.#scoped(scope);
      requireAuthority(proof.pid === process.pid && isDeepStrictEqual(await this.#inbox(scope).writerInfo(), proof) &&
        sessionTranscript(scope.sessionFile, scope.sessionId) === 'saved' && fence());
      if (assignment.provisional) {
        delete state.attempts.find(a => a.attemptId === link.attemptId)!.provisional;
        delete assignment.provisional;
        delete assignment.savedObserved;
        this.#save(state);
      }
    });
  }

  /** Prove liveness outside registry.lock. Consume the answer only for this
   * stage, under the same assignment, with the original lock still installed. */
  async withReception(scope: TopicScope, signal: AbortSignal, stage: (current: () => boolean) => void) {
    const proof = this.current(scope).provisional;
    const answered = proof && await this.#inbox(scope).challengeWriter(proof, signal);
    return this.#store.mutateRuntime(() => {
      const { state, assignment } = this.#scoped(scope);
      const current = () => {
        if (!assignment.provisional) return true;
        if (!answered?.() || !isDeepStrictEqual(proof, assignment.provisional)) return false;
        const transcript = sessionTranscript(scope.sessionFile, scope.sessionId);
        if (transcript === 'saved' && !assignment.savedObserved) {
          assignment.savedObserved = true;
          this.#save(state);
        }
        return transcript === 'saved' || (transcript === 'missing' && !assignment.savedObserved);
      };
      requireAuthority(current());
      stage(current);
      requireAuthority(current());
    }, signal);
  }

  /** Explicit operator confirmation of a stopped owner is required. Never
   * remove a writer lock, claim its inbox, or mutate a different assignment. */
  retireProvisional(target: TopicSnapshot, entry: TopicLink | State['attempts'][number], fence: () => boolean) {
    return this.#store.mutateRuntime(async () => {
      const state = this.#current(target, true);
      const link = 'topicId' in entry ? state.links.find(l => l.attemptId === entry.attemptId) : undefined;
      const attempt = state.attempts.find(a => a.attemptId === entry.attemptId);
      const proof = link ? link.assignment?.provisional : attempt?.provisional;
      requireAuthority(proof && isDeepStrictEqual(entry, link ?? attempt) && !link?.assignment?.savedObserved &&
        (link || attempt?.status === 'pending'));
      const observed = await this.#inbox(entry).writerInfo();
      if (observed) {
        requireAuthority(isDeepStrictEqual(observed, proof));
        try { process.kill(observed.pid, 0); throw new BotOwnershipError('The session writer is still running.'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      requireAuthority(sessionTranscript(entry.sessionFile, entry.sessionId) === 'missing' && fence());
      if (link) {
        const assignment = link.assignment!;
        link.writesBlocked = assignment.writesEnabled ? undefined : true;
        (link.disconnected ??= []).push(assignment.assignmentId);
        link.retired.push(assignment.assignmentId);
        delete link.assignment;
        this.#save(state);
      } else this.#abandon(state, attempt!);
    });
  }

  /** For short local commits only, never provider calls. */
  withAuthority<T>(scope: TopicScope, action: (assignment: TopicAssignment) => T | Promise<T>, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => action(this.current(scope)), signal);
  }

  update(scope: TopicScope, changes: Partial<Pick<TopicAssignment, 'paused' | 'writesEnabled' | 'uploadsEnabled' | 'typingEnabled'>>, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const { state, link, assignment } = this.#scoped(scope);
      requireAuthority(fence());
      if (changes.writesEnabled !== undefined) link.writesBlocked = changes.writesEnabled ? undefined : true;
      for (const flag of ['paused', 'writesEnabled', 'uploadsEnabled', 'typingEnabled'] as const) {
        if (changes[flag] !== undefined) assignment[flag] = changes[flag];
      }
      assignment.revision = randomUUID();
      this.#save(state);
      return { ...scope, revision: assignment.revision };
    });
  }

  /** A definitive provider failure is advisory, never revocation or permission to replace. */
  markUnavailable(scope: TopicScope, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const { state, link } = this.#scoped(scope);
      requireAuthority(fence());
      if (link.unavailable) return;
      link.unavailable = true;
      this.#save(state);
    });
  }

  /** Only decoded private service edits, never reply context or a title match. */
  observeTopic(target: Target, observation: TelegramObservation, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target);
      requireAuthority(fence());
      const { chatId, context, triggeredAt, topic, senderId, senderBot } = observation;
      if (!state.operator || state.operator.chatId !== chatId || context.chat.type !== 'private' ||
          !timestamp(triggeredAt) || Date.parse(triggeredAt) < Date.parse(state.operator.since) ||
          !topic || topic.state !== undefined || topic.name === undefined || !Number.isSafeInteger(topic.messageId) ||
          topic.messageId < 1 || (senderId === state.botId && senderBot === true)) return;
      const link = state.links.find(l => l.topicId === topic.id);
      if (!link || topic.messageId <= (link.observedEdit ?? 0)) return;
      link.observedEdit = topic.messageId;
      // An unknown author or unusable name cannot establish a title, but also cannot
      // safely be overwritten. An operator edit wins even over an in-flight rename.
      if (senderId === chatId && senderBot === false && Check(title, topic.name) && topic.name.trim() && !/[\uD800-\uDFFF]/u.test(topic.name)) {
        link.title = topic.name;
      }
      link.managed = false;
      delete link.rename;
      this.#save(state);
    });
  }

  #canReclaim(link: TopicLink, expected: TopicLink) {
    return !link.managed && !link.rename && !link.unavailable &&
      link.title === expected.title && link.observedEdit === expected.observedEdit;
  }

  reclaimTitle(scope: TopicScope, expected: TopicLink, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const { state, link, assignment } = this.#scoped(scope);
      requireAuthority(!assignment.provisional && this.#canReclaim(link, expected) && fence());
      link.managed = true;
      this.#save(state);
      return true;
    });
  }

  /** Suspend automation durably before submission. Only an explicit manual edit may supersede uncertainty. */
  beginRename(scope: TopicScope, expectedTitle: string, title: string, managed: boolean, fence: () => boolean, reclaim?: TopicLink) {
    return this.#store.mutateRuntime(() => {
      const { state, link, assignment } = this.#scoped(scope);
      const naming = reclaim ? this.#canReclaim(link, reclaim) &&
        !state.links.some(other => other !== link && other.title.toLowerCase() === title.toLowerCase()) : !managed || link.managed;
      requireAuthority(!assignment.provisional && !assignment.paused && assignment.writesEnabled && link.title === expectedTitle &&
        title !== expectedTitle && naming && fence());
      const attemptId = randomUUID();
      link.managed = false;
      link.rename = { attemptId, generation: scope.generation, assignmentId: scope.assignmentId, revision: scope.revision, title, managed };
      this.#save(state);
      return attemptId;
    });
  }

  #renaming(scope: TopicScope, attemptId: string) {
    const { state, link, assignment } = this.#scoped(scope);
    const rename = link.rename;
    if (!rename || rename.attemptId !== attemptId || rename.generation !== scope.generation ||
        rename.assignmentId !== scope.assignmentId || rename.revision !== scope.revision ||
        assignment.paused || !assignment.writesEnabled) return;
    return { state, link, rename };
  }

  renameCurrent(scope: TopicScope, attemptId: string): boolean {
    try { return !!this.#renaming(scope, attemptId); } catch { return false; }
  }

  /** Only after confirmed remote success. Failed or ambiguous attempts remain suspended. */
  finishRename(scope: TopicScope, attemptId: string, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const current = this.#renaming(scope, attemptId);
      if (!current || !fence()) return false;
      const { state, link, rename } = current;
      link.title = rename.title;
      link.managed = rename.managed;
      delete link.rename;
      this.#save(state);
      return true;
    });
  }

  disconnect(scope: TopicScope, fence: () => boolean, administrative = false) {
    return this.#store.mutateRuntime(() => {
      const { state, link, assignment } = this.#scoped(scope, true);
      requireAuthority(fence() && (!administrative || !assignment.provisional));
      link.writesBlocked = assignment.writesEnabled ? undefined : true;
      if (administrative) (link.disconnected ??= []).push(scope.assignmentId);
      link.retired.push(scope.assignmentId);
      delete link.assignment;
      this.#save(state);
    });
  }

  /** Called only by TelegramAccounts under registry.lock. Never release a shared runtime lock. */
  prepareSlot(store: BotRegistry, session: { sessionId: string; sessionFile?: string }, replace?: TopicScope, freshFile?: string) {
    requireAuthority(store === this.#store);
    const active = this.#active(session.sessionId, freshFile);
    if (!replace) {
      if (active.length) throw new BotOwnershipError('This session already has another Telegram topic assignment.');
      return;
    }
    requireAuthority(active.length === 1 && session.sessionFile && sameSession(replace, { ...session, sessionFile: session.sessionFile }));
    const { state, link } = this.#scoped(replace);
    return () => {
      link.writesBlocked = link.assignment!.writesEnabled ? undefined : true;
      link.retired.push(replace.assignmentId);
      delete link.assignment;
      this.#save(state);
    };
  }

  /** Check both registries even while the converting bot has a partially committed owner. */
  checkModeSlot(store: BotRegistry, botId: string, session: TopicSession) {
    requireAuthority(store === this.#store);
    if (this.#active(session.sessionId).some(row => row.botId !== botId) ||
        store.reservations().some(row => row.botId !== botId && row.reservation.sessionId === session.sessionId)) {
      throw new BotOwnershipError('Another Telegram bot is connected here. Repair the conflicting assignment first.');
    }
  }

  #transition({ session, replace, fence, provisional }: TopicTransition) {
    if (this.#conversion) {
      // Preparation only, within the journal. The mode operation fences the exact source slot.
      requireAuthority(!replace && !provisional && fence());
      return;
    }
    if (provisional) requireAuthority(sessionTranscript(session.sessionFile, session.sessionId) !== 'invalid');
    const dedicated = replace && 'owner' in replace ? replace : undefined;
    const release = this.prepareSlot(this.#store, session, replace && 'topicId' in replace ? replace : undefined, provisional && session.sessionFile);
    const reservations = this.#store.reservations();
    if (provisional) requireAuthority(!reservations.some(r => r.reservation.sessionFile === session.sessionFile &&
      r.reservation.sessionId !== session.sessionId));
    const existing = reservations.filter(r => r.reservation.sessionId === session.sessionId);
    requireAuthority(dedicated ? existing.length === 1 && existing[0].botId === dedicated.botId &&
      dedicated.owner.sessionFile === session.sessionFile && this.#checkDedicated(dedicated) : !existing.length);
    requireAuthority(fence());
    return dedicated ? () => this.#store.delete('owner-' + dedicated.botId) : release;
  }

  #available(target: Target, transition: TopicTransition) {
    const state = this.#current(target);
    requireAuthority(state.operator && target.botId !== transition.replace?.botId);
    const old = transition.replaceLink;
    if (old) {
      requireAuthority(!this.#conversion && !transition.replace && !transition.provisional && !old.assignment?.provisional &&
        sameSession(old, transition.session) && isDeepStrictEqual(old, state.links.find(l => sameSession(l, old))) &&
        sessionTranscript(old.sessionFile, old.sessionId) === 'saved' && transition.fence());
      if (old.assignment) this.checkModeSlot(this.#store, target.botId, old);
      return state;
    }
    this.#transition(transition);
    this.#checkStart(state, transition);
    return state;
  }

  #checkStart(state: State, { session, provisional }: TopicTransition) {
    const prior = state.attempts.find(a => a.sessionId === session.sessionId &&
      (a.status === 'pending' || state.links.some(l => l.attemptId === a.attemptId)));
    if (!prior || (!provisional && !prior.provisional)) return;
    // A retired empty connection may reuse the topic, never a pending attempt or live assignment.
    if (provisional && prior.provisional && sameSession(prior, session) &&
        state.links.some(l => l.attemptId === prior.attemptId && !l.assignment && l.retired.length)) return;
    requireAuthority(sameSession(prior, session) && (provisional ?
      isDeepStrictEqual(provisional, prior.provisional) : sessionTranscript(session.sessionFile, session.sessionId) === 'saved'));
  }

  async #writerTransition(transition: TopicTransition) {
    const { session, provisional, fence } = transition;
    if (!provisional) return transition;
    requireAuthority(provisional.pid === process.pid);
    const current = await this.#inbox(session).writerFence(provisional);
    return { ...transition, fence: () => current() && fence() };
  }

  /** Reserve once, mutate remotely without a lock, and record a verified result before activation. */
  async prepare(target: Target, transition: TopicTransition, name: string, transport: TopicProvisioner) {
    transition = await this.#writerTransition(transition);
    const { session, replaceLink } = transition;
    requireAuthority(!replaceLink || name === replaceLink.title);
    const fence = () => {
      try { this.#available(target, transition); return true; } catch { return false; }
    };
    requireAuthority(fence());
    await transport.verify(fence);
    const prepared = await this.#store.mutateRuntime(() => {
      const state = this.#available(target, transition);
      const existing = state.links.find(l => sameSession(l, session));
      const writes = this.#conversion ? true : this.#connectionWrites(target, transition, existing, state.attempts);
      if (existing && !replaceLink) return existing;
      const pending = state.attempts.find(a => a.sessionId === session.sessionId && a.status === 'pending');
      if (pending) {
        if (pending.result && pending.generation === target.generation && !pending.challenge && sameSession(pending, session)) {
          if (pending.prepared) return this.#candidate(pending);
          return this.#resolve(state, pending, pending.result, true);
        }
        throw new BotOwnershipError('Topic creation may have succeeded. Recover the topic before continuing.');
      }
      const attemptId = randomUUID();
      state.attempts.push({ sessionId: session.sessionId, sessionFile: session.sessionFile, generation: target.generation,
        replaceAttemptId: replaceLink?.attemptId,
        writesBlocked: !replaceLink && !writes ? true : undefined,
        provisional: transition.provisional, attemptId, title: name, startedAt: new Date().toISOString(), status: 'pending' });
      this.#save(state);
      return attemptId;
    });
    if (typeof prepared !== 'string') return prepared;
    const live = () => fence() && this.snapshot(target.botId).attempts.some(a =>
      a.attemptId === prepared && a.status === 'pending' && !a.challenge);
    requireAuthority(live());
    const result = await transport.create(target.operator!.chatId, name, live);
    return this.#store.mutateRuntime(() => {
      // Record evidence even after rotation or explicit replacement. Stale results never authorize a link.
      if (!this.#conversion) {
        const state = this.#store.read('topics-' + target.botId, true);
        if (state) validateTopics(state, target.botId);
        if (state?.operator?.revision !== target.operator?.revision) {
          if ('topicId' in result && Check(thread, result.topicId)) {
            recordRevokedCreation(this.#store, state, target, prepared, session, target.generation, result.topicId);
          }
          throw new BotOwnershipError('Topic creation authority changed. The result cannot activate a connection.');
        }
        const account = this.#store.read('account-' + target.botId, true);
        requireAuthority(account?.mode === 'shared' && !account.transition);
      }
      const state = this.#read(target.botId);
      const a = state.attempts.find(item => item.attemptId === prepared);
      requireAuthority(a && sameSession(a, session) && a.generation === target.generation);
      requireAuthority(!a.prepared);
      if (a.status !== 'pending' || !fence()) {
        if (a.status !== 'resolved' && 'topicId' in result && Check(thread, result.topicId)) {
          a.result = result.topicId;
          this.#save(state);
        }
        throw new BotOwnershipError('Topic creation authority changed. Inspect the saved attempt.');
      }
      if ('rejected' in result) {
        a.status = 'rejected';
        delete a.challenge;
        this.#save(state);
        throw new BotOwnershipError(result.rejected);
      }
      if (!Check(thread, result.topicId)) throw new BotOwnershipError('Unverified Telegram topic. Recover before retrying.');
      a.result = result.topicId;
      if (a.challenge || occupied(state, result.topicId) || revokedTopic(this.#store, state, result.topicId)) {
        this.#save(state);
        throw new BotOwnershipError('Topic creation needs recovery.');
      }
      return this.#resolve(state, a, result.topicId, true);
    });
  }

  #resolve(state: State, a: Static<typeof attempt>, topicId: number, managed: boolean) {
    requireAuthority(!occupied(state, topicId) && !revokedTopic(this.#store, state, topicId));
    if (a.replaceAttemptId) {
      const old = state.links.find(l => l.attemptId === a.replaceAttemptId);
      requireAuthority(old && old.title === a.title);
      delete a.challenge;
      a.result = topicId;
      a.prepared = { nextAssignmentId: randomUUID(), managed: managed && old.managed };
      this.#save(state);
      return this.#candidate(a);
    }
    a.status = 'resolved';
    delete a.challenge;
    const link = { sessionId: a.sessionId, sessionFile: a.sessionFile, topicId, title: a.title, managed, attemptId: a.attemptId,
      nextAssignmentId: randomUUID(), retired: [], ...(a.writesBlocked && { writesBlocked: true as const }) };
    state.links.push(link);
    this.#save(state);
    return link;
  }

  #candidate(a: Static<typeof attempt>): TopicLink {
    requireAuthority(a.prepared && a.result);
    return { sessionId: a.sessionId, sessionFile: a.sessionFile, topicId: a.result, attemptId: a.attemptId,
      title: a.title, ...a.prepared, retired: [] };
  }

  /** Keep the source authoritative through every preflight and mailbox failure.
   * Only the final registry write publishes both retirement and replacement. */
  #swap(target: Target, transition: TopicTransition, prepared: TopicLink, active: boolean) {
    const state = this.#available(target, transition);
    const old = transition.replaceLink;
    const a = state.attempts.find(item => item.attemptId === prepared.attemptId);
    requireAuthority(old && !!old.assignment === active && a?.status === 'pending' && a.prepared &&
      a.replaceAttemptId === old.attemptId && a.generation === target.generation && a.title === old.title &&
      isDeepStrictEqual(this.#candidate(a), prepared) && !occupied(state, prepared.topicId, a.attemptId) &&
      !revokedTopic(this.#store, state, prepared.topicId));
    const link = this.#candidate(a);
    if (active) {
      // Consume the cursor ID durably before publishing an immutable mailbox.
      link.nextAssignmentId = randomUUID();
      a.prepared.nextAssignmentId = link.nextAssignmentId;
      this.#save(state);
    }
    link.managed &&= old.managed;
    link.writesBlocked = old.writesBlocked;
    const index = state.links.findIndex(l => l.attemptId === old.attemptId);
    const retired = state.links[index];
    if (retired.assignment) {
      retired.retired.push(retired.assignment.assignmentId);
      delete retired.assignment;
    }
    (state.retiredLinks ??= []).push(retired);
    state.links[index] = link;
    a.status = 'resolved';
    delete a.prepared;
    return { state, link };
  }

  activateDormant(target: Target, transition: TopicTransition, prepared: TopicLink) {
    return this.#store.mutateRuntime(() => {
      const { state } = this.#swap(target, transition, prepared, false);
      requireAuthority(transition.fence());
      this.#save(state);
    });
  }

  /** The caller prepares its non-runnable projection with prepared.nextAssignmentId under its session writer first. */
  async activate(target: Target, transition: TopicTransition, prepared: TopicLink) {
    requireAuthority(!this.#conversion);
    transition = await this.#writerTransition(transition);
    return this.#store.mutateRuntime(() => {
      if (transition.replaceLink) {
        const { state, link } = this.#swap(target, transition, prepared, true);
        const { paused } = transition.replaceLink.assignment!;
        const writesEnabled = this.#connectionWrites(target, transition, transition.replaceLink);
        link.assignment = { assignmentId: prepared.nextAssignmentId, revision: randomUUID(), since: new Date().toISOString(),
          paused, writesEnabled, uploadsEnabled: false, typingEnabled: false };
        return this.#publish(state, link, target, transition);
      }
      const state = this.#current(target);
      const link = state.links.find(l => sameSession(l, transition.session));
      requireAuthority(link && !link.assignment && link.topicId === prepared.topicId && link.attemptId === prepared.attemptId &&
        link.nextAssignmentId === prepared.nextAssignmentId &&
        target.botId !== transition.replace?.botId);
      this.#checkStart(state, transition);
      const release = this.#transition(transition);
      const writesEnabled = this.#connectionWrites(target, transition, link);
      const assignmentId = link.nextAssignmentId;
      // Consume the prepared ID before publishing its immutable cursor. If interrupted,
      // a fresh projection can retry without reusing a cursor with a different cutoff.
      link.nextAssignmentId = randomUUID();
      this.#save(state);
      state.attempts.find(a => a.attemptId === link.attemptId)!.provisional = transition.provisional;
      link.assignment = { provisional: transition.provisional, assignmentId, revision: randomUUID(), since: new Date().toISOString(),
        paused: false, writesEnabled, uploadsEnabled: false, typingEnabled: false };
      if (transition.provisional && sessionTranscript(link.sessionFile, link.sessionId) === 'saved') {
        link.assignment.savedObserved = true;
      }
      return this.#publish(state, link, target, transition, release);
    });
  }

  #publish(state: State, link: TopicLink, target: Target, transition: TopicTransition, release?: () => void) {
    validateTopics(state, state.botId);
    const snapshot = { ...state, generation: target.generation };
    this.#mailbox.initialize(mailboxScope(snapshot, link), () => transition.fence());
    requireAuthority(transition.fence());
    release?.();
    this.#save(state);
    return topicScope(snapshot, link);
  }

  #abandon(state: State, a: Static<typeof attempt>) {
    a.status = 'replaced';
    delete a.prepared;
    if (a.challenge?.candidate) a.abandonedCandidate = a.challenge.candidate;
    delete a.challenge;
    this.#save(state);
  }

  abandonInitial(target: TopicSnapshot, expected: TopicSnapshot['attempts'][number], fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target, true);
      const current = state.attempts.find(a => a.attemptId === expected.attemptId);
      requireAuthority(state.registrationId === target.registrationId && current?.status === 'pending' &&
        !current.replaceAttemptId && !current.provisional && isDeepStrictEqual(current, expected) &&
        !state.links.some(link => sameSession(link, expected)) && fence());
      // Revoking this nonce prevents submission/activation. A call already sent
      // can still return; prepare records that result without adopting it.
      this.#abandon(state, current);
    });
  }

  /** Only an explicit replacement decision may retire an unresolved attempt. */
  async recover(target: Target, transition: TopicTransition, attemptId: string,
    decision: 'replace' | 'challenge' | { code: string; topicId: number }) {
    transition = await this.#writerTransition(transition);
    return this.#store.mutateRuntime(() => {
      const state = this.#available(target, transition);
      const a = state.attempts.find(item => item.attemptId === attemptId);
      requireAuthority(a?.status === 'pending' && sameSession(a, transition.session));
      requireAuthority(a.replaceAttemptId === transition.replaceLink?.attemptId);
      if (decision === 'replace') {
        this.#abandon(state, a);
        return;
      }
      requireAuthority(!a.prepared);
      if (decision === 'challenge') {
        a.challenge = { code: randomBytes(24).toString('base64url'), expires: Date.now() + 300_000, generation: target.generation };
      } else {
        const c = a.challenge;
        requireAuthority(c && c.generation === target.generation && Date.now() >= c.expires - 300_000 && Date.now() < c.expires &&
          c.code === decision.code && c.candidate === decision.topicId);
        return this.#resolve(state, a, decision.topicId, false);
      }
      this.#save(state);
      return a.challenge?.code;
    });
  }

  /** Receiver supplies a decoded, directly authored private topic control, never a pasted ID. */
  observeRecovery(target: Target, control: { chatId: string; senderId: string; topicId: number; code: string }, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target);
      const c = state.attempts.find(a => a.challenge?.code === control.code)?.challenge;
      if (!c || c.candidate || c.generation !== target.generation || Date.now() < c.expires - 300_000 || Date.now() >= c.expires ||
          control.senderId !== state.operator?.chatId || control.chatId !== control.senderId ||
          !Check(thread, control.topicId) || occupied(state, control.topicId) || revokedTopic(this.#store, state, control.topicId)) return false;
      requireAuthority(fence());
      c.candidate = control.topicId;
      this.#save(state);
      return true;
    });
  }
}

type TelegramTopicsIdentity = (botId: string, localOnly: boolean) => { generation: string; registrationId: string; connectionWrites?(): boolean };
