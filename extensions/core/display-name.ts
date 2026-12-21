import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, parse } from 'node:path';
import { detectEnvironment } from './avatar.ts';
import { stableBotName, stableCwdName } from './bot-name.ts';
import { nonempty, object, onlyKeys } from './model.ts';

export { stableBotName, stableCwdName };

export const displayNameVariables = {
  bot_name: 'Generated name for this bot',
  git_repo: 'Git working-tree folder',
  cwd_basename: 'Current folder',
  cwd_parent: 'Parent folder',
  session_name: 'Pi session title',
  hostname_short: 'Short machine hostname',
  os: 'windows, macos, linux or docker',
  stable_cwd: 'Friendly word for this folder',
} as const;
export type DisplayNameVariable = keyof typeof displayNameVariables;
export type DisplayNamePart = string | readonly DisplayNameVariable[];
export type DisplayNameValues = Partial<Record<DisplayNameVariable, string>>;
export type DisplayNameProvider = 'telegram' | 'discord';
export const displayNameLimits = { telegram: 64, discord: 32 } as const;
export type DisplayNameParseResult =
  | { ok: true; parts: readonly DisplayNamePart[] }
  | {
      ok: false;
      code:
        | 'empty'
        | 'unknown_variable'
        | 'empty_expression'
        | 'empty_alternative'
        | 'malformed_braces'
        | 'invalid_unicode'
        | 'unsafe_control';
      message: string;
    };
export type DisplayNameRenderResult =
  | { ok: true; value: string }
  | { ok: false; missing: readonly DisplayNameVariable[] };

const variableNames = Object.keys(displayNameVariables) as DisplayNameVariable[];
const isVariable = (value: string): value is DisplayNameVariable =>
  Object.prototype.hasOwnProperty.call(displayNameVariables, value);
const wellFormed = (value: string): boolean =>
  !/[\uD800-\uDFFF]/.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
const hasUnsafeControl = (value: string): boolean => /\p{Cc}/u.test(value);
const usableText = (value: unknown): value is string =>
  typeof value === 'string' && wellFormed(value) && !hasUnsafeControl(value);
const fail = (code: Extract<DisplayNameParseResult, { ok: false }>['code'], message: string): DisplayNameParseResult =>
  ({ ok: false, code, message });

export function parseDisplayName(source: string): DisplayNameParseResult {
  if (typeof source !== 'string' || !wellFormed(source)) return fail('invalid_unicode', 'Display name contains invalid Unicode text.');
  if (hasUnsafeControl(source)) return fail('unsafe_control', 'Display name contains unsafe control characters.');
  if (!source.trim()) return fail('empty', 'Display name is empty.');
  const parts: DisplayNamePart[] = [];
  let literal = '';
  const flush = () => {
    if (literal) parts.push(literal);
    literal = '';
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') {
      if (source[i + 1] === '{') { literal += '{'; i++; continue; }
      const end = source.indexOf('}', i + 1);
      if (end < 0) return fail('malformed_braces', 'Display name has an unterminated variable expression.');
      const inner = source.slice(i + 1, end);
      if (inner.includes('{')) return fail('malformed_braces', 'Display name variable expressions cannot be nested.');
      if (!inner) return fail('empty_expression', 'Display name contains an empty variable expression.');
      const alternatives = inner.split('|');
      if (alternatives.some((alternative) => !alternative)) {
        return fail('empty_alternative', 'Display name contains an empty variable alternative.');
      }
      for (const alternative of alternatives) {
        if (!/^[a-z_]+$/.test(alternative)) {
          return fail('malformed_braces', 'Display name variable expressions may only contain variable names separated by |.');
        }
        if (!isVariable(alternative)) return fail('unknown_variable', 'Unknown display name variable {' + alternative + '}.');
      }
      flush();
      parts.push(alternatives as DisplayNameVariable[]);
      i = end;
    } else if (ch === '}') {
      if (source[i + 1] === '}') { literal += '}'; i++; continue; }
      return fail('malformed_braces', 'Display name has an unmatched closing brace.');
    } else {
      literal += ch;
    }
  }
  flush();
  if (!parts.length) return fail('empty', 'Display name is empty.');
  return { ok: true, parts };
}

export function escapeDisplayNameLiteral(value: string): string {
  return value.replace(/\{/g, '{{').replace(/\}/g, '}}');
}

export function isDynamicDisplayName(parts: readonly DisplayNamePart[]): boolean {
  return parts.some((part) => Array.isArray(part));
}

