import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { BotOwnershipError, BotRegistry, nonce, type BotOwner } from '../core/bot-ownership.ts';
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
    links: links.map(({ sessionId, sessionFile, topicId, attemptId, assignment, nextAssignmentId, retired, rename, unavailable }) =>
      ({ sessionId, sessionFile, topicId, attemptId, nextAssignmentId, assignmentId: assignment?.assignmentId, retired, rename, unavailable })),
    attempts: state.attempts.map(({ attemptId, sessionId, sessionFile, generation, startedAt, status, result,
      replaceAttemptId, abandonedCandidate, challenge, prepared }) => ({ attemptId, sessionId, sessionFile, generation, startedAt,
      status, result, replaceAttemptId, abandonedCandidate, candidate: challenge?.candidate, nextAssignmentId: prepared?.nextAssignmentId })),
  };
}

export function previewRemoval(store: BotRegistry, botId: string, account: {
  generation: string; role: 'agent' | 'manager'; mode: TelegramMode; username: string; transition?: ModeJournal;
} | undefined, reservation?: BotOwner, topics?: TopicState) {
  const pending = account?.transition?.pending;
  const active = topics?.links.filter(l => l.assignment) ?? [];
  const count = active.length + Number(!!reservation);
  const uncertain = !!pending || !!topics?.attempts.some(a => a.status === 'pending') ||
    !!topics?.links.some(l => l.rename || l.assignment?.provisional);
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
