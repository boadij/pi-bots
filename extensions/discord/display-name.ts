import { randomUUID } from 'node:crypto';
import { classifyObservedName, classifyPendingName, escapeDisplayNameLiteral, type DisplayNamePrefill, type NamingRecord } from '../core/display-name.ts';
import type { DisplayNameCommit, EditorSnapshot, TargetOutcome } from '../settings.ts';
import type { DiscordAccounts, DiscordSnapshot } from './accounts.ts';
import type { ObservedNameTarget } from '../core/display-name.ts';
import { DiscordError } from './discord.ts';
import type { DiscordGrant } from './model.ts';

export type DiscordNameWriteOutcome =
  | { kind: 'confirmed'; actual: string | null }
  | { kind: 'rejected' }
  | { kind: 'rate_limited'; retryAfterMs?: number }
  | { kind: 'uncertain' }
  | { kind: 'not_submitted' };

export type DiscordNickTransport = {
  read(guildId: string): Promise<string | null | undefined>;
  write(guildId: string, nick: string): Promise<DiscordNameWriteOutcome>;
};

export function discordNameWriteOutcome(error: unknown): DiscordNameWriteOutcome {
  if (error instanceof DiscordError) {
    if (error.status === 429) return { kind: 'rate_limited', retryAfterMs: error.retryAfterMs };
    if (error.uncertain) return { kind: 'uncertain' };
    if (error.status !== undefined) return error.status >= 500 || error.status === 408 ? { kind: 'uncertain' } : { kind: 'rejected' };
    return { kind: 'not_submitted' };
  }
  return { kind: 'uncertain' };
}

export function discordNameTargets(channels: readonly DiscordGrant[] | undefined): string[] {
  const targets: string[] = [];
  for (const channel of channels ?? []) if (channel.guildId && !targets.includes(channel.guildId)) targets.push(channel.guildId);
  return targets;
}

function cloneRecord(record: NamingRecord): NamingRecord {
  return structuredClone(record);
}

type MutableRecord = {
  record: NamingRecord;
  save(): Promise<NamingRecord>;
};

function mutableRecord(accounts: DiscordAccounts, snapshot: DiscordSnapshot, stored: NamingRecord): MutableRecord {
  let current = cloneRecord(stored);
  let saved = stored;
  return {
    get record() { return current; },
    async save() {
      current.generation = snapshot.generation;
      if (current.revision === saved.revision) current.revision = randomUUID();
      saved = await accounts.saveNameRecord(snapshot, saved.revision, current);
      current = cloneRecord(saved);
      return saved;
    },
  };
}

async function persistWithRetry(mutable: MutableRecord) {
  try { await mutable.save(); }
  catch { await mutable.save(); }
}

function freshRecord(snapshot: DiscordSnapshot): NamingRecord {
  return { v: 1, generation: snapshot.generation, revision: randomUUID(), targets: {} };
}

export async function discordNameSnapshot(
  accounts: DiscordAccounts,
  snapshot: DiscordSnapshot,
  transport: DiscordNickTransport,
  username: string,
): Promise<EditorSnapshot> {
  const status = accounts.nameRecordStatus(snapshot.botId);
  const record = status.kind === 'ok' ? status.record : undefined;
  const targetIds = discordNameTargets(snapshot.configuration.policy?.channels);
  const observed: ObservedNameTarget[] = [];
  const ambiguousOperationIds: string[] = [];
  for (const id of targetIds) {
    let name: string | null | undefined;
    try { name = await transport.read(id); } catch { name = undefined; }
    const readable = name !== undefined;
    observed.push({ id, name: readable ? (name as string | null) : null, shown: readable ? (name as string | null) ?? username : '', readable });
    const pending = record?.targets[id]?.pending;
    if (pending && readable && classifyPendingName(pending, name).kind === 'ambiguous_hold') {
      ambiguousOperationIds.push(pending.operationId);
    }
  }
  return { generation: snapshot.generation, revision: record?.revision ?? '',
    targetIds, observed, ambiguousOperationIds };
}

