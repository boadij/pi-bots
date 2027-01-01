import { watch, type FSWatcher } from 'node:fs';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { sessionTranscript, type SessionWriter } from '../core/inbox.ts';
import { RegistryBusy } from '../core/bot-ownership.ts';
import { isTelegramPairingControl, TelegramLockCleanupError, type TelegramAccounts } from './accounts.ts';
import type { TelegramMailbox, TelegramStage } from './mailbox.ts';
import { authoredTelegramControl, decodeTelegramUpdate, pollTelegram, TelegramError, type TelegramUpdate, waitTelegramRetry } from './telegram.ts';
import { mailboxScope, topicScope, type TopicAssignment, type TopicLink, type TopicScope, type TopicSnapshot } from './topics.ts';

type Participant = {
  accounts: TelegramAccounts;
  mailbox: TelegramMailbox;
  signal: AbortSignal;
  fence(): boolean;
  onError?(error: unknown): void;
};
type Receiver = Participant & {
  botId: string;
  generation: string;
  onContact?(ownsReceiver: () => boolean): void;
};
type Worker = Participant & {
  writer?: SessionWriter;
  scope: TopicScope;
  /** Outside the registry lock. Admission owns writer serialization and rechecks at commit. */
  admit(stage: TelegramStage, update: TelegramUpdate): Promise<'retire' | 'hold'>;
};

/** Directory watches are hints; subscribers must recheck durable authority. */
function watchTelegramRegistry(root: string, notify: (path: string | null) => void): FSWatcher | undefined {
  try {
    const watcher = watch(root, { persistent: false }, (_, path) => notify(path));
    watcher.on('error', () => watcher.close());
    return watcher;
  } catch { return undefined; }
}

// One local fallback per profile, only while bindings are registered. It
// checks durable state, not Telegram, and also covers missing/coalesced hints.
function bindingWakeups(root: string) {
  const subscribers = new Map<() => void, string>();
  const pending = new Set<() => void>();
  let flush: NodeJS.Immediate | undefined;
  let watcher: FSWatcher | undefined;

  const queue = (path?: string | null) => {
    for (const [check, account] of subscribers) if (!path || path === account || path === account.replace('account-', 'topics-')) pending.add(check);
    if (!pending.size || flush) return;
    flush = setImmediate(() => {
      flush = undefined;
      const checks = [...pending];
      pending.clear();
      for (const check of checks) if (subscribers.has(check)) check();
    }).unref();
  };
  const open = () => {
    if (watcher) return;
    watcher = watchTelegramRegistry(root, queue);
    watcher?.once('close', () => {
      watcher = undefined;
      queue();
    });
  };
  const timer = setInterval(() => { open(); queue(); }, 3_000).unref();
  return {
    subscribe(account: string, check: () => void) {
      subscribers.set(check, account);
      open();
      return () => {
        pending.delete(check);
        subscribers.delete(check);
        if (subscribers.size) return;
        clearInterval(timer);
        if (flush) clearImmediate(flush);
        watcher?.close();
        bindingProfiles.delete(root);
      };
    },
  };
}

const bindingProfiles = new Map<string, ReturnType<typeof bindingWakeups>>();

/** Register before the caller checks the binding's durable authority. */
export function subscribeTelegramBinding(root: string, botId: string, check: () => void) {
  let profile = bindingProfiles.get(root);
  if (!profile) {
    profile = bindingWakeups(root);
    bindingProfiles.set(root, profile);
  }
  return profile.subscribe('account-' + botId, check);
}

// Subscribe before inspecting durable state. Coalesce hints, including events
// during a pass. Missing, unsupported or failed watches only add latency.
function wakeups(root: string, name: string, signal: AbortSignal) {
  let wake = new AbortController();
  const watcher = watchTelegramRegistry(root, path => { if (!path || path === name) wake.abort(); });
  return {
    notify() { wake.abort(); },
    close() { watcher?.close(); },
    async wait() {
      await delay(15_000, undefined, { signal: AbortSignal.any([signal, wake.signal]) }).catch(() => undefined);
      wake = new AbortController();
    },
  };
}