export function referencedDisplayNameVariables(parts: readonly DisplayNamePart[]): DisplayNameVariable[] {
  const seen = new Set<DisplayNameVariable>();
  for (const part of parts) {
    if (Array.isArray(part)) for (const variable of part) seen.add(variable);
  }
  return variableNames.filter((variable) => seen.has(variable));
}

export function isNameAvailable(value: string | undefined): value is string {
  return typeof value === 'string' && !!value.trim();
}

export function renderDisplayName(
  parts: readonly DisplayNamePart[],
  values: DisplayNameValues,
): DisplayNameRenderResult {
  const missing: DisplayNameVariable[] = [];
  let value = '';
  for (const part of parts) {
    if (typeof part === 'string') { value += part; continue; }
    const chosen = part.find((variable) => isNameAvailable(values[variable]));
    if (!chosen) {
      for (const variable of part) if (!missing.includes(variable)) missing.push(variable);
    } else {
      value += values[chosen];
    }
  }
  if (missing.length) return { ok: false, missing };
  return { ok: true, value };
}

export function fitDisplayName(value: string, limit: number): string | undefined {
  if (!usableText(value) || !Number.isSafeInteger(limit) || limit <= 0) return undefined;
  if (value.length <= limit) return value.trim() ? value : undefined;
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let fitted = '';
  for (const { segment } of segmenter.segment(value)) {
    if (fitted.length + segment.length > limit) break;
    fitted += segment;
  }
  return fitted.trim() ? fitted : undefined;
}

export function displayNameHelpLines(scopeLine: string): readonly string[] {
  const width = Math.max(...variableNames.map((variable) => variable.length + 2)) + 8;
  return [
    scopeLine,
    'Enter a fixed name, or use variables to update the public name automatically.',
    ...variableNames.map((variable) => ('{' + variable + '}').padEnd(width) + displayNameVariables[variable]),
    'Example: {bot_name} · {git_repo|cwd_basename} · {hostname_short}',
    'Use | for the first available value. Double braces for literal braces.',
  ];
}

export type DisplayNameContextInput = {
  provider: DisplayNameProvider;
  botId: string;
  cwd: string;
  sessionName?: string;
  generatedName?: string;
  signal?: AbortSignal;
};
export type DisplayNameContextDeps = {
  gitRepo?: (cwd: string, signal?: AbortSignal) => Promise<string | undefined>;
  hostnameShort?: () => string | undefined;
  environment?: () => string | undefined;
};

const gitRepoCache = new Map<string, Promise<string | undefined>>();

export function invalidateDisplayNameContext(): void {
  gitRepoCache.clear();
}

const folderName = (value: string | undefined): string | undefined => {
  if (!isNameAvailable(value) || !wellFormed(value) || hasUnsafeControl(value)) return undefined;
  const name = basename(value.trimEnd());
  return isNameAvailable(name) && name !== '.' && name !== '..' ? name : undefined;
};

const defaultGitRepo = async (cwd: string, signal?: AbortSignal): Promise<string | undefined> => {
  if (signal?.aborted) return undefined;
  const env: NodeJS.ProcessEnv = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.SystemRoot !== undefined) env.SystemRoot = process.env.SystemRoot;
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        'git',
        ['rev-parse', '--show-toplevel'],
        { cwd, env, shell: false, timeout: 2000, signal, windowsHide: true, maxBuffer: 64 * 1024 },
        (error, out) => (error ? reject(error) : resolve(out)),
      );
    });
    const toplevel = stdout.replace(/(?:\r\n|\n|\r)$/, '');
    return isAbsolute(toplevel) ? folderName(toplevel) : undefined;
  } catch {
    return undefined;
  }
};

const sharedGitRepo = (cwd: string): Promise<string | undefined> => {
  let pending = gitRepoCache.get(cwd);
  if (!pending) {
    pending = defaultGitRepo(cwd);
    gitRepoCache.set(cwd, pending);
  }
  return pending;
};