export function discordNamePrefill(
  record: NamingRecord | undefined,
  snapshot: EditorSnapshot,
  username: string,
): DisplayNamePrefill {
  if (record?.source) return { kind: 'source', value: record.source };
  if (!snapshot.targetIds.length) {
    return { kind: 'unavailable', hint: 'No Discord servers are configured for this bot, so there is nowhere to set a display name.' };
  }
  if (snapshot.observed.some(target => !target.readable)) {
    return { kind: 'empty', hint: 'The current name could not be read on every server. A name can only be saved once every server name can be read; servers whose names cannot be read will not be changed.' };
  }
  const first = snapshot.observed[0].name;
  if (snapshot.observed.every(target => target.name === first)) {
    return { kind: 'literal', value: escapeDisplayNameLiteral(first ?? username) };
  }
  return { kind: 'empty', hint: 'This bot uses different names across servers. A new name applies to every configured server.' };
}

export function discordNameDisclosures(record: NamingRecord | undefined, snapshot: EditorSnapshot): string[] {
  const disclosures: string[] = [];
  const overridden = snapshot.targetIds.filter(id => record?.targets[id]?.override).length;
  if (overridden) {
    disclosures.push(overridden + (overridden === 1 ? ' server has' : ' servers have') +
      ' a manually changed nickname that follows the new display name again.');
  }
  const readable = snapshot.observed.filter(target => target.readable);
  if (!record?.source && readable.length > 1 &&
    new Set(readable.map(target => target.name)).size > 1) {
    disclosures.push('This bot currently uses different nicknames across servers; saving replaces them all.');
  }
  const unreadable = snapshot.observed.filter(target => !target.readable).length;
  if (unreadable) disclosures.push(unreadable + (unreadable === 1 ? ' server name' : ' server names') + ' could not be read and will not be changed.');
  return disclosures;
}

export type ReconcileArgs = {
  accounts: DiscordAccounts;
  snapshot: DiscordSnapshot;
  transport: DiscordNickTransport;
  assignmentId: string;
  desired: string | undefined;
  isLive(): boolean;
  warn(message: string, guildId?: string): void;
  now?: () => number;
  recoverOnly?: boolean;
  currentTargets?: () => readonly string[];
  isStale?: () => boolean;
};

export type ReconcileResult = {
  wakeDelayMs?: number;
  outcomes: Map<string, TargetOutcome['kind'] | 'skipped'>;
};