async function route({ accounts: { topics }, mailbox, botId, generation, signal }: Receiver,
  update: TelegramUpdate, raw: unknown, fence: () => boolean) {
  const snapshot = topics.snapshot(botId);
  if (!fence() || generation !== snapshot.generation || !snapshot.operator) throw new TelegramError('held');
  const { chatId, since } = snapshot.operator;
  if (update.kind === 'topic') {
    const { observation } = update;
    if (observation.chatId === chatId && observation.context.chat.type === 'private' &&
        Date.parse(observation.triggeredAt) >= Date.parse(since)) {
      await topics.observeTopic(snapshot, observation, fence);
    }
    return;
  }
  let topicId: number;
  let time: string;
  if (update.kind === 'callback') {
    const c = update.candidate;
    if (!c?.isTopicMessage || c.context.chat.type !== 'private' || c.senderId !== chatId ||
        c.target.botId !== botId || c.target.chatId !== chatId || !c.target.topicId || c.target.topicId <= 1) return;
    topicId = c.target.topicId;
    // Publication time and registered keyboard are verified by the session,
    // not inferred from the native callback message's second-granularity date.
    time = update.observedAt;
  } else if (update.kind === 'message' || update.kind === 'unsupported') {
    const m = update.message;
    if (m.chatType !== 'private' || m.chatId !== chatId || m.senderId !== chatId || m.senderBot ||
        !m.isTopicMessage || !m.topicId || m.topicId <= 1 || isTelegramPairingControl(update)) return;
    topicId = m.topicId;
    time = m.triggeredAt;
    const recovery = update.kind === 'message' && /^\/recover ([A-Za-z0-9_-]{32})$/.exec(m.text ?? '');
    if (recovery) {
      if (authoredTelegramControl(m) && recovery[0] === m.text && Date.parse(time) >= Date.parse(since)) {
        await topics.observeRecovery(snapshot, { chatId, senderId: m.senderId, topicId, code: recovery[1] }, fence);
      }
      return;
    }
  } else return;
  if (Date.parse(time) < Date.parse(since)) return;
  const link = snapshot.links.find(item => item.topicId === topicId);
  if (!link) {
    if (snapshot.retiredLinks?.some(item => item.topicId === topicId) || topics.wasRevokedTopic(snapshot, topicId)) return;
    // Don't guess which pending creation produced a thread. Once recovery
    // starts the original create cannot activate it; allow the challenge through.
    if (snapshot.attempts.some(a => a.status === 'pending' && !a.challenge &&
      a.generation === generation && (!a.result || a.result === topicId))) throw new TelegramError('held');
    return;
  }
  if (!link.assignment || Date.parse(time) < Date.parse(link.assignment.since)) return;
  // Paused and offline assignments still receive. Revalidate the exact
  // snapshot under the registry lock before allowing the poll prefix to move.
  await topics.withReception(topicScope(snapshot, link), signal, current => {
    mailbox.stage(mailboxScope(snapshot, link), raw, () => fence() && current(),
      update.kind === 'callback' ? time : undefined, update.kind === 'unsupported');
  });
}

/** Run independently of the participant's worker. Only local contention is
 * routine; an external conflict, webhook or capability failure stops polling. */
