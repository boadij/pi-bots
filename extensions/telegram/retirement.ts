import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { BotOwnershipError, BotRegistry, nonce, ownerOf, type BotOwner } from '../core/bot-ownership.ts';
import { object, onlyKeys, samePersistedValue, sha256 } from '../core/model.ts';
import { fingerprint, type ModeJournal } from './mode.ts';
import type { TopicState } from './topics.ts';
import type { TelegramMode } from './accounts.ts';

export const removalStorageError = () => new BotOwnershipError('Cannot verify Telegram removal storage. Restore the matching protected registry files before retrying.');
const files = ['owner-', 'topics-', 'config-'] as const;
function inventory(store: BotRegistry, botId: string) {
  return files.map(prefix => {
    const row = store.read(prefix + botId, prefix !== 'owner-');
    return row ? fingerprint(row) : null;
  });
}

// Keep assignment/mailbox identities and uncertain outcomes, never policy,
// credentials, pairing grants, provisional writer proofs or challenge codes.
function history(state: TopicState) {
  const links = [...state.links, ...(state.retiredLinks ?? [])];
  return {
    registrationId: state.registrationId,
    links: links.map(({ sessionId, sessionFile, topicId, attemptId, assignment, nextAssignmentId, retired, rename, unavailable, deletion }) =>
      ({ sessionId, sessionFile, topicId, attemptId, nextAssignmentId, assignmentId: assignment?.assignmentId, retired, rename, unavailable, deletion,
        deletionChat: deletion && state.operator?.chatId })),
    attempts: state.attempts.map(({ attemptId, sessionId, sessionFile, generation, startedAt, status, result,
      replaceAttemptId, abandonedCandidate, challenge, prepared }) => ({ attemptId, sessionId, sessionFile, generation, startedAt,
      status, result, replaceAttemptId, abandonedCandidate, candidate: challenge?.candidate, nextAssignmentId: prepared?.nextAssignmentId })),
  };
}

// This archive is written before the atomic namespace reset. Until the live
// revision changes it is only a prepared record and grants no retirement.
function accessArchive(store: BotRegistry, botId: string, revision: string) {
  const name = 'revoked-access-' + botId + '-' + revision;
  const row = store.read(name, true);
  if (!row) return;
  const data = row.access;
  if (!object(data) || fingerprint(data) !== row.checksum || !object(data.operator) ||
      data.operator.revision !== revision || data.botId !== botId) throw removalStorageError();
  return data as AccessHistory;
}

type AccessHistory = { botId: string; operator: NonNullable<TopicState['operator']>; topics: ReturnType<typeof history> };

function saveAccessArchive(store: BotRegistry, access: AccessHistory) {
  store.write('revoked-access-' + access.botId + '-' + access.operator.revision,
    { access, checksum: fingerprint(access) }, true);
}

export function archiveAccess(store: BotRegistry, state: TopicState) {
  if (!state.operator) throw removalStorageError();
  saveAccessArchive(store, { botId: state.botId, operator: state.operator, topics: history(state) });
}

function revokedAccess(store: BotRegistry, botId: string, active?: TopicState['operator']) {
  const prefix = 'revoked-access-' + botId + '-';
  return readdirSync(store.root).filter(name => name.startsWith(prefix)).flatMap(name => {
    const revision = name.slice(prefix.length);
    if (!nonce(revision)) throw removalStorageError();
    if (revision === active?.revision) return [];
    const archive = accessArchive(store, botId, revision);
    return archive ? [archive] : [];
  });
}

export function revokedTopic(store: BotRegistry, state: TopicState, topicId: number) {
  if (!state.operator) return false;
  const excluded = (topics?: ReturnType<typeof history>) =>
    topics?.links.some(l => l.topicId === topicId && l.deletionChat === state.operator?.chatId && l.deletion);
  if (archives(store, state.botId).some(r => excluded(r.topics) || excluded(r.transition?.prepared))) return true;
  return revokedAccess(store, state.botId, state.operator).some(({ operator, topics }) =>
    excluded(topics) || !!state.accessRevision && topics.registrationId === state.registrationId && operator.chatId === state.operator?.chatId &&
    (topics.links.some(l => l.topicId === topicId) ||
      topics.attempts.some(a => a.result === topicId || a.candidate === topicId || a.abandonedCandidate === topicId)));
}

export function recordRevokedCreation(store: BotRegistry, state: TopicState | undefined, target: {
  botId: string; operator?: TopicState['operator'];
}, attemptId: string, session: { sessionId: string; sessionFile: string }, generation: string, topicId: number) {
  const old = target.operator;
  if (!old || old.revision === state?.operator?.revision) return;
  const archive = accessArchive(store, target.botId, old.revision);
  const attempt = archive?.topics.attempts.find(a => a.attemptId === attemptId && a.generation === generation &&
    a.sessionId === session.sessionId && a.sessionFile === session.sessionFile);
  if (archive && attempt && attempt.result === undefined) {
    attempt.result = topicId;
    saveAccessArchive(store, archive);
  }
}

export function retiredAccessAssignment(store: BotRegistry, botId: string, active: TopicState['operator'], assignmentId: string) {
  return revokedAccess(store, botId, active).some(({ topics }) =>
    topics.links.some(l => l.assignmentId === assignmentId || l.nextAssignmentId === assignmentId || l.retired.includes(assignmentId)) ||
    topics.attempts.some(a => a.nextAssignmentId === assignmentId));
}