export async function resolveDisplayNameValues(
  needed: ReadonlySet<DisplayNameVariable>,
  input: DisplayNameContextInput,
  deps: DisplayNameContextDeps = {},
): Promise<DisplayNameValues> {
  const values: DisplayNameValues = {};
  const set = (variable: DisplayNameVariable, value: string | undefined) => {
    if (isNameAvailable(value) && wellFormed(value) && !hasUnsafeControl(value)) values[variable] = value;
  };
  for (const variable of needed) {
    switch (variable) {
      case 'bot_name':
        set(variable, isNameAvailable(input.generatedName) ? input.generatedName : stableBotName(input.provider, input.botId));
        break;
      case 'cwd_basename': {
        if (input.cwd && parse(input.cwd).root !== input.cwd) set(variable, folderName(input.cwd));
        break;
      }
      case 'cwd_parent': {
        const parent = input.cwd ? dirname(input.cwd) : '';
        if (parent && parent !== input.cwd && parse(parent).root !== parent) set(variable, folderName(parent));
        break;
      }
      case 'session_name':
        set(variable, input.sessionName);
        break;
      case 'hostname_short': {
        let host: string | undefined;
        try { host = deps.hostnameShort ? deps.hostnameShort() : hostname(); } catch { host = undefined; }
        set(variable, host?.split('.')[0]);
        break;
      }
      case 'os': {
        let environment: string | undefined;
        try { environment = deps.environment ? deps.environment() : detectEnvironment(); } catch { environment = undefined; }
        if (environment && environment !== 'default') set(variable, environment);
        break;
      }
      case 'git_repo': {
        let repo: string | undefined;
        try {
          repo = deps.gitRepo
            ? folderName(await deps.gitRepo(input.cwd, input.signal))
            : await sharedGitRepo(input.cwd);
        } catch { repo = undefined; }
        set(variable, repo);
        break;
      }
      case 'stable_cwd':
        if (isNameAvailable(input.cwd)) set(variable, stableCwdName(input.cwd));
        break;
    }
  }
  return values;
}

export type PendingNameWrite = {
  operationId: string;
  revision: string;
  before: string | null;
  desired: string;
  assignmentId: string;
};
export type NameTargetState = {
  expected?: string | null;
  previous?: string | null;
  normalizedFrom?: string;
  pending?: PendingNameWrite;
  rejected?: string;
  override?: boolean;
  cooldownUntil?: number;
};
export type NamingRecord = {
  v: 1;
  generation: string;
  revision: string;
  generatedName?: string;
  source?: string;
  targets: Record<string, NameTargetState>;
};

export function isValidObservedName(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && wellFormed(value) && !hasUnsafeControl(value));
}

const validObservedText = (value: unknown): value is string | null => isValidObservedName(value);
const validNameText = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && wellFormed(value) && !hasUnsafeControl(value);
const sameNullable = (a: string | null, b: string | null) => a === b;

function validPending(value: unknown): value is PendingNameWrite {
  return object(value)
    && onlyKeys(value, 'operationId', 'revision', 'before', 'desired', 'assignmentId')
    && nonempty(value.operationId) && nonempty(value.revision) && nonempty(value.assignmentId)
    && (value.before === null || validObservedText(value.before))
    && validNameText(value.desired);
}

function validTarget(value: unknown, allowOverride: boolean): value is NameTargetState {
  if (!object(value) || !onlyKeys(value, 'expected', 'previous', 'normalizedFrom', 'pending', 'rejected', 'override', 'cooldownUntil')) return false;
  const hasExpected = Object.prototype.hasOwnProperty.call(value, 'expected');
  const hasPrevious = Object.prototype.hasOwnProperty.call(value, 'previous');
  const hasNormalized = Object.prototype.hasOwnProperty.call(value, 'normalizedFrom');
  if (hasExpected && !validObservedText(value.expected)) return false;
  if (hasPrevious && (!hasExpected || !validObservedText(value.previous) || sameNullable(value.previous as string | null, value.expected as string | null))) return false;
  if (hasNormalized && (!hasExpected || typeof value.expected !== 'string' || !validNameText(value.normalizedFrom) || value.normalizedFrom === value.expected)) return false;
  if (value.override !== undefined && (!allowOverride || value.override !== true)) return false;
  if (value.pending !== undefined && (!validPending(value.pending) || value.override === true)) return false;
  if (value.rejected !== undefined && (!validNameText(value.rejected) || value.pending !== undefined || value.override === true)) return false;
  if (value.cooldownUntil !== undefined
    && (typeof value.cooldownUntil !== 'number' || !Number.isSafeInteger(value.cooldownUntil) || value.cooldownUntil < 0)) return false;
  return true;
}

