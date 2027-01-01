import { randomUUID } from 'node:crypto';
import { nonce, ownerOf, storageError, type BotOwner, type BotRegistry } from '../core/bot-ownership.ts';
import { object, onlyKeys, samePersistedValue, timestamp } from '../core/model.ts';
import type { TelegramMode } from './accounts.ts';
import { fingerprint } from './mode.ts';
import { validTelegramBotConfiguration, type TelegramBotConfiguration } from './model.ts';
import { validateTopics, type TopicState } from './topics.ts';

export type TokenActivation = {
  source: BotOwner; assignmentId: string; paused: boolean; since: string; projectionAssignmentId?: string; setupIncomplete?: true;
};
type Files = { reservation?: BotOwner; configuration?: TelegramBotConfiguration; topics?: TopicState };
export type TokenJournal = {
  botId: string; mode: TelegramMode; sourceGeneration: string; targetGeneration: string;
  source: Files; since: string; revision: string; assignments: Record<string, string>;
  paused?: boolean; installed?: true; projectionAssignmentId?: string; setupIncomplete?: true;
};

export function startToken(botId: string, mode: TelegramMode, generation: string, source: Files,
  paused?: boolean, projectionAssignmentId?: string, setupIncomplete?: true): TokenJournal {
  const assignments = Object.fromEntries(owners(source).map(id => [id, randomUUID()]));
  return { botId, mode, sourceGeneration: generation, targetGeneration: randomUUID(), source, paused, projectionAssignmentId, setupIncomplete,
    since: new Date().toISOString(), revision: randomUUID(), assignments };
}

function owners(source: Files) {
  return [source.reservation?.assignmentId, ...source.topics?.links.map(l => l.assignment?.assignmentId) ?? []]
    .filter((id): id is string => id !== undefined);
}

export function tokenActivation(value: unknown): TokenActivation | undefined {
  if (value === undefined) return;
  if (!object(value) || !onlyKeys(value, 'source', 'assignmentId', 'paused', 'since', 'projectionAssignmentId', 'setupIncomplete') ||
    !object(value.source) || !nonce(value.assignmentId) || typeof value.paused !== 'boolean' ||
    (value.setupIncomplete !== undefined && (value.setupIncomplete !== true || !value.paused)) || typeof value.since !== 'string' || !timestamp(value.since)) throw storageError();
  const source = ownerOf(value.source);
  if (!source.sessionFile || source.assignmentId === value.assignmentId) throw storageError();
  const projection = value.projectionAssignmentId;
  if (projection !== undefined && (!nonce(projection) || projection === source.assignmentId || projection === value.assignmentId)) throw storageError();
  return { source, assignmentId: value.assignmentId, paused: value.paused, since: value.since,
    ...(projection && { projectionAssignmentId: projection }), ...(value.setupIncomplete && { setupIncomplete: true }) };
}

export function readTokenJournal(value: unknown, checksum: unknown, botId: string, mode: TelegramMode, generation: string): TokenJournal {
  if (!object(value) || !onlyKeys(value, 'botId', 'mode', 'sourceGeneration', 'targetGeneration', 'source',
    'since', 'revision', 'assignments', 'paused', 'installed', 'projectionAssignmentId', 'setupIncomplete') || fingerprint(value) !== checksum ||
    value.botId !== botId || value.mode !== mode || !nonce(value.sourceGeneration) || !nonce(value.targetGeneration) ||
    value.sourceGeneration === value.targetGeneration || generation !== (value.installed ? value.targetGeneration : value.sourceGeneration) ||
    (value.installed !== undefined && value.installed !== true) || !timestamp(value.since) || !nonce(value.revision) ||
    !object(value.source) || !onlyKeys(value.source, 'reservation', 'configuration', 'topics') || !object(value.assignments)) throw storageError();
  const journal = value as TokenJournal;
  const { source, assignments, paused, projectionAssignmentId, setupIncomplete } = journal;
  if (source.topics !== undefined) validateTopics(source.topics, botId);
  if (source.configuration !== undefined &&
      (!validTelegramBotConfiguration(source.configuration) || source.configuration.policy.botId !== botId)) throw storageError();
  if (source.reservation !== undefined && (!object(source.reservation) || !ownerOf(source.reservation).sessionFile ||
      typeof paused !== 'boolean' || !source.configuration)) throw storageError();
  if ((mode === 'shared' && (!source.topics || source.reservation)) ||
      (mode === 'dedicated' && source.topics?.links.some(l => l.assignment)) ||
      (!source.reservation && paused !== undefined) ||
      (setupIncomplete !== undefined && (setupIncomplete !== true || !source.reservation || !paused)) ||
      (projectionAssignmentId !== undefined && (!source.reservation || !nonce(projectionAssignmentId) ||
        projectionAssignmentId === source.reservation.assignmentId)) || source.topics?.attempts.some(a => a.status === 'pending') ||
      source.topics?.links.some(l => l.assignment?.provisional)) throw storageError();
  const ids = owners(source);
  const target = Object.values(assignments);
  if (Object.keys(assignments).length !== ids.length || new Set(target).size !== ids.length ||
      ids.some(id => !nonce(assignments[id]) || ids.includes(assignments[id]))) throw storageError();
  return journal;
}

export function tokenTarget(journal: TokenJournal) {
  const { source, assignments, revision, since, paused } = journal;
  const files = structuredClone(source);
  let activation: TokenActivation | undefined;
  if (files.reservation) {
    const owner = files.reservation;
    const assignmentId = assignments[owner.assignmentId];
    activation = { source: { ...owner }, assignmentId, paused: paused!, since,
      ...(journal.projectionAssignmentId && { projectionAssignmentId: journal.projectionAssignmentId }),
      ...(journal.setupIncomplete && { setupIncomplete: true }) };
    owner.assignmentId = assignmentId;
    const { uploadGrant, ...policy } = files.configuration!.policy;
    files.configuration = { revision, policy: { ...policy, assignmentFenced: true,
      ...(uploadGrant?.scope === 'profile' && { uploadGrant }) } };
  }
  if (files.topics && journal.mode === 'shared') {
    delete files.topics.cleanup;
    delete files.topics.cleanupSaved;
    for (const link of files.topics.links) {
      const assignment = link.assignment;
      if (!assignment) continue;
      link.retired.push(assignment.assignmentId);
      link.assignment = { ...assignment, since, revision, assignmentId: assignments[assignment.assignmentId],
        uploadsEnabled: false, typingEnabled: false };
    }
    validateTopics(files.topics, journal.botId);
  }
  return { files, activation };
}

export function tokenWrites(store: BotRegistry, journal: TokenJournal) {
  const { source, botId, installed } = journal;
  const { files, activation } = tokenTarget(journal);
  const entries = [
    { name: 'config-' + botId, before: source.configuration, after: files.configuration },
    { name: 'topics-' + botId, before: source.topics, after: files.topics },
    ...(activation ? [{ name: 'disconnected-' + botId + '-' + activation.source.assignmentId,
      before: undefined, after: activation.source }] : []),
    { name: 'owner-' + botId, before: source.reservation, after: files.reservation },
  ];
  const writes: (() => void)[] = [];
  for (const { name, before, after } of entries) {
    const actual = store.read(name, !name.startsWith('owner-'));
    if (samePersistedValue({ actual }, { actual: before })) {
      if (!samePersistedValue({ actual }, { actual: after })) {
        if (!after) throw storageError();
        writes.push(() => store.write(name, after, !!actual));
      }
    } else if (!installed || writes.length || !samePersistedValue({ actual }, { actual: after })) throw storageError();
  }
  return writes;
}
