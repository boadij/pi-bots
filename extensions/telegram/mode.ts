import { randomUUID } from 'node:crypto';
import { BotOwnershipError, BotRegistry, nonce, ownerOf, storageError, type BotOwner } from '../core/bot-ownership.ts';
import { sessionTranscript } from '../core/inbox.ts';
import { digest, object, onlyKeys, samePersistedValue, timestamp } from '../core/model.ts';
import { validTelegramBotConfiguration, type TelegramBotConfiguration } from './model.ts';
import { newTopicWrites, validateTopics, type TopicSnapshot, type TopicState, type TopicSession } from './topics.ts';
import type { TelegramMode } from './accounts.ts';

type Source = {
  botId: string; mode: TelegramMode; generation: string;
  reservation?: BotOwner; configuration?: TelegramBotConfiguration; topics?: TopicSnapshot;
};
export type TelegramModeOptions = {
  operatorId: string; session?: TopicSession; paused: boolean; fence(): boolean;
};
type Pending = Omit<TelegramModeOptions, 'fence'> & {
  attemptId: string; targetGeneration: string; assignmentId?: string;
  submitted: boolean; confirmed: boolean; committing: boolean; prepared?: TopicSnapshot;
};
export type TelegramModeSnapshot = Source & { pending?: Pending; credentialGeneration?: string };
export type ModeActivation = { assignmentId: string; paused: boolean; since: string };
export type Conversion = { registrationId: string; dormant: string; activation?: ModeActivation };

// Kept inside the single protected credential record. No credential in the journal.
// Until commit, provisioning edits only prepared; source files remain untouched.
export type ModeJournal = {
  source: Source; pending: Pending;
  repairedGeneration?: string;
  commit?: { since: string; revision: string; writesEnabled?: boolean };
};
export const fingerprint = (value: object) => digest(JSON.stringify(value));

export function requireMode(condition: unknown, reason = 'Telegram mode change lost authority. Check the registration again.'): asserts condition {
  if (!condition) throw new BotOwnershipError(reason);
}

export function topicState({ generation: _generation, ...state }: TopicSnapshot): TopicState {
  validateTopics(state, state.botId);
  return state;
}

function checkSource(source: Source, options: Omit<TelegramModeOptions, 'fence'>) {
  const { botId, mode, configuration, reservation, topics } = source;
  const { operatorId, session, paused } = options;
  requireMode(typeof paused === 'boolean' && (session || !paused));
  requireMode(typeof operatorId === 'string' && /^[1-9]\d*$/.test(operatorId) && Number(operatorId) < 2 ** 52 && operatorId !== botId,
    'Verify a private Telegram operator first.');
  if (configuration && (!validTelegramBotConfiguration(configuration) || configuration.policy.botId !== botId)) throw storageError();
  if (topics && (topics.botId !== botId || topics.generation !== source.generation)) throw storageError();
  if (topics) topicState(topics);
  if (mode === 'shared' ? !topics || reservation : !configuration) throw storageError();
  const prior = configuration?.policy;
  const paired = prior?.operatorId && prior.chats[prior.operatorId] ? prior.operatorId : undefined;
  requireMode((!topics?.operator || topics.operator.chatId === operatorId) &&
    (mode !== 'dedicated' || !paired || paired === operatorId), 'Telegram private operator conflicts with this registration.');
  requireMode(!topics?.attempts.some(a => a.status === 'pending'), 'Resolve pending Telegram topic creation before changing mode.');
  const active = topics?.links.filter(link => link.assignment) ?? [];
  requireMode(active.length <= 1 && (!active.length || mode === 'shared'),
    'Disconnect the other linked sessions, including paused sessions, before changing mode.');
  const owner = reservation ?? active[0];
  if (reservation) {
    ownerOf(reservation);
    requireMode(!topics?.links.some(l => l.sessionId === reservation.sessionId && l.deletion),
      'Disconnect the dedicated owner before returning to Shared. Create a distinct replacement from its saved session.');
  }
  requireMode(owner ? session && session.sessionId === owner.sessionId && session.sessionFile === owner.sessionFile &&
    !!session.sessionFile : !session, 'Only the current saved Telegram owner can change mode. Check Sessions.');
  if (active.length) {
    requireMode(!active[0].assignment!.provisional, 'Save or disconnect the unfinished Telegram session before changing mode.');
    requireMode(paused === active[0].assignment!.paused);
  }
  if (session) requireMode(!topics?.attempts.some(a => a.sessionId === session.sessionId && a.sessionFile !== session.sessionFile),
    'The linked Telegram session file differs. Repair it before changing mode.');
}

