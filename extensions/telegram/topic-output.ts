import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BotRegistry, RegistryBusy, storageError } from '../core/bot-ownership.ts';
import type { TelegramAccounts } from './accounts.ts';
import type { TopicLink, TopicScope } from './topics.ts';
import { type TelegramClient, TelegramError, telegramTopicColors } from './telegram.ts';

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function fit(value: string, limit: number) {
  let result = '';
  for (const { segment } of segments.segment(value)) {
    if (result.length + segment.length > limit) break;
    result += segment;
  }
  return result.trimEnd();
}

function clean(value: string) {
  const name = value.normalize().replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return /[/\\{}<>]|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|^\.+$|\p{Cs}/iu.test(name) ||
    name.toLowerCase() === hostname().toLowerCase() ? '' : name;
}

/** Only native session names, never a message or generated session summary. */
export function topicTitle(cwd: string, sessionName?: string, used: readonly string[] = []) {
  const project = clean(basename(cwd.replaceAll('\\', '/'))) || 'Pi';
  const name = clean(sessionName ?? '');
  const distinct = name.toLowerCase() !== project.toLowerCase();
  const separator = ' · ';
  const taken = new Set(used.map(s => s.toLowerCase()));
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? '' : separator + i;
    const limit = 128 - suffix.length;
    const session = distinct ? fit(name, limit) : '';
    const directory = !session ? fit(project, limit)
      : session === name ? fit(project, limit - session.length - separator.length) : '';
    const candidate = ([session, directory].filter(Boolean).join(separator) || 'Pi') + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function topicColor(sessionId: string) {
  return telegramTopicColors[createHash('sha256').update(sessionId).digest()[0] % telegramTopicColors.length];
}

export function topicLink(verifiedUsername: string, topicId: number) {
  if (!/^[a-z0-9_]{1,32}$/i.test(verifiedUsername) || !Number.isSafeInteger(topicId) || topicId <= 1) {
    throw new TelegramError('invalid_request', true);
  }
  return 'https://t.me/' + verifiedUsername + '/' + topicId;
}

type WriteKind = 'send' | 'upload' | 'feedback' | 'rename';
type Kind = WriteKind | 'typing';
export class TopicPreflightError extends TelegramError {}
export class TopicDeferred extends TopicPreflightError {}
type Budget = { until: number; nextSend: number; nextCosmetic: number };

// One verified private chat per bot. Keep flood evidence across credential and assignment changes.
export class TopicBudget {
  readonly #store: BotRegistry;
  readonly #key: string;
  constructor(agentDir: string, botId: string) {
    const valid = (id: unknown) => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
    if (!valid(botId)) throw storageError();
    this.#store = new BotRegistry(agentDir, 'telegram', valid);
    this.#key = 'output-' + botId;
  }

  #read(): Budget {
    const data = this.#store.read(this.#key);
    if (!data) return { until: 0, nextSend: 0, nextCosmetic: 0 };
    if (Object.keys(data).length !== 3 || ![data.until, data.nextSend, data.nextCosmetic]
      .every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) throw storageError();
    return data as Budget;
  }

  check() {
    const remaining = this.#read().until - Date.now();
    if (remaining > 0) throw new TopicDeferred('rate_limited', true, Math.ceil(remaining / 1000));
  }

  async reserve(kind: WriteKind, fence: () => boolean, signal?: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      const wait = await this.#store.mutateRuntime(() => {
        if (!fence()) throw new TelegramError('conflict', true);
        const budget = this.#read();
        const now = Date.now();
        const cosmetic = kind === 'rename';
        const remaining = (cosmetic ? budget.nextCosmetic : kind === 'feedback' ? 0 : budget.nextSend) - now;
        if (budget.until > now || remaining > 0) {
          if (budget.until <= now && !cosmetic && attempt < 3 && remaining <= 1000) return remaining;
          throw new TopicDeferred('rate_limited', true, Math.ceil(Math.max(budget.until - now, remaining) / 1000));
        }
        // Renaming cannot take a send slot. Feedback does not post a message.
        if (kind === 'send' || kind === 'upload') budget.nextSend = now + 1000;
        budget.nextCosmetic = now + 4000;
        this.#store.write(this.#key, budget, true);
        return 0;
      }, signal);
      if (!wait) return;
      await delay(wait, undefined, { signal });
    }
  }

  async observe(error: unknown) {
    if (error instanceof TelegramError && error.kind === 'rate_limited' && !(error instanceof TopicDeferred)) {
      await this.limited(error.retryAfter ?? 60);
    }
  }

  async limited(seconds: number) {
    const until = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + seconds * 1000);
    if (!Number.isSafeInteger(until) || seconds <= 0) throw storageError();
    await this.#store.mutateRuntime(() => {
      const budget = this.#read();
      budget.until = Math.max(budget.until, until);
      this.#store.write(this.#key, budget, true);
    });
  }
}

export class TopicOutput {
  readonly #accounts: TelegramAccounts;
  readonly #scope: TopicScope;
  readonly #writer: () => boolean;
  readonly #budget: TopicBudget;

  constructor(agentDir: string, accounts: TelegramAccounts, scope: TopicScope, writer: () => boolean) {
    this.#accounts = accounts;
    this.#scope = { ...scope };
    this.#writer = writer;
    this.#budget = new TopicBudget(agentDir, scope.botId);
  }

