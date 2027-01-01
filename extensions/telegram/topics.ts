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
import { archiveAccess, hasRetiredSession, recordRevokedCreation, retiredAccessAssignment, revokedTopic } from './retirement.ts';
import { topicTitle } from './topic-output.ts';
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
  replaceAttemptId: Type.Optional(key), resumeNonce: Type.Optional(key), cleanup: Type.Optional(key),
  writesBlocked: Type.Optional(Type.Literal(true)),
  prepared: Type.Optional(record({ nextAssignmentId: key, managed: Type.Boolean() })),
  result: Type.Optional(thread), abandonedCandidate: Type.Optional(thread),
  challenge: Type.Optional(record({ code: Type.String({ pattern: '^[A-Za-z0-9_-]{32}$' }), generation: key,
    expires: Type.Integer(), candidate: Type.Optional(thread) })),
});
const savedQuit = Type.Optional(record({ lastAttemptId: key, assignmentId: key, revision: key, registrationId: key, operatorRevision: key,
  generation: key, cleanup: key, superseded: Type.Optional(Type.Literal(true)) }));
const link = record({
  ...session, topicId: thread, attemptId: key, title, managed: Type.Boolean(), assignment: Type.Optional(assignment),
  cleanup: Type.Optional(key),
  quitCandidate: savedQuit,
  deletion: Type.Optional(record({ id: key, savedQuit, status: Type.Union([Type.Literal('intent'), Type.Literal('deleted'), Type.Literal('rejected'), Type.Literal('uncertain')]) })),
  nextAssignmentId: key, retired: Type.Array(key),
  disconnected: Type.Optional(Type.Array(key)),
  writesBlocked: Type.Optional(Type.Literal(true)),
  unavailable: Type.Optional(Type.Literal(true)),
  observedEdit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  rename: Type.Optional(record({ attemptId: key, generation: key, assignmentId: key, revision: key, title, managed: Type.Boolean() })),
});
const grant = record({ revision: key, enabled: Type.Boolean() });
const selection = record({ botId: id, registrationId: key, generation: key, operatorRevision: key, nonce: key, readOnly: Type.Boolean() });
export type AutoConnect = Static<typeof selection>;
const profile = record({ autoConnect: Type.Optional(selection) });
const schema = record({
  typing: Type.Optional(grant), files: Type.Optional(grant), cleanup: Type.Optional(key), cleanupSaved: Type.Optional(Type.Literal(true)),
  botId: id, registrationId: key, operator: Type.Optional(operator), attempts: Type.Array(attempt), links: Type.Array(link),
  retiredLinks: Type.Optional(Type.Array(link)), accessRevision: Type.Optional(key),
});
export type TopicState = Static<typeof schema>;
type State = TopicState;
export function effectiveTopic(state: State, a: TopicAssignment) {
  return { ...a, uploadsEnabled: state.files?.enabled ?? a.uploadsEnabled, typingEnabled: state.typing?.enabled ?? a.typingEnabled };
}
export type TopicAssignment = Static<typeof assignment>;
export type TopicLink = Static<typeof link>;
export type TopicSnapshot = State & { generation: string };
export type TopicSession = { sessionId: string; sessionFile: string };
export type TopicScope = TopicSession & {
  botId: string; generation: string; chatId: string; operatorRevision: string; topicId: number;
  assignmentId: string; revision: string;
};
type Target = Pick<TopicSnapshot, 'botId' | 'generation' | 'operator' | 'accessRevision' | 'cleanup'>;
type Source = TelegramReplacement | TopicScope;
export type TopicTransition = {
  resume?: { choice: AutoConnect; attemptId: string };
  automatic?: { choice: AutoConnect; attemptId: string };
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
  const operations = links.flatMap(l => l.deletion ? [l.deletion.id] : []);
  if (operations.length !== new Set(operations).size || links.some(l => l.deletion && (l.assignment || !l.retired.length || l.rename))) throw storageError();
  const pending = attempts.filter(a => a.status === 'pending');
  const assignments = links.flatMap(l => [l.nextAssignmentId, ...l.retired, ...(l.assignment ? [l.assignment.assignmentId] : [])]);
  const reserved = pending.filter(a => a.prepared);
  assignments.push(...reserved.map(a => a.prepared!.nextAssignmentId));
  if ((value.cleanupSaved && !value.cleanup) || (!human && (attempts.length || links.length || value.files || value.typing || value.cleanup)) ||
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
  const positions = new Map(attempts.map((a, i) => [a.attemptId, i]));
  for (const [index, a] of attempts.entries()) {
    const l = resolved.get(a.attemptId);
    if ((l || a.status === 'pending') && a.replaceAttemptId !== latest.get(a.sessionId)?.attemptId) throw storageError();
    if (a.replaceAttemptId && ((a.writesBlocked && !a.resumeNonce) || (a.status === 'pending' && a.provisional))) throw storageError();
    const proof = l?.quitCandidate ?? l?.deletion?.savedQuit;
    const boundary = proof && positions.get(proof.lastAttemptId);
    if (proof && (boundary === undefined || boundary < index || !sameSession(attempts[boundary], a) ||
        !l || l.assignment || l.rename || l.writesBlocked || l.disconnected?.length ||
        (l.quitCandidate && l.deletion) || l.retired.length !== 1 || l.retired[0] !== proof.assignmentId ||
        proof.registrationId !== value.registrationId || proof.operatorRevision !== human?.revision ||
        proof.generation !== a.generation || proof.cleanup !== l.cleanup || a.provisional)) throw storageError();
    const source = latest.get(a.sessionId);
    if (a.resumeNonce && (!source || a.replaceAttemptId !== source.attemptId || source.deletion?.status !== 'deleted' ||
        (a.cleanup && a.cleanup !== source.cleanup) ||
        source.deletion.savedQuit?.generation !== a.generation || a.provisional)) throw storageError();
    if (l?.cleanup && (a.cleanup !== l.cleanup || a.result !== l.topicId ||
        (a.replaceAttemptId && (!a.resumeNonce || source?.cleanup !== l.cleanup)))) throw storageError();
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
    const writes = this.connectionWrites(target, link, transition.readOnly || transition.automatic?.choice.readOnly || transition.resume?.choice.readOnly || pendingBlock, transition.parent);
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
        registrationId: state.registrationId, operator: state.operator, typing: state.typing, files: state.files, cleanup: state.cleanup, cleanupSaved: state.cleanupSaved,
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

  current(scope: TopicScope) {
    const { state, assignment } = this.#scoped(scope);
    return effectiveTopic(state, assignment);
  }

  consent(scope: TopicScope, kind: 'typing' | 'files') {
    const { state, assignment } = this.#scoped(scope);
    const grant = state[kind];
    const effective = effectiveTopic(state, assignment);
    const enabled = kind === 'typing' ? effective.typingEnabled : effective.uploadsEnabled;
    return enabled && !assignment.provisional && assignment.writesEnabled && !assignment.paused
      ? grant?.revision ?? assignment.revision : undefined;
  }

  selection() {
    try { this.#store.ensure(true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const value = this.#store.read('startup', true) ?? {};
    if (!Check(profile, value) || (value.autoConnect && Number(value.autoConnect.botId) >= 2 ** 52)) throw storageError();
    return value.autoConnect;
  }

  selected(target: TopicSnapshot, choice = this.selection()) {
    return choice && choice.botId === target.botId && choice.registrationId === target.registrationId &&
      choice.generation === target.generation && choice.operatorRevision === target.operator?.revision ? choice : undefined;
  }

  configure(target: TopicSnapshot, choice: AutoConnect | undefined, setting: 'typing' | 'files' | 'cleanup' | 'startup',
    enabled: boolean | 'saved', fence: () => boolean, readOnly = false) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target, !enabled);
      requireAuthority(state.operator && isDeepStrictEqual({ ...state, generation: target.generation }, target) &&
        isDeepStrictEqual(this.selection(), choice) && fence());
      requireAuthority(enabled !== 'saved' || setting === 'cleanup');
      if (setting === 'startup') {
        requireAuthority(enabled || this.selected(target, choice));
        this.#store.write('startup', enabled ? { autoConnect: { botId: state.botId, registrationId: state.registrationId,
          operatorRevision: state.operator.revision, generation: target.generation, nonce: randomUUID(), readOnly } } : {}, true);
      } else {
        if (setting === 'cleanup') {
          state.cleanup = enabled ? randomUUID() : undefined;
          state.cleanupSaved = enabled === 'saved' ? true : undefined;
        } else state[setting] = { enabled: enabled === true, revision: randomUUID() };
        this.#save(state);
      }
    });
  }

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

  // Only an owner with settlement proof may request cleanup. Administrative
  // retirement never reaches into a sibling inbox; it leaves a manual candidate.
  disconnect(scope: TopicScope, fence: () => boolean, administrative = false, cleanup?: string, saved = false) {
    return this.#store.mutateRuntime(() => {
      const { state, link, assignment } = this.#scoped(scope, true);
      requireAuthority(fence() && (!administrative || !assignment.provisional));
      const snapshot = { ...state, generation: scope.generation };
      let eligible = !administrative && !!cleanup && state.cleanup === cleanup && link.cleanup === cleanup &&
        assignment.writesEnabled && !assignment.paused && !assignment.savedObserved && !link.retired.length;
      if (eligible) {
        try { eligible = this.#mailbox.count(mailboxScope(snapshot, link)) === 0; }
        catch { eligible = false; }
      }
      if (saved) {
        if (!eligible || !cleanup || !state.cleanupSaved || assignment.provisional || link.rename ||
            state.attempts.some(a => a.sessionId === scope.sessionId && a.status === 'pending') ||
            sessionTranscript(scope.sessionFile, scope.sessionId) !== 'saved' || !this.connectionWrites(snapshot, link)) return;
        requireAuthority(fence());
        const lastAttemptId = state.attempts.filter(a => sameSession(a, scope)).at(-1)!.attemptId;
        link.quitCandidate = { lastAttemptId, assignmentId: scope.assignmentId, revision: scope.revision, registrationId: state.registrationId,
          operatorRevision: scope.operatorRevision, generation: scope.generation, cleanup };
      }
      link.writesBlocked = assignment.writesEnabled ? undefined : true;
      if (administrative) (link.disconnected ??= []).push(scope.assignmentId);
      link.retired.push(scope.assignmentId);
      delete link.assignment;
      this.#save(state);
      if (!eligible) return;
      const retired = this.disconnectSnapshot(scope.botId);
      return { snapshot: retired, link: retired.links.find(l => l.attemptId === link.attemptId)! };
    });
  }

  #dormant(target: TopicSnapshot, expected: TopicLink) {
    const state = this.#current(target);
    const link = state.links.find(l => l.attemptId === expected.attemptId);
    requireAuthority(state.registrationId === target.registrationId && state.cleanup === target.cleanup &&
      link && isDeepStrictEqual(link, expected) && !link.assignment && !link.rename && link.retired.length &&
      !state.attempts.some(a => a.sessionId === link.sessionId && a.status === 'pending') &&
      this.connectionWrites(target, link));
    return { state, link };
  }

  beginDelete(target: TopicSnapshot, expected: TopicLink, fence: () => boolean, saved = false) {
    return this.#store.mutateRuntime(() => {
      const { state, link } = this.#dormant(target, expected);
      requireAuthority((!link.deletion || link.deletion.status === 'rejected') && fence());
      if (saved) {
        const attempts = state.attempts.filter(a => sameSession(a, link));
        requireAuthority(state.cleanupSaved && link.quitCandidate && !link.quitCandidate.superseded &&
          attempts.at(-1)?.attemptId === link.quitCandidate.lastAttemptId &&
          isDeepStrictEqual(attempts, target.attempts.filter(a => sameSession(a, link))) &&
          link.quitCandidate.cleanup === state.cleanup && link.quitCandidate.generation === target.generation);
      }
      link.deletion = { id: randomUUID(), status: 'intent', ...(saved && { savedQuit: link.quitCandidate }) };
      delete link.quitCandidate;
      this.#save(state);
      return link;
    });
  }

  deleting(target: TopicSnapshot, expected: TopicLink) {
    try { return this.#dormant(target, expected).link.deletion?.status === 'intent'; }
    catch { return false; }
  }

  finishDelete(target: TopicSnapshot, expected: TopicLink, status: 'deleted' | 'rejected' | 'uncertain') {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target);
      const link = state.links.find(l => l.attemptId === expected.attemptId);
      requireAuthority(link && isDeepStrictEqual(link, expected) && link.deletion?.status === 'intent');
      link.deletion.status = status;
      this.#save(state);
    });
  }

  // A later Telegram claim must not expose old quit authority again after disconnect.
  #supersedeQuits(sessionId: string) {
    for (const name of readdirSync(this.#store.root)) {
      if (!name.startsWith('topics-')) continue;
      const state = this.#read(name.slice(7));
      const link = state.links.find(l => l.sessionId === sessionId);
      const proof = link?.quitCandidate ?? link?.deletion?.savedQuit;
      if (proof && !proof.superseded && state.cleanupSaved && state.cleanup === proof.cleanup) {
        // Never rewrite a dormant conversion or a journal's source files.
        const identity = this.#identity(state.botId, true);
        requireAuthority(identity.registrationId === proof.registrationId && identity.generation === proof.generation);
        proof.superseded = true;
        this.#save(state);
      }
    }
  }

  /** Called only by TelegramAccounts under registry.lock. Never release a shared runtime lock. */
  prepareSlot(store: BotRegistry, session: { sessionId: string; sessionFile?: string }, replace?: TopicScope, freshFile?: string) {
    requireAuthority(store === this.#store);
    const active = this.#active(session.sessionId, freshFile);
    if (!replace) {
      if (active.length) throw new BotOwnershipError('This session already has another Telegram topic assignment.');
      return () => this.#supersedeQuits(session.sessionId);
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

  #transition({ session, replace, fence, provisional, automatic, replaceLink, parent }: TopicTransition) {
    if (automatic) {
      const { choice, attemptId } = automatic;
      requireAuthority(provisional && !replace && !replaceLink && !parent && !this.#conversion &&
        isDeepStrictEqual(this.selected(this.snapshot(choice.botId)), choice) && !hasRetiredSession(this.#store, session));
      for (const name of readdirSync(this.#store.root)) {
        if (!name.startsWith('topics-')) continue;
        const state = this.#read(name.slice(7));
        requireAuthority(state.attempts.every(a => (a.sessionId !== session.sessionId && a.sessionFile !== session.sessionFile) ||
          (state.botId === choice.botId && a.attemptId === attemptId && sameSession(a, session))));
      }
    }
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

  resumeLink(snapshot: TopicSnapshot, session: TopicSession) {
    return this.#predecessor(snapshot, session);
  }

  #predecessor(snapshot: TopicSnapshot, session: TopicSession, resume?: TopicTransition['resume']) {
    const link = snapshot.links.find(l => sameSession(l, session));
    const proof = link?.deletion?.savedQuit;
    if (!link || link.deletion?.status !== 'deleted' || !proof || proof.superseded ||
        !snapshot.cleanupSaved || snapshot.cleanup !== proof.cleanup || snapshot.generation !== proof.generation ||
        snapshot.registrationId !== proof.registrationId || snapshot.operator?.revision !== proof.operatorRevision) return;
    // Even an abandoned or rejected later decision consumes this one-shot opportunity.
    const index = snapshot.attempts.findIndex(a => a.attemptId === proof.lastAttemptId);
    if (index < 0 || snapshot.attempts.slice(index + 1).some(a => a.sessionId === session.sessionId &&
        (!resume || a.attemptId !== resume.attemptId || a.resumeNonce !== resume.choice.nonce ||
          a.status !== 'pending' || a.challenge))) return;
    return link;
  }

  #available(target: Target, transition: TopicTransition) {
    const state = this.#current(target);
    requireAuthority(state.operator && target.botId !== transition.replace?.botId);
    const old = transition.replaceLink;
    if (transition.resume) {
      const { choice, attemptId } = transition.resume;
      const snapshot = { ...state, generation: target.generation };
      requireAuthority(old && !transition.automatic && !transition.parent && !transition.replace && !transition.provisional &&
        !this.#conversion && target.cleanup === state.cleanup &&
        isDeepStrictEqual(this.selected(snapshot), choice) &&
        isDeepStrictEqual(this.#predecessor(snapshot, transition.session, transition.resume), old));
      this.#transition(transition);
      for (const name of readdirSync(this.#store.root)) {
        if (!name.startsWith('topics-')) continue;
        const other = this.#read(name.slice(7));
        requireAuthority(other.attempts.every(a => a.status !== 'pending' ||
          (a.sessionId !== old.sessionId && a.sessionFile !== old.sessionFile) ||
          (other.botId === target.botId && a.attemptId === attemptId)));
      }
      this.#connectionWrites(target, transition, old);
    }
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
  async prepare(target: Target, transition: TopicTransition, title: string | ((used: string[]) => string), transport: TopicProvisioner) {
    transition = await this.#writerTransition(transition);
    const { session, replaceLink } = transition;
    requireAuthority(!replaceLink || (transition.resume && replaceLink.managed ? typeof title === 'function' : title === replaceLink.title));
    let name: string;
    const fence = () => {
      try { this.#available(target, transition); return true; } catch { return false; }
    };
    requireAuthority(fence());
    await transport.verify(fence);
    const prepared = await this.#store.mutateRuntime(() => {
      const state = this.#available(target, transition);
      const existing = state.links.find(l => sameSession(l, session));
      const writes = this.#conversion ? true : this.#connectionWrites(target, transition, existing, state.attempts);
      if (existing && !replaceLink) {
        requireAuthority(!existing.deletion && !transition.automatic);
        if (existing.cleanup) {
          // Explicit reuse is never direct creation, even after interrupted activation.
          delete existing.cleanup;
          delete existing.quitCandidate;
          this.#save(state);
        }
        return existing;
      }
      const pending = state.attempts.find(a => a.sessionId === session.sessionId && a.status === 'pending');
      if (pending) {
        requireAuthority(!transition.automatic && !transition.resume);
        if (pending.result && pending.generation === target.generation && !pending.challenge && sameSession(pending, session)) {
          if (pending.prepared) return this.#candidate(pending);
          return this.#resolve(state, pending, pending.result, true);
        }
        throw new BotOwnershipError('Topic creation may have succeeded. Recover the topic before continuing.');
      }
      const attemptId = transition.automatic?.attemptId ?? transition.resume?.attemptId ?? randomUUID();
      if (transition.automatic) requireAuthority(target.botId === transition.automatic.choice.botId);
      const peers = transition.resume ? state.links.filter(l => l.attemptId !== replaceLink?.attemptId) : state.links;
      const used = [...peers, ...state.attempts.filter(a => a.status === 'pending')].map(a => a.title);
      name = typeof title === 'function' ? title(used) : transition.automatic ? topicTitle(title, undefined, used) : title;
      state.attempts.push({ sessionId: session.sessionId, sessionFile: session.sessionFile, generation: target.generation,
        replaceAttemptId: replaceLink?.attemptId, resumeNonce: transition.resume?.choice.nonce,
        writesBlocked: (!replaceLink || transition.resume) && !writes ? true : undefined,
        provisional: transition.provisional, attemptId, title: name, startedAt: new Date().toISOString(), status: 'pending' });
      this.#save(state);
      return attemptId;
    });
    if (typeof prepared !== 'string') return prepared;
    const live = () => fence() && this.snapshot(target.botId).attempts.some(a =>
      a.attemptId === prepared && a.status === 'pending' && !a.challenge);
    const result = live() ? await transport.create(target.operator!.chatId, name!, live) :
      { rejected: 'Topic creation was cancelled before submission.' };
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
      if (a.status === 'pending' && 'rejected' in result && !a.challenge) {
        a.status = 'rejected';
        this.#save(state);
        throw new BotOwnershipError(result.rejected);
      }
      if (a.status !== 'pending' || !fence()) {
        if (a.status !== 'resolved' && 'topicId' in result && Check(thread, result.topicId)) {
          a.result = result.topicId;
          this.#save(state);
        }
        throw new BotOwnershipError('Topic creation authority changed. Inspect the saved attempt.');
      }
      if ('rejected' in result) throw new BotOwnershipError(result.rejected);
      if (!Check(thread, result.topicId)) throw new BotOwnershipError('Unverified Telegram topic. Recover before retrying.');
      a.result = result.topicId;
      if (a.challenge || occupied(state, result.topicId) || revokedTopic(this.#store, state, result.topicId)) {
        this.#save(state);
        throw new BotOwnershipError('Topic creation needs recovery.');
      }
      const cleanup = (!transition.replaceLink || transition.resume) && state.cleanup === target.cleanup ? state.cleanup : undefined;
      a.cleanup = cleanup;
      if (transition.provisional && !transition.replaceLink) {
        // Keep the receiver's pending-create barrier until the mailbox and
        // assignment commit together. Recovery never inherits auto-cleanup.
        this.#save(state);
        return this.#newLink(a, result.topicId, true, cleanup);
      }
      return this.#resolve(state, a, result.topicId, true, cleanup);
    });
  }

  #newLink(a: Static<typeof attempt>, topicId: number, managed: boolean, cleanup?: string): TopicLink {
    return { ...(cleanup && { cleanup }), sessionId: a.sessionId, sessionFile: a.sessionFile, topicId, title: a.title,
      managed, attemptId: a.attemptId, nextAssignmentId: randomUUID(), retired: [], ...(a.writesBlocked && { writesBlocked: true }) };
  }

  #resolve(state: State, a: Static<typeof attempt>, topicId: number, managed: boolean, cleanup?: string) {
    requireAuthority(!occupied(state, topicId) && !revokedTopic(this.#store, state, topicId));
    if (a.replaceAttemptId) {
      const old = state.links.find(l => l.attemptId === a.replaceAttemptId);
      requireAuthority(old && (old.title === a.title || a.resumeNonce));
      delete a.challenge;
      a.result = topicId;
      a.prepared = { nextAssignmentId: randomUUID(), managed: managed && old.managed };
      this.#save(state);
      return this.#candidate(a);
    }
    a.status = 'resolved';
    delete a.challenge;
    const link = this.#newLink(a, topicId, managed, cleanup);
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
    requireAuthority(old && (!!old.assignment || !!transition.resume) === active && a?.status === 'pending' && a.prepared &&
      a.replaceAttemptId === old.attemptId && a.generation === target.generation && (a.title === old.title || a.resumeNonce) &&
      (!transition.resume || (a.cleanup && a.cleanup === state.cleanup &&
        a.attemptId === transition.resume.attemptId && a.resumeNonce === transition.resume.choice.nonce)) &&
      isDeepStrictEqual(this.#candidate(a), prepared) && !occupied(state, prepared.topicId, a.attemptId) &&
      !revokedTopic(this.#store, state, prepared.topicId));
    const link = this.#candidate(a);
    if (active) {
      // Consume the cursor ID durably before publishing an immutable mailbox.
      link.nextAssignmentId = randomUUID();
      a.prepared.nextAssignmentId = link.nextAssignmentId;
      this.#save(state);
    }
    // Manual recovery never stamps a successor.
    if (transition.resume) link.cleanup = a.cleanup;
    link.managed &&= old.managed;
    link.writesBlocked = old.writesBlocked || a.writesBlocked;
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
    requireAuthority(!this.#conversion && (!transition.resume || transition.replaceLink));
    transition = await this.#writerTransition(transition);
    return this.#store.mutateRuntime(() => {
      if (transition.replaceLink) {
        const { state, link } = this.#swap(target, transition, prepared, true);
        const paused = transition.replaceLink.assignment?.paused ?? false;
        const writesEnabled = this.#connectionWrites(target, transition, transition.resume ? link : transition.replaceLink);
        link.assignment = { assignmentId: prepared.nextAssignmentId, revision: randomUUID(), since: new Date().toISOString(),
          paused, writesEnabled, uploadsEnabled: false, typingEnabled: false };
        return this.#publish(state, link, target, transition);
      }
      const state = this.#current(target);
      const pending = state.attempts.find(a => a.attemptId === prepared.attemptId && a.status === 'pending');
      if (transition.automatic || (transition.provisional && pending)) {
        const a = pending;
        requireAuthority(a && sameSession(a, transition.session) && a.status === 'pending' && a.generation === target.generation &&
          !a.challenge && !a.replaceAttemptId && a.result && a.result === prepared.topicId && (!transition.automatic || (a.attemptId === transition.automatic.attemptId &&
            target.botId === transition.automatic.choice.botId)) &&
          !occupied(state, a.result, a.attemptId) && !revokedTopic(this.#store, state, a.result));
        this.#checkStart(state, transition);
        const release = this.#transition(transition);
        const link = this.#newLink(a, a.result, true, a.cleanup === state.cleanup ? state.cleanup : undefined);
        const writesEnabled = this.#connectionWrites(target, transition, link);
        link.assignment = { assignmentId: randomUUID(), revision: randomUUID(), since: new Date().toISOString(),
          provisional: transition.provisional, paused: false, writesEnabled, uploadsEnabled: false, typingEnabled: false };
        if (sessionTranscript(link.sessionFile, link.sessionId) === 'saved') link.assignment.savedObserved = true;
        a.status = 'resolved';
        state.links.push(link);
        return this.#publish(state, link, target, transition, release);
      }
      const link = state.links.find(l => sameSession(l, transition.session));
      requireAuthority(link && !link.deletion && !link.assignment && link.topicId === prepared.topicId && link.attemptId === prepared.attemptId &&
        link.nextAssignmentId === prepared.nextAssignmentId &&
        target.botId !== transition.replace?.botId);
      this.#checkStart(state, transition);
      const release = this.#transition(transition);
      const writesEnabled = this.#connectionWrites(target, transition, link);
      const assignmentId = link.nextAssignmentId;
      // Consume the prepared ID before publishing its immutable cursor. If interrupted,
      // a fresh projection can retry without reusing a cursor with a different cutoff.
      link.nextAssignmentId = randomUUID();
      delete link.quitCandidate;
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
        if (a.resumeNonce) delete a.cleanup;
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
