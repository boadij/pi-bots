import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { Type, type Static, type TProperties } from 'typebox';
import { Check } from 'typebox/value';
import { BotOwnershipError, BotRegistry, ownerOf, storageError } from '../core/bot-ownership.ts';
import { timestamp } from '../core/model.ts';
import type { TelegramMailbox, TelegramMailboxScope } from './mailbox.ts';
import type { TelegramObservation } from './model.ts';
import type { TelegramReplacement } from './accounts.ts';

const record = <T extends TProperties>(fields: T) => Type.Object(fields, { additionalProperties: false });
const key = Type.String({ pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' });
const id = Type.String({ pattern: '^[1-9][0-9]*$' });
const thread = Type.Integer({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER });
const title = Type.String({ minLength: 1, maxLength: 128 });
const session = { sessionId: Type.String(), sessionFile: Type.String() };
const operator = record({ chatId: id, since: Type.String(), revision: key });
const assignment = record({
  assignmentId: key, revision: key, since: Type.String(), paused: Type.Boolean(),
  writesEnabled: Type.Boolean(), uploadsEnabled: Type.Boolean(), typingEnabled: Type.Boolean(),
});
const attempt = record({
  ...session, attemptId: key, generation: key, title, startedAt: Type.String(),
  status: Type.Union([Type.Literal('pending'), Type.Literal('rejected'), Type.Literal('replaced'), Type.Literal('resolved')]),
  result: Type.Optional(thread), abandonedCandidate: Type.Optional(thread),
  challenge: Type.Optional(record({ code: Type.String({ pattern: '^[A-Za-z0-9_-]{32}$' }), generation: key,
    expires: Type.Integer(), candidate: Type.Optional(thread) })),
});
const link = record({
  ...session, topicId: thread, attemptId: key, title, managed: Type.Boolean(), assignment: Type.Optional(assignment),
  nextAssignmentId: key, retired: Type.Array(key),
  observedEdit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  rename: Type.Optional(record({ attemptId: key, generation: key, assignmentId: key, revision: key, title, managed: Type.Boolean() })),
});
const schema = record({
  botId: id, registrationId: key, operator: Type.Optional(operator), attempts: Type.Array(attempt), links: Type.Array(link),
});
type State = Static<typeof schema>;
export type TopicAssignment = Static<typeof assignment>;
export type TopicLink = Static<typeof link>;
export type TopicSnapshot = State & { generation: string };
export type TopicSession = { sessionId: string; sessionFile: string };
export type TopicScope = TopicSession & {
  botId: string; generation: string; chatId: string; operatorRevision: string; topicId: number;
  assignmentId: string; revision: string;
};
type Target = Pick<TopicSnapshot, 'botId' | 'generation' | 'operator'>;
type Source = TelegramReplacement | TopicScope;
export type TopicTransition = { session: TopicSession; replace?: Source; fence(): boolean };
export type TopicProvisioner = {
  /** Verify current bot, permissions, webhook and private topics before any mutation. */
  verify(fence: () => boolean): Promise<void>;
  /** Only report rejected for definite rejection/non-submission. Any exception is ambiguous. */
  create(chatId: string, title: string, fence: () => boolean): Promise<{ topicId: number } | 'rejected'>;
};

function requireAuthority(ok: unknown): asserts ok {
  if (!ok) throw new BotOwnershipError('Telegram topic authority changed or is unavailable. Check the connection again.');
}

function sameSession(a: TopicSession, b: TopicSession) {
  return a.sessionId === b.sessionId && a.sessionFile === b.sessionFile;
}

function unique<T>(items: T[], field: keyof T) {
  return new Set(items.map(item => item[field])).size === items.length;
}

function validate(value: unknown, botId: string): asserts value is State {
  if (!Check(schema, value) || value.botId !== botId || !Number.isSafeInteger(Number(botId)) || Number(botId) >= 2 ** 52) throw storageError();
  const { operator: human, attempts, links } = value;
  const assignments = links.flatMap(l => [l.nextAssignmentId, ...l.retired, ...(l.assignment ? [l.assignment.assignmentId] : [])]);
  if ((!human && (attempts.length || links.length)) ||
      (human && (!timestamp(human.since) || !Number.isSafeInteger(Number(human.chatId)) || Number(human.chatId) >= 2 ** 52 || human.chatId === botId)) ||
      !unique(links, 'sessionId') || !unique(links, 'topicId') || !unique(links, 'attemptId') ||
      new Set(assignments).size !== assignments.length || !unique(attempts, 'attemptId') ||
      !unique(attempts.filter(a => a.status === 'pending' || a.status === 'resolved'), 'sessionId')) throw storageError();
  const owners = new Map<string, string>();
  const resolved = new Map(links.map(l => [l.attemptId, l]));
  for (const entry of [...attempts, ...links]) {
    ownerOf({ ...entry, assignmentId: entry.attemptId });
    if (!entry.title.trim() || /[\uD800-\uDFFF]/u.test(entry.title) ||
        (owners.has(entry.sessionId) && owners.get(entry.sessionId) !== entry.sessionFile)) throw storageError();
    owners.set(entry.sessionId, entry.sessionFile);
  }
  for (const l of links) {
    if (l.rename && (l.managed || !l.rename.title.trim() || /[\uD800-\uDFFF]/u.test(l.rename.title) ||
        (l.rename.assignmentId !== l.assignment?.assignmentId && !l.retired.includes(l.rename.assignmentId)))) throw storageError();
  }
  for (const a of attempts) {
    const l = resolved.get(a.attemptId);
    if (!timestamp(a.startedAt) || Date.parse(a.startedAt) < Date.parse(human!.since) ||
        (a.abandonedCandidate !== undefined && a.status !== 'replaced') ||
        (a.status === 'rejected' && a.result !== undefined) || (a.challenge && a.status !== 'pending') || (a.status === 'resolved') !== !!l ||
        (l && (!sameSession(l, a) || (l.managed && l.topicId !== a.result) ||
          (l.assignment && (!timestamp(l.assignment.since) || Date.parse(l.assignment.since) < Date.parse(a.startedAt)))))) throw storageError();
    resolved.delete(a.attemptId);
  }
  if (resolved.size) throw storageError();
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
  readonly #store: BotRegistry;
  readonly #mailbox: TelegramMailbox;
  readonly #identity: TelegramTopicsIdentity;
  readonly #checkDedicated: (source: TelegramReplacement) => boolean;

  constructor(store: BotRegistry, mailbox: TelegramMailbox, identity: TelegramTopicsIdentity, checkDedicated: (source: TelegramReplacement) => boolean) {
    this.#store = store;
    this.#mailbox = mailbox;
    this.#identity = identity;
    this.#checkDedicated = checkDedicated;
  }

  #read(botId: string): State {
    if (!Check(id, botId)) throw storageError();
    const value = this.#store.read('topics-' + botId, true);
    validate(value, botId);
    return value;
  }

  #save(state: State) {
    validate(state, state.botId);
    this.#store.write('topics-' + state.botId, state, true);
  }

  registration(botId: string, registrationId: string) {
    const state = this.#read(botId);
    if (registrationId !== state.registrationId || this.#store.reservation(botId)) throw storageError();
    return state;
  }

  snapshot(botId: string) { return this.#snapshot(botId, false); }

  /** For verified local revocation only. Never grants authority to use a credential. */
  disconnectSnapshot(botId: string) { return this.#snapshot(botId, true); }

  #snapshot(botId: string, localOnly: boolean): TopicSnapshot {
    this.#store.ensure();
    const { generation, registrationId } = this.#identity(botId, localOnly);
    return { ...this.registration(botId, registrationId), generation };
  }

  #current(target: Target, localOnly = false) {
    const { generation, ...state } = this.#snapshot(target.botId, localOnly);
    requireAuthority(generation === target.generation && state.operator?.revision === target.operator?.revision &&
      state.operator?.chatId === target.operator?.chatId);
    return state;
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
  #active(sessionId: string) {
    const names = readdirSync(this.#store.root);
    const topics = new Set(names.filter(n => n.startsWith('topics-')).map(n => n.slice(7)));
    for (const name of names) {
      if (name.startsWith('account-') && !topics.has(name.slice(8)) &&
          this.#store.read(name)?.mode === 'shared') throw storageError();
    }
    return [...topics].flatMap(botId => this.#read(botId).links
      .filter(l => l.sessionId === sessionId && l.assignment).map(l => ({ botId, link: l })));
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

  /** For short local commits only, never provider calls. */
  withAuthority<T>(scope: TopicScope, action: (assignment: TopicAssignment) => T | Promise<T>, signal?: AbortSignal) {
    return this.#store.mutateRuntime(() => action(this.current(scope)), signal);
  }

  update(scope: TopicScope, changes: Partial<Pick<TopicAssignment, 'paused' | 'writesEnabled' | 'uploadsEnabled' | 'typingEnabled'>>, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const { state, assignment } = this.#scoped(scope);
      requireAuthority(fence());
      for (const flag of ['paused', 'writesEnabled', 'uploadsEnabled', 'typingEnabled'] as const) {
        if (changes[flag] !== undefined) assignment[flag] = changes[flag];
      }
      assignment.revision = randomUUID();
      this.#save(state);
      return { ...scope, revision: assignment.revision };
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

  /** Suspend automation durably before submission. Only an explicit manual edit may supersede uncertainty. */
  beginRename(scope: TopicScope, expectedTitle: string, title: string, managed: boolean, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const { state, link, assignment } = this.#scoped(scope);
      requireAuthority(!assignment.paused && assignment.writesEnabled && link.title === expectedTitle &&
        title !== expectedTitle && (!managed || link.managed) && fence());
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

  disconnect(scope: TopicScope, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const { state, link } = this.#scoped(scope, true);
      requireAuthority(fence());
      link.retired.push(scope.assignmentId);
      delete link.assignment;
      this.#save(state);
    });
  }

  /** Called only by TelegramAccounts under registry.lock. Never release a shared runtime lock. */
  prepareSlot(store: BotRegistry, session: { sessionId: string; sessionFile?: string }, replace?: TopicScope) {
    requireAuthority(store === this.#store);
    const active = this.#active(session.sessionId);
    if (!replace) {
      if (active.length) throw new BotOwnershipError('This session already has another Telegram topic assignment.');
      return;
    }
    requireAuthority(active.length === 1 && session.sessionFile && sameSession(replace, { ...session, sessionFile: session.sessionFile }));
    const { state, link } = this.#scoped(replace);
    return () => {
      link.retired.push(replace.assignmentId);
      delete link.assignment;
      this.#save(state);
    };
  }

  #transition({ session, replace, fence }: TopicTransition) {
    const dedicated = replace && 'owner' in replace ? replace : undefined;
    const release = this.prepareSlot(this.#store, session, replace && 'topicId' in replace ? replace : undefined);
    const existing = this.#store.reservations().filter(r => r.reservation.sessionId === session.sessionId);
    requireAuthority(dedicated ? existing.length === 1 && existing[0].botId === dedicated.botId &&
      dedicated.owner.sessionFile === session.sessionFile && this.#checkDedicated(dedicated) : !existing.length);
    requireAuthority(fence());
    return dedicated ? () => this.#store.delete('owner-' + dedicated.botId) : release;
  }

  #available(target: Target, transition: TopicTransition) {
    const state = this.#current(target);
    requireAuthority(state.operator && target.botId !== transition.replace?.botId);
    this.#transition(transition);
    return state;
  }

  /** Reserve once, mutate remotely without a lock, and record a verified result before activation. */
  async prepare(target: Target, transition: TopicTransition, name: string, transport: TopicProvisioner) {
    const { session } = transition;
    const fence = () => {
      try { this.#available(target, transition); return true; } catch { return false; }
    };
    requireAuthority(fence());
    await transport.verify(fence);
    const prepared = await this.#store.mutateRuntime(() => {
      const state = this.#available(target, transition);
      const existing = state.links.find(l => sameSession(l, session));
      if (existing) return existing;
      const pending = state.attempts.find(a => a.sessionId === session.sessionId && a.status === 'pending');
      if (pending) {
        if (pending.result && pending.generation === target.generation && !pending.challenge && sameSession(pending, session)) {
          return this.#resolve(state, pending, pending.result, true);
        }
        throw new BotOwnershipError('Topic creation may have succeeded. Recover the topic before continuing.');
      }
      const attemptId = randomUUID();
      state.attempts.push({ sessionId: session.sessionId, sessionFile: session.sessionFile, generation: target.generation,
        attemptId, title: name, startedAt: new Date().toISOString(), status: 'pending' });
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
      const state = this.#read(target.botId);
      const a = state.attempts.find(item => item.attemptId === prepared);
      requireAuthority(a && sameSession(a, session) && a.generation === target.generation);
      if (a.status !== 'pending' || !fence()) {
        if (result !== 'rejected' && Check(thread, result.topicId)) {
          a.result = result.topicId;
          this.#save(state);
        }
        throw new BotOwnershipError('Topic creation authority changed. Inspect the saved attempt.');
      }
      if (result === 'rejected') {
        a.status = 'rejected';
        delete a.challenge;
        this.#save(state);
        throw new BotOwnershipError('Telegram rejected topic creation.');
      }
      if (!Check(thread, result.topicId)) throw new BotOwnershipError('Unverified Telegram topic. Recover before retrying.');
      a.result = result.topicId;
      if (a.challenge || state.links.some(l => l.topicId === result.topicId)) {
        this.#save(state);
        throw new BotOwnershipError('Topic creation needs recovery.');
      }
      return this.#resolve(state, a, result.topicId, true);
    });
  }

  #resolve(state: State, a: Static<typeof attempt>, topicId: number, managed: boolean) {
    requireAuthority(!state.links.some(l => l.topicId === topicId));
    a.status = 'resolved';
    delete a.challenge;
    const link = { sessionId: a.sessionId, sessionFile: a.sessionFile, topicId, title: a.title, managed, attemptId: a.attemptId,
      nextAssignmentId: randomUUID(), retired: [] };
    state.links.push(link);
    this.#save(state);
    return link;
  }

  /** The caller prepares its non-runnable projection with prepared.nextAssignmentId under its session writer first. */
  activate(target: Target, transition: TopicTransition, prepared: TopicLink) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target);
      const link = state.links.find(l => sameSession(l, transition.session));
      requireAuthority(link && !link.assignment && link.topicId === prepared.topicId && link.attemptId === prepared.attemptId &&
        link.nextAssignmentId === prepared.nextAssignmentId &&
        target.botId !== transition.replace?.botId);
      const release = this.#transition(transition);
      const assignmentId = link.nextAssignmentId;
      // Consume the prepared ID before publishing its immutable cursor. If interrupted,
      // a fresh projection can retry without reusing a cursor with a different cutoff.
      link.nextAssignmentId = randomUUID();
      this.#save(state);
      link.assignment = { assignmentId, revision: randomUUID(), since: new Date().toISOString(),
        paused: false, writesEnabled: true, uploadsEnabled: false, typingEnabled: false };
      validate(state, state.botId);
      const snapshot = { ...state, generation: target.generation };
      this.#mailbox.initialize(mailboxScope(snapshot, link), () => transition.fence());
      requireAuthority(transition.fence());
      release?.();
      this.#save(state);
      return topicScope(snapshot, link);
    });
  }

  #abandon(state: State, a: Static<typeof attempt>) {
    a.status = 'replaced';
    if (a.challenge?.candidate) a.abandonedCandidate = a.challenge.candidate;
    delete a.challenge;
    this.#save(state);
  }

  /** Explicit local abandonment never creates, adopts, or activates a replacement. */
  abandon(target: Target, session: TopicSession, attemptId: string, fence: () => boolean) {
    return this.#store.mutateRuntime(() => {
      const state = this.#current(target, true);
      const a = state.attempts.find(item => item.attemptId === attemptId);
      requireAuthority(a?.status === 'pending' && sameSession(a, session) && fence());
      this.#abandon(state, a);
    });
  }

  /** Only an explicit replacement decision may retire an unresolved attempt. */
  recover(target: Target, transition: TopicTransition, attemptId: string,
    decision: 'replace' | 'challenge' | { code: string; topicId: number }) {
    return this.#store.mutateRuntime(() => {
      const state = this.#available(target, transition);
      const a = state.attempts.find(item => item.attemptId === attemptId);
      requireAuthority(a?.status === 'pending' && sameSession(a, transition.session));
      if (decision === 'replace') {
        this.#abandon(state, a);
        return;
      }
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
          !Check(thread, control.topicId) || state.links.some(l => l.topicId === control.topicId)) return false;
      requireAuthority(fence());
      c.candidate = control.topicId;
      this.#save(state);
      return true;
    });
  }
}

type TelegramTopicsIdentity = (botId: string, localOnly: boolean) => { generation: string; registrationId: string };
