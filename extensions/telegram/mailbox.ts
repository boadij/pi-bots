import { BotRegistry, nonce, ownerOf, storageError } from '../core/bot-ownership.ts';
import { hash, nonempty, object, onlyKeys, positiveInteger, samePersistedValue, sha256, timestamp } from '../core/model.ts';

export type TelegramMailboxScope = {
  botId: string; generation: string; topicId: number; assignmentId: string;
  sessionId: string; sessionFile: string; operatorId: string; chatId: string;
  operatorSince: string; assignedAt: string; revision: string;
};

export type TelegramStage = {
  scope: TelegramMailboxScope; sequence: number; observedAt: string; update: unknown; diagnosticOnly?: true;
};

const id = (v: unknown): v is string => nonempty(v) && /^[1-9]\d*$/.test(v) && Number(v) < 2 ** 52;

function checkScope(v: unknown): asserts v is TelegramMailboxScope {
  if (!object(v) || !onlyKeys(v, 'botId', 'generation', 'topicId', 'assignmentId', 'sessionId', 'sessionFile',
    'operatorId', 'chatId', 'operatorSince', 'assignedAt', 'revision') ||
    !id(v.botId) || !nonce(v.generation) || !positiveInteger(v.topicId) || v.topicId === 1 ||
    !ownerOf(v).sessionFile || !id(v.operatorId) || v.chatId !== v.operatorId || v.operatorId === v.botId ||
    !timestamp(v.operatorSince) || !timestamp(v.assignedAt) || !nonce(v.revision)) throw storageError();
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => object(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

// Telegram may randomize update_id after inactivity. A message belongs to its
// chat and a callback to its unique query, across ALL generations of the bot.
// Ignore only transport offset and JSON member order, never changed evidence.
function event(scope: TelegramMailboxScope, update: unknown) {
  if (!object(update) || !positiveInteger(update.update_id) || Object.keys(update).length !== 2) throw storageError();
  const query = update.callback_query;
  const message = object(query) ? query.message : update.message;
  const sender = object(query) ? query.from : object(message) && message.from;
  if (!object(message) || !positiveInteger(message.message_id) || !object(message.chat) ||
    message.chat.type !== 'private' || message.chat.id !== Number(scope.chatId) ||
    !object(sender) || sender.id !== Number(scope.operatorId) || sender.is_bot !== false ||
    message.is_topic_message !== true || message.message_thread_id !== scope.topicId ||
    (query !== undefined && (!object(query) || !nonempty(query.id)))) throw storageError();
  const key = object(query) ? ['callback', query.id] : ['message', message.chat.id, message.message_id];
  return { identity: hash(JSON.stringify([scope.botId, ...key])), content: hash(canonical(query ?? message)) };
}

function checkStage(v: unknown): asserts v is TelegramStage {
  if (!object(v) || !onlyKeys(v, 'scope', 'sequence', 'observedAt', 'update', 'diagnosticOnly') ||
    (v.diagnosticOnly !== undefined && v.diagnosticOnly !== true) ||
    !positiveInteger(v.sequence) || !timestamp(v.observedAt)) throw storageError();
  checkScope(v.scope);
  event(v.scope, v.update);
}

function receiptFor(item: TelegramStage) {
  return { ...event(item.scope, item.update), assignmentId: item.scope.assignmentId, sequence: item.sequence,
    stage: hash(JSON.stringify(item)) };
}

function checkFence(fence: () => boolean) {
  if (!fence()) throw new Error('Telegram mailbox authority changed.');
}

const cursorName = (scope: TelegramMailboxScope) => 'mailbox-' + scope.botId + '-' + scope.assignmentId;
const itemName = (scope: TelegramMailboxScope, sequence: number) => cursorName(scope) + '-' + sequence;
const journalName = (botId: string) => 'mailbox-commit-' + botId;

// Every call runs inside the caller's short Telegram registry critical section.
// No network or session I/O here. An immutable journal is the commit point;
// any subsequent caller finishes it under the ORIGINAL scope before proceeding.
// A directory watch is only a wake hint: reconcile via pending on cold start too.
export class TelegramMailbox {
  readonly #store: BotRegistry;
  readonly #staged = new EventTarget();
  constructor(agentDir: string) {
    this.#store = new BotRegistry(agentDir, 'telegram', id);
  }

  get root() { return this.#store.root; }

  // Local receiver and worker share this instance. Cross-process workers
  // still rely on the directory watch and periodic durable reconciliation.
  onStage(assignmentId: string, wake: () => void) {
    this.#staged.addEventListener(assignmentId, wake);
    return () => this.#staged.removeEventListener(assignmentId, wake);
  }

  #read(name: string) {
    const row = this.#store.read(name, true);
    if (!row) return undefined;
    if (!onlyKeys(row, 'value', 'digest') || !object(row.value) ||
      hash(JSON.stringify(row.value)) !== row.digest) throw storageError();
    return row.value;
  }

  #write(name: string, value: object, replace = false) {
    this.#store.write(name, { value, digest: hash(JSON.stringify(value)) }, replace);
  }

  #immutable(name: string, value: object) {
    const prior = this.#read(name);
    if (!prior) this.#write(name, value);
    else if (!samePersistedValue(prior, value)) throw storageError();
  }

  #cursor(scope: TelegramMailboxScope) {
    const row = this.#read(cursorName(scope));
    if (!row || !onlyKeys(row, 'scope', 'first', 'next') || !object(row.scope) ||
      !samePersistedValue(row.scope, { ...scope, revision: row.scope.revision }) ||
      !positiveInteger(row.first) || !positiveInteger(row.next) || Number(row.first) > Number(row.next)) throw storageError();
    checkScope(row.scope);
    return { scope: row.scope, first: Number(row.first), next: Number(row.next) };
  }

  #item(scope: TelegramMailboxScope, sequence: number) {
    const item = this.#read(itemName(scope, sequence));
    checkStage(item);
    if (item.sequence !== sequence || !samePersistedValue(item.scope, { ...scope, revision: item.scope.revision })) throw storageError();
    const expected = receiptFor(item);
    const receipt = this.#read('mailbox-event-' + expected.identity);
    if (!receipt || !samePersistedValue(receipt, expected)) throw storageError();
    return item;
  }

  #finish(botId: string) {
    const name = journalName(botId);
    const journal = this.#read(name);
    if (!journal) return;
    if (!onlyKeys(journal, 'action', 'item')) throw storageError();
    const item = journal.item;
    checkStage(item);
    const { scope, sequence } = item;
    if (scope.botId !== botId) throw storageError();
    const cursor = this.#cursor(scope);
    const path = itemName(scope, sequence);
    if (journal.action === 'stage') {
      if (sequence < cursor.first || (cursor.next !== sequence && cursor.next !== sequence + 1)) throw storageError();
      const receipt = receiptFor(item);
      this.#immutable(path, item);
      this.#immutable('mailbox-event-' + receipt.identity, receipt);
      if (cursor.next === sequence) this.#write(cursorName(scope), { ...cursor, next: sequence + 1 }, true);
    } else if (journal.action === 'retire') {
      if (cursor.first === sequence && sequence < cursor.next) {
        if (!samePersistedValue(this.#item(scope, sequence), item)) throw storageError();
        this.#write(cursorName(scope), { ...cursor, first: sequence + 1 }, true);
      } else if (cursor.first !== sequence + 1) throw storageError();
      if (this.#read(path)) this.#store.delete(path);
    } else throw storageError();
    this.#store.delete(name);
  }

  #ready(scope: TelegramMailboxScope) {
    checkScope(scope);
    this.#store.ensure(true);
    this.#finish(scope.botId);
    return this.#cursor(scope);
  }

  // Only for a fresh assignment before making it routable. Never initialize on drain.
  initialize(scope: TelegramMailboxScope, fence: () => boolean) {
    checkScope(scope);
    this.#store.ensure();
    this.#finish(scope.botId);
    checkFence(fence);
    this.#immutable(cursorName(scope), { scope, first: 1, next: 1 });
  }

  stage(scope: TelegramMailboxScope, update: unknown, fence: () => boolean, observedAt = new Date().toISOString(),
    diagnosticOnly = false) {
    const { next } = this.#ready(scope);
    const item = { scope, sequence: next, observedAt, update, ...(diagnosticOnly ? { diagnosticOnly: true } : {}) };
    checkStage(item);
    if (!positiveInteger(next + 1)) throw storageError();
    const native = event(scope, update);
    const prior = this.#read('mailbox-event-' + native.identity);
    if (prior) {
      if (!onlyKeys(prior, 'identity', 'content', 'stage', 'assignmentId', 'sequence') || !sha256(prior.stage) ||
        !nonce(prior.assignmentId) || !positiveInteger(prior.sequence) || prior.identity !== native.identity) throw storageError();
      if (prior.content !== native.content) throw new Error('Conflicting Telegram event replay.');
      const original = this.#read(cursorName({ ...scope, assignmentId: prior.assignmentId }))?.scope;
      checkScope(original);
      if (original.botId !== scope.botId || original.assignmentId !== prior.assignmentId) throw storageError();
      const { first, next: tail } = this.#cursor(original);
      const sequence = Number(prior.sequence);
      if (sequence >= tail || (sequence >= first &&
        !samePersistedValue(receiptFor(this.#item(original, sequence)), prior))) throw storageError();
      checkFence(fence);
      return 'duplicate' as const;
    }
    checkFence(fence);
    this.#write(journalName(scope.botId), { action: 'stage', item });
    this.#finish(scope.botId);
    this.#staged.dispatchEvent(new Event(scope.assignmentId));
    return 'staged' as const;
  }

  count(scope: TelegramMailboxScope) {
    const { first, next } = this.#ready(scope);
    return next - first;
  }

  pending(scope: TelegramMailboxScope, limit = 8): TelegramStage[] {
    if (!positiveInteger(limit) || limit > 100) throw new RangeError('Invalid Telegram mailbox batch size.');
    const { first, next } = this.#ready(scope);
    return Array.from({ length: Math.min(limit, next - first) }, (_, index) => this.#item(scope, first + index));
  }

  retire(item: TelegramStage, fence: () => boolean) {
    checkStage(item);
    const { first, next } = this.#ready(item.scope);
    if (first === next || first !== item.sequence || !samePersistedValue(this.#item(item.scope, first), item)) throw storageError();
    checkFence(fence);
    this.#write(journalName(item.scope.botId), { action: 'retire', item });
    this.#finish(item.scope.botId);
  }
}