export function previewRemoval(store: BotRegistry, botId: string, account: {
  generation: string; role: 'agent' | 'manager'; mode: TelegramMode; username: string; transition?: ModeJournal;
} | undefined, reservation?: BotOwner, topics?: TopicState) {
  const pending = account?.transition?.pending;
  const active = topics?.links.filter(l => l.assignment) ?? [];
  const count = active.length + Number(!!reservation);
  const uncertain = !!pending || !!topics?.attempts.some(a => a.status === 'pending') ||
    !!topics?.links.some(l => l.rename || l.assignment?.provisional || l.deletion?.status === 'intent' || l.deletion?.status === 'uncertain');
  const hashes = inventory(store, botId);
  const snapshot = { botId, generation: account?.generation, username: account?.username, role: account?.role,
    mode: account?.mode, reservation, count, uncertain, scope: fingerprint({ account, hashes }) };
  const retirement = {
    ...snapshot, hashes, topics: topics && history(topics),
    transition: pending && { attemptId: pending.attemptId, targetGeneration: pending.targetGeneration,
      assignmentId: pending.assignmentId, submitted: pending.submitted, confirmed: pending.confirmed, committing: pending.committing,
      prepared: pending.prepared && history(pending.prepared) },
  };
  return { snapshot, retirement };
}

type Retirement = ReturnType<typeof previewRemoval>['retirement'] & { id: string };
function checked(row: Record<string, unknown> | undefined, botId: string): Retirement {
  const data = row?.retirement;
  if (!row || !onlyKeys(row, 'retirement', 'checksum') || !object(data) || data.botId !== botId || !nonce(data.id) ||
      !Array.isArray(data.hashes) || data.hashes.length !== files.length || data.hashes.some(h => h !== null && !sha256(h)) ||
      fingerprint(data) !== row.checksum) throw removalStorageError();
  return data as Retirement;
}

export function archives(store: BotRegistry, botId: string) {
  const prefix = 'retired-' + botId + '-';
  return readdirSync(store.root).filter(name => name.startsWith(prefix)).map(name => {
    const record = checked(store.read(name, true), botId);
    if (name !== prefix + record.id) throw removalStorageError();
    return record;
  });
}

/** Absence of a live claim is not proof of an independent fresh session. */
export function hasRetiredSession(store: BotRegistry, session: { sessionId: string; sessionFile: string }) {
  const match = (entry: { sessionId: string; sessionFile?: string }) =>
    entry.sessionId === session.sessionId || entry.sessionFile === session.sessionFile;
  for (const name of readdirSync(store.root)) {
    if (name.startsWith('disconnected-')) {
      const row = store.read(name);
      if (!row || match(ownerOf(row))) return true;
    } else if (name.startsWith('retired-')) {
      const record = checked(store.read(name, true), name.split('-')[1]);
      if ((record.reservation && match(record.reservation)) || record.topics?.attempts.some(match) ||
          record.transition?.prepared?.attempts.some(match)) return true;
    } else if (name.startsWith('revoked-access-')) {
      const [, , botId, ...revision] = name.split('-');
      if (accessArchive(store, botId, revision.join('-'))?.topics.attempts.some(match)) return true;
    }
  }
  return false;
}

export function retiredAssignment(store: BotRegistry, botId: string, assignmentId: string) {
  const row = store.read('account-' + botId, true);
  const records = archives(store, botId);
  if (row?.retirement !== undefined) records.push(checked(row, botId));
  return records.some(r => r.reservation?.assignmentId === assignmentId || r.transition?.assignmentId === assignmentId ||
    r.topics?.links.some(l => l.assignmentId === assignmentId || l.nextAssignmentId === assignmentId || l.retired.includes(assignmentId)) ||
    r.topics?.attempts.some(a => a.nextAssignmentId === assignmentId));
}

// Called only with registry ownership. The atomic credential replacement
// revokes all generations before cleanup. Never delete a changed file.
export function finishRemoval(store: BotRegistry, botId: string) {
  const name = 'account-' + botId;
  const row = store.read(name, true);
  if (row?.retirement === undefined) return;
  const record = checked(row, botId);
  const archive = 'retired-' + botId + '-' + record.id;
  const prior = store.read(archive, true);
  if (prior && !samePersistedValue(prior, row)) throw removalStorageError();
  const actual = inventory(store, botId);
  if (actual.some((hash, i) => hash && hash !== record.hashes[i])) throw removalStorageError();
  if (!prior) store.write(archive, row, true);
  const saved = store.read(archive, true);
  if (!saved || !samePersistedValue(saved, row)) throw removalStorageError();
  files.forEach((prefix, i) => { if (actual[i]) store.delete(prefix + botId); });
  if (inventory(store, botId).some(Boolean)) throw removalStorageError();
  store.delete(name);
}

export function commitRemoval(store: BotRegistry, preview: ReturnType<typeof previewRemoval>) {
  const retirement = { ...preview.retirement, id: randomUUID() };
  store.write('account-' + retirement.botId, { retirement, checksum: fingerprint(retirement) }, true);
  finishRemoval(store, retirement.botId);
}