  checkBudget() { this.#budget.check(); }

  fence(kind: Kind) {
    try {
      if (!this.#writer()) return false;
      const a = this.#accounts.topics.current(this.#scope);
      return !a.paused && a.writesEnabled && (kind !== 'upload' || a.uploadsEnabled) &&
        (kind !== 'typing' || (a.typingEnabled && !a.provisional));
    } catch { return false; }
  }

  async rename(expectedTitle: string, title: string, managed: boolean, signal?: AbortSignal, reclaim?: TopicLink, current = () => true) {
    if (expectedTitle === title) return false;
    const scope = this.#scope;
    const { topics } = this.#accounts;
    return this.run('rename', async (_client, fence) => {
      const attempt = await topics.beginRename(scope, expectedTitle, title, managed, () => current() && fence(), reclaim);
      const client = this.#accounts.sharedClient(scope.botId, scope.generation, () => {
        this.#budget.check();
        return fence() && topics.renameCurrent(scope, attempt);
      });
      await client.editForumTopic(scope.chatId, scope.topicId, title, signal);
      return topics.finishRename(scope, attempt, fence);
    }, signal);
  }

  /** One pulse from the verified participant. The activity task owns cadence. */
  typing(current: () => boolean, signal: AbortSignal) {
    const { botId, chatId, topicId } = this.#scope;
    return this.#run('typing', client => client.typing({ botId, chatId, topicId }, signal), signal, current);
  }

  /** Caller owns the durable intent, exact target and outcome. Submit one native operation, never retry it. */
  run<T>(kind: WriteKind, submit: (client: TelegramClient, fence: () => boolean) => Promise<T>, signal?: AbortSignal) {
    return this.#run(kind, submit, signal);
  }

  async #run<T>(kind: Kind, submit: (client: TelegramClient, fence: () => boolean) => Promise<T>,
    signal?: AbortSignal, activityCurrent?: () => boolean) {
    let open = true;
    const capability = kind === 'upload' ? 'files' : kind === 'typing' ? 'typing' : undefined;
    const grant = () => {
      try { return capability && this.#accounts.topics.consent(this.#scope, capability); }
      catch { return; }
    };
    const revision = grant();
    const fence = () => open && !signal?.aborted && this.fence(kind) &&
      (!capability || (!!revision && revision === grant())) &&
      (kind !== 'typing' || activityCurrent?.() === true);
    const { botId, generation } = this.#scope;
    let submitted = false;
    // sharedClient turns a denied transport fence into a generic conflict.
    // Keep the cause only for this operation, never infer it from a later cooldown.
    let denied: TopicPreflightError | undefined;
    try {
      if (!fence()) throw new TelegramError('conflict', true);
      this.#budget.check();
      // Collapse rename work before even spending verification calls.
      if (kind === 'rename') await this.#budget.reserve(kind, fence, signal);
      const client = this.#accounts.sharedClient(botId, generation, () => {
        try { this.#budget.check(); }
        catch (error) {
          denied = error instanceof TopicDeferred ? error : new TopicPreflightError('unavailable', true);
          return false;
        }
        if (fence()) return true;
        denied = new TopicPreflightError('conflict', true);
        return false;
      });
      // Typing reuses the verified participant; its dispatch still checks the
      // current activity, assignment, generation and shared cooldown.
      if (kind !== 'typing') {
        const me = await client.getMe(signal);
        if (!fence() || me.botId !== botId || !me.hasTopicsEnabled || (await client.getWebhookInfo(signal)).active) {
          throw new TelegramError('conflict', true);
        }
        if (kind !== 'rename') await this.#budget.reserve(kind, fence, signal);
      }
      if (!fence()) throw new TelegramError('conflict', true);
      submitted = true;
      const result = await submit(client, fence);
      if (!fence()) throw new TelegramError('conflict');
      return result;
    } catch (error) {
      if (denied && (!submitted || (error instanceof TelegramError && error.definitive && error.kind === 'conflict'))) throw denied;
      // A callback error alone cannot prove that the write was never submitted.
      if (submitted && error instanceof TopicPreflightError) throw new TelegramError('unavailable');
      if (!submitted && error instanceof RegistryBusy) throw new TopicDeferred('rate_limited', true, 1);
      try { await this.#budget.observe(error); }
      catch { /* A cooldown storage failure cannot change the RPC outcome. */ }
      if (submitted && error instanceof TelegramError && error.definitive && error.kind === 'topic_unavailable') {
        // Advisory only. A stale completion must not annotate a new assignment
        // or mask the original publication outcome.
        try { await this.#accounts.topics.markUnavailable(this.#scope, fence); } catch { /* No longer authoritative. */ }
      }
      if (!submitted && !(error instanceof TopicDeferred)) {
        throw error instanceof TelegramError
          ? new TopicPreflightError(error.kind, true, error.retryAfter)
          : new TopicPreflightError('unavailable', true);
      }
      throw error;
    } finally { open = false; }
  }
}

/** One participant, one timer. Let an in-flight intent settle before reading the next title. */
export class TopicRenamer {
  #timer?: ReturnType<typeof setTimeout>;
  #next?: () => void;
  #busy = false;
  #revision = 0;

  cancel() {
    this.#revision++;
    clearTimeout(this.#timer);
    this.#next = undefined;
  }

  schedule(edit: (current: () => boolean) => Promise<unknown>, onError: (error: unknown) => void) {
    this.cancel();
    const revision = this.#revision;
    const current = () => revision === this.#revision;
    const arm = (ms = 4000) => {
      this.#timer = setTimeout(async () => {
        this.#busy = true;
        try { await edit(current); }
        catch (error) {
          if (current() && error instanceof TopicDeferred) {
            arm(Math.min(2_147_483_647, Math.max(1, error.retryAfter ?? 1) * 1000));
          } else if (current()) onError(error);
        } finally {
          this.#busy = false;
          this.#next?.();
          this.#next = undefined;
        }
      }, ms);
      this.#timer.unref();
    };
    if (this.#busy) this.#next = arm;
    else arm();
  }
}