export async function reconcileDiscordDisplayNames(args: ReconcileArgs): Promise<ReconcileResult> {
  const { accounts, snapshot, transport, assignmentId, desired, isLive, warn } = args;
  const now = args.now ?? Date.now;
  const outcomes = new Map<string, TargetOutcome['kind'] | 'skipped'>();
  const targetIds = discordNameTargets(snapshot.configuration.policy?.channels);
  const status = accounts.nameRecordStatus(snapshot.botId);
  if (status.kind === 'malformed') {
    warn('Discord display name settings are invalid and were not applied.', undefined);
    return { outcomes };
  }
  if (status.kind === 'absent') return { outcomes };
  const mutable = mutableRecord(accounts, snapshot, status.record);
  let dirty = false;
  let wakeAt: number | undefined;
  const definitive = new Set<string>();
  const persist = async () => {
    if (!dirty) return;
    try { await mutable.save(); }
    catch { await mutable.save(); }
    dirty = false;
  };
  const storedPendingMatches = (guildId: string, operationId: string) => {
    const fresh = accounts.nameRecordStatus(snapshot.botId);
    return fresh.kind === 'ok' && fresh.record.targets[guildId]?.pending?.operationId === operationId &&
      fresh.record.targets[guildId]?.pending?.assignmentId === assignmentId;
  };

  for (const guildId of targetIds) {
    if (!isLive()) break;
    const state = mutable.record.targets[guildId] ?? {};
    mutable.record.targets[guildId] = state;
    if (args.recoverOnly && !state.pending) { outcomes.set(guildId, 'skipped'); continue; }
    if (state.override && !state.pending) { outcomes.set(guildId, 'skipped'); continue; }
    if (state.cooldownUntil !== undefined && state.cooldownUntil > now()) {
      wakeAt = wakeAt === undefined ? state.cooldownUntil : Math.min(wakeAt, state.cooldownUntil);
      outcomes.set(guildId, 'skipped');
      continue;
    }
    let observed: string | null | undefined;
    try { observed = await transport.read(guildId); } catch { observed = undefined; }
    if (observed === undefined) { outcomes.set(guildId, 'skipped'); continue; }
    if (!isLive()) break;

    if (state.pending) {
      const decision = classifyPendingName(state.pending, observed);
      if (decision.kind === 'ambiguous_hold') { outcomes.set(guildId, 'skipped'); continue; }
      if (decision.kind === 'external') {
        delete state.pending;
        state.expected = observed;
        delete state.previous;
        delete state.normalizedFrom;
        state.override = true;
        dirty = true;
        warn('A Discord nickname changed outside Pi Bots and will not be overwritten.', guildId);
        outcomes.set(guildId, 'failed');
        continue;
      }
      if (decision.kind === 'converged') {
        state.previous = state.pending.before;
        if (state.previous === observed) delete state.previous;
        state.expected = observed;
        delete state.normalizedFrom;
        delete state.pending;
        dirty = true;
        if (desired === undefined || observed === desired) { outcomes.set(guildId, 'saved'); continue; }
      }
    }

    if (state.override) { outcomes.set(guildId, 'skipped'); continue; }

    const decision = classifyObservedName(state, observed, desired);
    if (decision.kind === 'already_desired') {
      if (Object.prototype.hasOwnProperty.call(state, 'previous')) { delete state.previous; dirty = true; }
      outcomes.set(guildId, 'saved');
      continue;
    }
    if (decision.kind === 'ambiguous_hold') { outcomes.set(guildId, 'skipped'); continue; }
    if (decision.kind === 'external') {
      state.expected = decision.observed;
      delete state.previous;
      delete state.normalizedFrom;
      state.override = true;
      dirty = true;
      warn('A Discord nickname changed outside Pi Bots and will not be overwritten.', guildId);
      outcomes.set(guildId, 'failed');
      continue;
    }
    if (decision.kind === 'baseline') {
      state.expected = decision.observed;
      dirty = true;
      if (desired === undefined || decision.observed === desired) {
        outcomes.set(guildId, 'saved');
        continue;
      }
    }
    if (decision.kind !== 'write' && decision.kind !== 'baseline') { outcomes.set(guildId, 'skipped'); continue; }
    if (desired === undefined) { outcomes.set(guildId, 'saved'); continue; }
    if (args.isStale?.()) { outcomes.set(guildId, 'skipped'); continue; }

    const before = observed;
    const revision = randomUUID();
    mutable.record.revision = revision;
    state.pending = { operationId: randomUUID(), revision, before, desired, assignmentId };
    dirty = true;
    try { await persistWithRetry(mutable); dirty = false; }
    catch {
      delete state.pending;
      warn('Discord display name intent could not be saved; no nickname was changed.', guildId);
      outcomes.set(guildId, 'failed');
      continue;
    }
    if (!isLive() || args.isStale?.() || (args.currentTargets && !args.currentTargets().includes(guildId)) ||
      !storedPendingMatches(guildId, state.pending.operationId)) {
      if (isLive() && (!args.currentTargets || args.currentTargets().includes(guildId)) && storedPendingMatches(guildId, state.pending.operationId)) {
        delete mutable.record.targets[guildId].pending;
        dirty = true;
        try { await persist(); outcomes.set(guildId, 'skipped'); }
        catch { warn('Discord display name settings could not be saved; reopen Display name to review.', guildId); outcomes.set(guildId, 'uncertain'); }
      } else outcomes.set(guildId, 'uncertain');
      continue;
    }
    const current = mutable.record.targets[guildId];
    let result: DiscordNameWriteOutcome;
    try { result = await transport.write(guildId, desired); }
    catch (error) { result = discordNameWriteOutcome(error); }
    if (!current?.pending) continue;
    if (!storedPendingMatches(guildId, current.pending.operationId)) { outcomes.set(guildId, 'uncertain'); continue; }
    if (result.kind === 'confirmed') {
      current.expected = result.actual;
      current.previous = before;
      if (current.previous === result.actual) delete current.previous;
      if (result.actual !== desired) current.normalizedFrom = desired;
      else delete current.normalizedFrom;
      delete current.pending;
      dirty = true;
      definitive.add(guildId);
      outcomes.set(guildId, 'saved');
    } else if (result.kind === 'rejected') {
      delete current.pending;
      current.override = true;
      dirty = true;
      definitive.add(guildId);
      warn('Discord rejected a nickname change on one server and it will not be retried automatically.', guildId);
      outcomes.set(guildId, 'failed');
    } else if (result.kind === 'rate_limited') {
      delete current.pending;
      dirty = true;
      if (result.retryAfterMs !== undefined) {
        current.cooldownUntil = now() + result.retryAfterMs;
        wakeAt = wakeAt === undefined ? current.cooldownUntil : Math.min(wakeAt, current.cooldownUntil);
      } else warn('Discord rate limited a nickname change; it will retry on the next relevant event.', guildId);
      definitive.add(guildId);
      outcomes.set(guildId, 'failed');
    } else if (result.kind === 'not_submitted') {
      delete current.pending;
      dirty = true;
      definitive.add(guildId);
      outcomes.set(guildId, 'failed');
    } else {
      outcomes.set(guildId, 'uncertain');
    }
  }
  try { await persist(); }
  catch {
    warn('Discord display name settings could not be saved; reopen Display name to review.', undefined);
    for (const guildId of definitive) outcomes.set(guildId, 'uncertain');
  }
  return { wakeDelayMs: wakeAt === undefined ? undefined : Math.max(0, wakeAt - now()), outcomes };
}