export function isValidNamingRecord(
  value: unknown,
  validTargetId: (id: string) => boolean,
  options?: { allowOverride?: boolean },
): value is NamingRecord {
  if (!object(value) || !onlyKeys(value, 'v', 'generation', 'revision', 'generatedName', 'source', 'targets')) return false;
  if (value.v !== 1 || !nonempty(value.generation) || !nonempty(value.revision)) return false;
  if (value.generatedName !== undefined && !validNameText(value.generatedName)) return false;
  if (value.source !== undefined) {
    if (typeof value.source !== 'string') return false;
    const parsed = parseDisplayName(value.source);
    if (!parsed.ok || !isDynamicDisplayName(parsed.parts)) return false;
  }
  if (!object(value.targets)) return false;
  const allowOverride = options?.allowOverride ?? true;
  return Object.entries(value.targets).every(([id, target]) => id.length > 0 && validTargetId(id) && validTarget(target, allowOverride));
}

export type ObservedNameTarget = { id: string; name: string | null; shown: string; readable: boolean };
export type DisplayNamePrefill =
  | { kind: 'source' | 'literal'; value: string }
  | { kind: 'empty' | 'unavailable'; hint: string };
export type PendingDecision =
  | { kind: 'converged' }
  | { kind: 'ambiguous_hold' }
  | { kind: 'external'; observed: string | null }
  | { kind: 'unreadable' };
export function classifyPendingName(pending: PendingNameWrite, observed: string | null | undefined): PendingDecision {
  if (observed === undefined || !validObservedText(observed)) return { kind: 'unreadable' };
  if (observed === pending.desired) return { kind: 'converged' };
  if (observed === pending.before) return { kind: 'ambiguous_hold' };
  return { kind: 'external', observed };
}

export type ObservedDecision =
  | { kind: 'already_desired' }
  | { kind: 'ambiguous_hold' }
  | { kind: 'external'; observed: string | null }
  | { kind: 'baseline'; observed: string | null }
  | { kind: 'write' }
  | { kind: 'unreadable' };
export function classifyObservedName(
  state: NameTargetState,
  observed: string | null | undefined,
  desired: string | undefined,
): ObservedDecision {
  if (observed === undefined || !validObservedText(observed)) return { kind: 'unreadable' };
  if (!Object.prototype.hasOwnProperty.call(state, 'expected')) return { kind: 'baseline', observed };
  const expected = state.expected as string | null;
  if (observed === expected) {
    return desired === undefined || expected === desired || state.normalizedFrom === desired
      ? { kind: 'already_desired' }
      : { kind: 'write' };
  }
  if (Object.prototype.hasOwnProperty.call(state, 'previous') && observed === state.previous) {
    return { kind: 'ambiguous_hold' };
  }
  return { kind: 'external', observed };
}

export class DisplayNameCoalescer {
  readonly #run: () => Promise<number | undefined>;
  readonly #isLive: () => boolean;
  #dirty = false;
  #draining = false;
  #task: Promise<void> | undefined;
  #resolve: (() => void) | undefined;
  #reject: ((error: unknown) => void) | undefined;
  #wake: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;

  constructor(run: () => Promise<number | undefined>, isLive: () => boolean) {
    this.#run = run;
    this.#isLive = isLive;
  }

  get dirty(): boolean { return this.#dirty; }
  get draining(): boolean { return this.#draining; }

  request(): Promise<void> {
    if (!this.#isLive()) return Promise.resolve();
    this.#dirty = true;
    this.#stopped = false;
    if (this.#wake) { clearTimeout(this.#wake); this.#wake = undefined; }
    if (!this.#task) {
      this.#task = new Promise<void>((resolve, reject) => { this.#resolve = resolve; this.#reject = reject; });
      void this.#drain();
    }
    return this.#task;
  }

  stop(): void {
    this.#stopped = true;
    this.#dirty = false;
    if (this.#wake) { clearTimeout(this.#wake); this.#wake = undefined; }
  }

  async #drain(): Promise<void> {
    this.#draining = true;
    const resolve = this.#resolve;
    const reject = this.#reject;
    try {
      while (this.#dirty) {
        this.#dirty = false;
        if (!this.#isLive()) break;
        const wake = await this.#run();
        if (this.#dirty) continue;
        if (!this.#stopped && wake !== undefined && Number.isFinite(wake) && wake >= 0 && this.#isLive()) {
          this.#wake = setTimeout(() => {
            this.#wake = undefined;
            if (this.#isLive()) void this.request();
          }, wake);
          this.#wake.unref?.();
        }
        break;
      }
      resolve?.();
    } catch (error) {
      this.#dirty = false;
      reject?.(error);
    } finally {
      this.#draining = false;
      this.#task = undefined;
      this.#resolve = undefined;
      this.#reject = undefined;
    }
  }
}