export function savedOwner(session: TopicSession) {
  requireMode(sessionTranscript(session.sessionFile, session.sessionId) === 'saved', 'Reopen the saved Telegram owner session before changing mode.');
}

export function startMode(source: Source, { operatorId, paused, session }: TelegramModeOptions): ModeJournal {
  checkSource(source, { operatorId, session, paused });
  return { source, pending: { operatorId, paused, session: session && { sessionId: session.sessionId, sessionFile: session.sessionFile },
    attemptId: randomUUID(), targetGeneration: randomUUID(), assignmentId: session && randomUUID(), submitted: false, confirmed: false, committing: false } };
}

export function confirmMode({ source, pending }: ModeJournal) {
  if (pending.confirmed) return;
  if (source.mode === 'dedicated') {
    const state = source.topics ? topicState(structuredClone(source.topics)) :
      { botId: source.botId, registrationId: randomUUID(), links: [], attempts: [], operator: undefined };
    state.operator ??= { chatId: pending.operatorId, since: new Date().toISOString(), revision: randomUUID() };
    pending.prepared = { ...state, generation: pending.targetGeneration };
  }
  pending.confirmed = true;
}

type Files = { configuration?: TelegramBotConfiguration; topics?: TopicState; reservation?: BotOwner };

function legacyModeWrites({ configuration, topics }: Pick<Source, 'configuration' | 'topics'>) {
  return newTopicWrites(configuration?.policy.writesEnabled !== false,
    topics?.links.find(link => link.assignment)?.assignment?.writesEnabled === false);
}

export function modeWrites(source: Source) {
  const { reservation, topics } = source;
  const retained = reservation && topics?.links.find(l =>
    l.sessionId === reservation.sessionId && l.sessionFile === reservation.sessionFile);
  return newTopicWrites(legacyModeWrites(source), retained?.writesBlocked);
}

export function modeTarget({ source, pending, commit }: ModeJournal) {
  requireMode(commit && pending.confirmed);
  const { botId, configuration } = source;
  const { operatorId, session, assignmentId, paused } = pending;
  const { since, revision } = commit;
  const activation = assignmentId && { assignmentId, paused, since };
  // Older committing journals must continue producing exactly their recorded target.
  const writesEnabled = commit.writesEnabled ?? legacyModeWrites(source);
  if (source.mode === 'dedicated') {
    const topics = topicState(structuredClone(pending.prepared!));
    if (session && assignmentId) {
      const link = topics.links.find(l => l.sessionId === session.sessionId && l.sessionFile === session.sessionFile);
      requireMode(link && !link.deletion && !link.assignment, 'Finish creating or recovering the private topic first.');
      const attempt = topics.attempts.find(a => a.attemptId === link.attemptId)!;
      delete attempt.provisional;
      link.assignment = { assignmentId, revision, since, paused, writesEnabled, uploadsEnabled: false, typingEnabled: false };
    }
    validateTopics(topics, botId);
    return { mode: 'shared' as const, files: { topics, configuration, reservation: undefined },
      conversion: { registrationId: topics.registrationId, dormant: fingerprint(configuration!) } };
  }
  const topics = topicState(structuredClone(source.topics!));
  delete topics.files;
  delete topics.typing;
  delete topics.cleanup;
  delete topics.cleanupSaved;
  const link = topics.links.find(l => l.assignment);
  if (link?.assignment) {
    if (commit.writesEnabled !== undefined) link.writesBlocked = link.assignment.writesEnabled ? undefined : true;
    link.retired.push(link.assignment.assignmentId);
    delete link.assignment;
  }
  validateTopics(topics, botId);
  const policy = { botId, assignmentFenced: true as const, writesEnabled, operatorId, senders: { [operatorId]: since }, chats: { [operatorId]: since } };
  const dedicated = { revision, policy };
  if (!validTelegramBotConfiguration(dedicated)) throw storageError();
  return { mode: 'dedicated' as const, files: { topics, configuration: dedicated,
    reservation: session && assignmentId ? ownerOf({ ...session, assignmentId }) : undefined },
    conversion: { registrationId: topics.registrationId, dormant: fingerprint(topics), ...(activation && { activation }) } };
}