export async function runSharedReceiver(options: Receiver): Promise<void> {
  const { accounts, mailbox, botId, generation, signal, onContact, onError } = options;
  const wake = wakeups(mailbox.root, 'runtime-' + botId, signal);
  try {
    let failures = 0;
    while (!signal.aborted && options.fence()) {
      let operation;
      try {
        operation = await accounts.openReceiver(botId, generation, signal);
      } catch (error) {
        if (error instanceof TelegramLockCleanupError) throw error;
        if (signal.aborted) return;
        if (error instanceof Error && error.message === 'Bot account or operation is already claimed.') {
          await wake.wait();
          continue;
        }
        if (!(error instanceof RegistryBusy) &&
            (!(error instanceof TelegramError) || !['unavailable', 'rate_limited'].includes(error.kind))) throw error;
        onError?.(error);
        await waitTelegramRetry(signal, failures++, error instanceof TelegramError ? error : undefined);
        continue;
      }
      const live = () => !signal.aborted && operation.fence() && options.fence();
      try {
        await pollTelegram(operation.client, {
          signal, onContact: () => onContact?.(live), onError, allowedUpdates: ['message', 'callback_query'], retryInitialConflict: true,
          fence() { if (!live()) throw new TelegramError('cancelled'); },
          handle: (update, raw) => route(options, update, raw, live),
        });
      } finally {
        // Settle even an aborted long poll before releasing the exact nonce.
        await operation.close();
      }
      return;
    }
  } finally { wake.close(); }
}

/** Cursor distance, not session delivery state. Missing evidence is an error. */
export async function waitingTelegramTopics(accounts: TelegramAccounts, mailbox: TelegramMailbox,
  snapshot: TopicSnapshot, link: TopicLink, signal?: AbortSignal): Promise<number> {
  const scope = topicScope(snapshot, link);
  const address = mailboxScope(snapshot, link);
  return accounts.topics.withAuthority(scope, () => mailbox.count(address), signal);
}

export async function drainTelegramMailbox(options: Worker): Promise<void> {
  const { accounts: { topics }, scope, mailbox, signal, admit, onError } = options;
  const live = () => !signal.aborted && options.fence();
  const owns = ({ provisional, savedObserved, paused }: TopicAssignment) => {
    if (!live() || paused) return false;
    if (!provisional) return true;
    const { writer } = options;
    if (!writer?.fence() || writer.proof.nonce !== provisional.nonce || provisional.pid !== process.pid) return false;
    const transcript = sessionTranscript(scope.sessionFile, scope.sessionId);
    return transcript === 'saved' || (transcript === 'missing' && !savedObserved);
  };
  const wake = wakeups(mailbox.root, 'mailbox-' + scope.botId + '-' + scope.assignmentId, signal);
  const unsubscribe = mailbox.onStage(scope.assignmentId, wake.notify);
  try {
    const snapshot = topics.snapshot(scope.botId);
    const link = snapshot.links.find(item => item.topicId === scope.topicId);
    if (!link || (link.assignment?.provisional && !owns(topics.current(scope)))) throw new TelegramError('cancelled');
    const address = mailboxScope(snapshot, link);
    let failures = 0;
    while (live()) {
      try {
        const batch = await topics.withAuthority(scope, assignment =>
          owns(assignment) ? mailbox.pending(address) : [], signal);
        if (!batch.length) {
          failures = 0;
          await wake.wait();
          continue;
        }
        for (const stage of batch) {
          if (!owns(topics.current(scope))) return;
          const decoded = decodeTelegramUpdate(stage.update, stage.observedAt);
          // A decoder upgrade must never turn a staged warning into a request.
          if (stage.diagnosticOnly) {
            if (decoded.kind !== 'message' && decoded.kind !== 'unsupported') throw new TelegramError('held');
            if (await admit(stage, { ...decoded, kind: 'unsupported' }) !== 'retire') throw new TelegramError('held');
          } else if (await admit(stage, decoded) !== 'retire') throw new TelegramError('held');
          await topics.withAuthority(scope, assignment => mailbox.retire(stage, () => owns(assignment)), signal);
          failures = 0;
        }
        await yieldTurn();
      } catch (error) {
        if (!live()) return;
        onError?.(error);
        await waitTelegramRetry(signal, failures++, error instanceof TelegramError ? error : undefined);
      }
    }
  } finally {
    unsubscribe();
    wake.close();
  }
}