export type CommitArgs = {
  accounts: DiscordAccounts;
  snapshot: DiscordSnapshot;
  transport: DiscordNickTransport;
  edit: DisplayNameCommit;
  editorSnapshot: EditorSnapshot;
  assignmentId: string;
  isLive(): boolean;
  warn(message: string, guildId?: string): void;
  currentTargets?: () => readonly string[];
  isStale?: () => boolean;
};

export async function commitDiscordDisplayName(args: CommitArgs): Promise<readonly TargetOutcome[]> {
  const { accounts, snapshot, transport, edit, editorSnapshot, isLive, warn } = args;
  const targetIds = discordNameTargets(snapshot.configuration.policy?.channels);
  const failed = (ids: readonly string[]): TargetOutcome[] => ids.map(targetId => ({ targetId, kind: 'failed' }));
  if (JSON.stringify(targetIds) !== JSON.stringify(editorSnapshot.targetIds)) return failed(editorSnapshot.targetIds);
  const status = accounts.nameRecordStatus(snapshot.botId);
  if (status.kind === 'malformed') return failed(targetIds);
  const stored = status.kind === 'ok' ? status.record : freshRecord(snapshot);
  if (status.kind === 'ok' && stored.revision !== editorSnapshot.revision) return failed(targetIds);
  if (snapshot.generation !== editorSnapshot.generation) return failed(targetIds);
  const observedById = new Map(editorSnapshot.observed.map(target => [target.id, target]));

  if (edit.kind === 'dynamic') {
    for (const guildId of targetIds) {
      const editorObserved = observedById.get(guildId);
      if (!editorObserved?.readable) return failed(targetIds);
      let fresh: string | null | undefined;
      try { fresh = await transport.read(guildId); } catch { fresh = undefined; }
      if (!isLive() || fresh !== editorObserved.name) return failed(targetIds);
    }
    const record = cloneRecord(stored);
    record.generation = snapshot.generation;
    record.source = edit.source;
    for (const guildId of targetIds) {
      const state = record.targets[guildId] ?? {};
      record.targets[guildId] = state;
      delete state.override;
      delete state.previous;
      delete state.normalizedFrom;
      delete state.pending;
      state.expected = observedById.get(guildId)!.name;
    }
    record.revision = randomUUID();
    try { await accounts.saveNameRecord(snapshot, status.kind === 'ok' ? stored.revision : undefined, record); }
    catch { return failed(targetIds); }
    const result = await reconcileDiscordDisplayNames({
      accounts, snapshot, transport, assignmentId: args.assignmentId,
      desired: edit.previewedValue, isLive, warn, currentTargets: args.currentTargets, isStale: args.isStale,
    });
    return targetIds.map(targetId => {
      const kind = result.outcomes.get(targetId);
      return { targetId, kind: kind === 'saved' ? 'saved' : kind === 'uncertain' ? 'uncertain' : 'failed' };
    });
  }

  const record = cloneRecord(stored);
  record.generation = snapshot.generation;
  delete record.source;
  const outcomes = new Map<string, TargetOutcome['kind']>();
  const revision = randomUUID();
  record.revision = revision;
  for (const guildId of targetIds) {
    const state = record.targets[guildId] ?? {};
    record.targets[guildId] = state;
    const observed = observedById.get(guildId);
    if (!observed?.readable) { outcomes.set(guildId, 'uncertain'); continue; }
    const name = observed.name;
    let freshName: string | null | undefined;
    try { freshName = await transport.read(guildId); } catch { freshName = undefined; }
    if (!isLive() || freshName !== name) { outcomes.set(guildId, 'failed'); continue; }
    if (state.pending) {
      const decision = classifyPendingName(state.pending, name);
      if (decision.kind === 'ambiguous_hold' && !edit.replaceAmbiguous) { outcomes.set(guildId, 'uncertain'); continue; }
      if (decision.kind === 'converged' && state.pending.desired === edit.value) {
        state.expected = name;
        state.previous = state.pending.before;
        if (state.previous === name) delete state.previous;
        delete state.pending;
        outcomes.set(guildId, 'saved');
        continue;
      }
      delete state.pending;
    }
    delete state.override;
    if (name === edit.value) {
      state.expected = name;
      delete state.previous;
      delete state.normalizedFrom;
      outcomes.set(guildId, 'saved');
      continue;
    }
    state.expected = name;
    state.pending = { operationId: randomUUID(), revision, before: name, desired: edit.value, assignmentId: args.assignmentId };
  }
  try { await accounts.saveNameRecord(snapshot, status.kind === 'ok' ? stored.revision : undefined, record); }
  catch { return failed(targetIds); }

  for (const guildId of targetIds) {
    if (outcomes.has(guildId)) continue;
    const fresh0 = accounts.nameRecordStatus(snapshot.botId);
    if (fresh0.kind !== 'ok') { outcomes.set(guildId, 'uncertain'); continue; }
    const operationId = fresh0.record.targets[guildId]?.pending?.operationId;
    if (!operationId) { outcomes.set(guildId, 'failed'); continue; }
    if (!isLive() || (args.currentTargets && !args.currentTargets().includes(guildId))) { outcomes.set(guildId, 'uncertain'); continue; }
    let result: DiscordNameWriteOutcome;
    try { result = await transport.write(guildId, edit.value); }
    catch (error) { result = discordNameWriteOutcome(error); }
    const fresh = accounts.nameRecordStatus(snapshot.botId);
    if (fresh.kind !== 'ok') { outcomes.set(guildId, 'uncertain'); continue; }
    const writer = mutableRecord(accounts, snapshot, fresh.record);
    const target = writer.record.targets[guildId];
    if (!target?.pending || target.pending.operationId !== operationId) {
      outcomes.set(guildId, 'uncertain');
      continue;
    }
    if (result.kind === 'confirmed') {
      target.expected = result.actual;
      target.previous = target.pending.before;
      if (target.previous === result.actual) delete target.previous;
      if (result.actual !== edit.value) target.normalizedFrom = edit.value;
      else delete target.normalizedFrom;
      delete target.pending;
      outcomes.set(guildId, 'saved');
    } else if (result.kind === 'rejected') {
      delete target.pending;
      target.override = true;
      warn('Discord rejected a nickname change on one server and it will not be retried automatically.', guildId);
      outcomes.set(guildId, 'failed');
    } else if (result.kind === 'rate_limited') {
      delete target.pending;
      if (result.retryAfterMs !== undefined) target.cooldownUntil = Date.now() + result.retryAfterMs;
      else warn('Discord rate limited a nickname change; reopen Display name to retry.', guildId);
      outcomes.set(guildId, 'failed');
    } else if (result.kind === 'not_submitted') {
      delete target.pending;
      outcomes.set(guildId, 'failed');
    } else {
      outcomes.set(guildId, 'uncertain');
      continue;
    }
    try { await persistWithRetry(writer); }
    catch { outcomes.set(guildId, 'uncertain'); }
  }
  return targetIds.map(targetId => ({ targetId, kind: outcomes.get(targetId) ?? 'failed' }));
}