// Owner first on disable; topics first on enable. There is never a gap in
// session-slot evidence. A crash may leave only an exact prefix of these writes.
export function remainingWrites(store: BotRegistry, journal: ModeJournal) {
  const { source, commit } = journal;
  const before: Files = { configuration: source.configuration, reservation: source.reservation,
    topics: source.topics && topicState(source.topics) };
  const after = commit ? modeTarget(journal).files : before;
  const names = { configuration: 'config-', topics: 'topics-', reservation: 'owner-' };
  const order: (keyof Files)[] = source.mode === 'shared' ? ['configuration', 'reservation', 'topics'] : ['configuration', 'topics', 'reservation'];
  const writes: (() => void)[] = [];
  for (const key of order) {
    const name = names[key] + source.botId;
    const actual = store.read(name, key !== 'reservation');
    const next = after[key];
    if (samePersistedValue({ actual }, { actual: before[key] })) {
      if (!samePersistedValue({ actual }, { actual: next })) {
        writes.push(() => next ? store.write(name, next, !!actual) : store.delete(name));
      }
    } else if (writes.length || !samePersistedValue({ actual }, { actual: next })) throw storageError();
  }
  return writes;
}

export function modeJournal(value: unknown, checksum: unknown, botId: string, generation: string, mode: TelegramMode): ModeJournal {
  if (!object(value) || !onlyKeys(value, 'source', 'pending', 'commit', 'repairedGeneration') || fingerprint(value) !== checksum ||
      !object(value.source) || !object(value.pending)) throw storageError();
  const { source, pending, commit } = value;
  const repaired = value.repairedGeneration;
  if (source.botId !== botId || !nonce(source.generation) || (repaired ?? source.generation) !== generation || source.mode !== mode ||
      (repaired !== undefined && (!nonce(repaired) || repaired === source.generation)) ||
      !nonce(pending.attemptId) || !nonce(pending.targetGeneration) || pending.targetGeneration === generation || pending.targetGeneration === source.generation ||
      typeof pending.submitted !== 'boolean' || typeof pending.confirmed !== 'boolean' || pending.committing !== !!commit ||
      (pending.session ? !nonce(pending.assignmentId) : pending.assignmentId !== undefined) ||
      (commit !== undefined && (!object(commit) || !timestamp(commit.since) || !nonce(commit.revision) || !pending.confirmed))) throw storageError();
  const journal = value as ModeJournal;
  checkSource(journal.source, journal.pending);
  if (journal.commit?.writesEnabled !== undefined && journal.commit.writesEnabled !== modeWrites(journal.source)) throw storageError();
  const prepared = journal.pending.prepared;
  if (pending.confirmed && mode === 'dedicated') {
    if (!prepared || prepared.botId !== botId || prepared.generation !== pending.targetGeneration ||
        prepared.operator?.chatId !== pending.operatorId || prepared.links.some(link => link.assignment) ||
        (journal.source.topics && journal.source.topics.registrationId !== prepared.registrationId)) throw storageError();
    topicState(prepared);
  } else if (prepared !== undefined) throw storageError();
  return journal;
}
