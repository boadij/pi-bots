import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DisplayNameCoalescer,
  classifyObservedName,
  classifyPendingName,
  displayNameHelpLines,
  displayNameLimits,
  displayNameVariables,
  escapeDisplayNameLiteral,
  fitDisplayName,
  invalidateDisplayNameContext,
  isDynamicDisplayName,
  isValidNamingRecord,
  isValidObservedName,
  parseDisplayName,
  referencedDisplayNameVariables,
  renderDisplayName,
  resolveDisplayNameValues,
  stableBotName,
  stableCwdName,
  type NamingRecord,
} from '../extensions/core/display-name.ts';

const restoreEnv = (saved: Record<string, string | undefined>) => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};
const partsOf = (source: string) => {
  const parsed = parseDisplayName(source);
  assert.ok(parsed.ok, source);
  return parsed.parts;
};
const baseInput = { provider: 'telegram' as const, botId: '123', cwd: '/home/user/project/sub' };

test('parses all eight variables, escapes and fallbacks without re-parsing values', () => {
  assert.deepEqual(Object.keys(displayNameVariables), [
    'bot_name', 'git_repo', 'cwd_basename', 'cwd_parent', 'session_name', 'hostname_short', 'os', 'stable_cwd',
  ]);
  const parts = partsOf('{{x}} {bot_name} · {git_repo|cwd_basename} · {os}');
  assert.equal(isDynamicDisplayName(parts), true);
  assert.deepEqual(referencedDisplayNameVariables(parts), ['bot_name', 'git_repo', 'cwd_basename', 'os']);
  assert.deepEqual(
    renderDisplayName(parts, { bot_name: '{git_repo}', cwd_basename: 'sub', os: 'linux' }),
    { ok: true, value: '{x} {git_repo} · sub · linux' },
  );
  assert.deepEqual(renderDisplayName(partsOf('{git_repo|cwd_basename}'), {}), {
    ok: false, missing: ['git_repo', 'cwd_basename'],
  });
  assert.equal(escapeDisplayNameLiteral('{bot_name} }'), '{{bot_name}} }}');
  assert.deepEqual(renderDisplayName(partsOf(escapeDisplayNameLiteral('{bot_name}')), {}), {
    ok: true, value: '{bot_name}',
  });
  assert.equal(isDynamicDisplayName(partsOf('plain')), false);
});

test('rejects empty, unknown, malformed, nested, control and invalid-Unicode sources', () => {
  const codeOf = (source: string) => {
    const parsed = parseDisplayName(source);
    assert.equal(parsed.ok, false, source);
    return parsed.ok ? '' : parsed.code;
  };
  assert.equal(codeOf('  '), 'empty');
  assert.equal(codeOf('{unknown}'), 'unknown_variable');
  assert.equal(codeOf('{bot_name|unknown}'), 'unknown_variable');
  assert.equal(codeOf('{}'), 'empty_expression');
  assert.equal(codeOf('{bot_name|}'), 'empty_alternative');
  assert.equal(codeOf('{{bot_name}'), 'malformed_braces');
  assert.equal(codeOf('{bot_name'), 'malformed_braces');
  assert.equal(codeOf('name}'), 'malformed_braces');
  assert.equal(codeOf('{bot_name }'), 'malformed_braces');
  assert.equal(codeOf('{{bot_name}}'.replace('}}', '}')), 'malformed_braces');
  assert.equal(codeOf('a\nb'), 'unsafe_control');
  assert.equal(codeOf('\uD800'), 'invalid_unicode');
  assert.equal(codeOf('{bot_name|{os}}'), 'malformed_braces');
});

test('local UTF-16 budget assumption (Pi Bots policy, not verified provider units): exact astral limits fit', () => {
  assert.deepEqual(displayNameLimits, { telegram: 64, discord: 32 });
  const telegramExact = '\u{1F600}'.repeat(32);
  assert.equal(telegramExact.length, 64);
  assert.equal(fitDisplayName(telegramExact, displayNameLimits.telegram), telegramExact);
  assert.equal(fitDisplayName(telegramExact + 'a', displayNameLimits.telegram), telegramExact);
  const discordExact = '\u{1F600}'.repeat(16);
  assert.equal(fitDisplayName(discordExact, displayNameLimits.discord), discordExact);
  assert.equal(fitDisplayName(discordExact + 'a', displayNameLimits.discord), discordExact);
});

test('local UTF-16 budget assumption: combined and ZWJ clusters are never split and empty results fit nothing', () => {
  assert.equal(fitDisplayName('ae\u0301b', 3), 'ae\u0301');
  assert.equal(fitDisplayName('ae\u0301b', 2), 'a');
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
  assert.equal(fitDisplayName(family, family.length), family);
  assert.equal(fitDisplayName(family + 'x', family.length), family);
  assert.equal(fitDisplayName(family, family.length - 1), undefined);
  assert.equal(fitDisplayName('e\u0301x', 1), undefined);
  assert.equal(fitDisplayName('   ', 32), undefined);
  assert.equal(fitDisplayName('x', 0), undefined);
});

test('stable bot and cwd words are pinned by domain-separated digest', () => {
  assert.equal(stableBotName('telegram', '123'), 'Bit');
  assert.equal(stableBotName('discord', '123'), 'Arc');
  assert.equal(stableBotName('telegram', '999'), 'Astro');
  assert.equal(stableCwdName('/home/user/project'), 'Quark');
  assert.equal(stableCwdName('/tmp/x'), 'Axis');
});

test('context resolution uses cwd components, verbatim session title, first hostname label and non-default os', async () => {
  const values = await resolveDisplayNameValues(
    new Set(['bot_name', 'cwd_basename', 'cwd_parent', 'session_name', 'hostname_short', 'os', 'stable_cwd']),
    { ...baseInput, sessionName: '  My Title  ' },
    { hostnameShort: () => 'laptop.localdomain', environment: () => 'macos' },
  );
  assert.deepEqual(values, {
    bot_name: 'Bit',
    cwd_basename: 'sub',
    cwd_parent: 'project',
    session_name: '  My Title  ',
    hostname_short: 'laptop',
    os: 'macos',
    stable_cwd: stableCwdName(baseInput.cwd),
  });
  assert.deepEqual(await resolveDisplayNameValues(new Set(['os']), baseInput, { environment: () => 'default' }), {});
  assert.deepEqual(await resolveDisplayNameValues(new Set(['bot_name']), { ...baseInput, generatedName: 'Atlas' }), {
    bot_name: 'Atlas',
  });
});

test('roots have no basename or parent component', async () => {
  assert.deepEqual(await resolveDisplayNameValues(new Set(['cwd_basename', 'cwd_parent']), { ...baseInput, cwd: '/' }), {});
  assert.deepEqual(await resolveDisplayNameValues(new Set(['cwd_parent']), { ...baseInput, cwd: '/project' }), {});
  assert.deepEqual(
    await resolveDisplayNameValues(new Set(['cwd_basename']), { ...baseInput, cwd: '/project' }),
    { cwd_basename: 'project' },
  );
});

test('git_repo uses the injected bounded lookup basename and falls back when unavailable', async () => {
  let calls = 0;
  const values = await resolveDisplayNameValues(new Set(['git_repo']), baseInput, {
    gitRepo: async (cwd) => { calls++; assert.equal(cwd, baseInput.cwd); return '/work/myrepo'; },
  });
  assert.deepEqual(values, { git_repo: 'myrepo' });
  assert.equal(calls, 1);
  for (const gitRepo of [async () => undefined, async () => { throw new Error('refused'); }]) {
    assert.deepEqual(await resolveDisplayNameValues(new Set(['git_repo']), baseInput, { gitRepo }), {});
    assert.deepEqual(
      renderDisplayName(partsOf('{git_repo|cwd_basename}'), await resolveDisplayNameValues(new Set(['git_repo', 'cwd_basename']), baseInput, { gitRepo })),
      { ok: true, value: 'sub' },
    );
  }
  assert.deepEqual(await resolveDisplayNameValues(new Set(['git_repo']), baseInput, { gitRepo: async () => '/' }), {});
  invalidateDisplayNameContext();
  assert.deepEqual(await resolveDisplayNameValues(new Set(['git_repo']), { ...baseInput, cwd: '/definitely/not/a/repo-xyz-display-name' }), {});
});

test('real git discovery resolves nested cwd and linked worktree toplevel basenames', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-bots-display-name-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  const repo = join(root, 'mainrepo');
  mkdirSync(join(repo, 'deep', 'nested'), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'init');
  invalidateDisplayNameContext();
  assert.deepEqual(
    await resolveDisplayNameValues(new Set(['git_repo']), { ...baseInput, cwd: join(repo, 'deep', 'nested') }),
    { git_repo: 'mainrepo' },
  );
  const linked = join(root, 'linkedrepo');
  git(repo, 'worktree', 'add', '-q', linked);
  mkdirSync(join(linked, 'inner'), { recursive: true });
  invalidateDisplayNameContext();
  assert.deepEqual(
    await resolveDisplayNameValues(new Set(['git_repo']), { ...baseInput, cwd: join(linked, 'inner') }),
    { git_repo: 'linkedrepo' },
  );
});

test('real git lookup ignores inherited GIT_DIR/GIT_WORK_TREE overrides', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-bots-display-name-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'cleanrepo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q'], { encoding: 'utf8' });
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = join(root, 'bogus.git');
  process.env.GIT_WORK_TREE = root;
  t.after(() => restoreEnv(saved));
  invalidateDisplayNameContext();
  assert.deepEqual(await resolveDisplayNameValues(new Set(['git_repo']), { ...baseInput, cwd: repo }), { git_repo: 'cleanrepo' });
});

test('git shim refusal, argv and stripped environment are honored', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-bots-display-name-shim-'));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const capture = join(root, 'capture.txt');
  const savedPath = process.env.PATH;
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    restoreEnv({ PATH: savedPath, ...saved });
  });
  const shim = (body: string) => {
    writeFileSync(join(bin, 'git'), '#!/bin/sh\n' + `printf 'args=%s GIT_DIR=%s GIT_WORK_TREE=%s\\n' "$*" "${'$'}{GIT_DIR:-}" "${'$'}{GIT_WORK_TREE:-}" >> '${capture}'\n` + body + '\n', { mode: 0o755 });
    chmodSync(join(bin, 'git'), 0o755);
  };
  process.env.PATH = bin + ':' + (savedPath ?? '');
  process.env.GIT_DIR = join(root, 'bogus.git');
  process.env.GIT_WORK_TREE = root;
  shim("printf '/somewhere/override-repo\\n'");
  invalidateDisplayNameContext();
  assert.deepEqual(await resolveDisplayNameValues(new Set(['git_repo']), { ...baseInput, cwd: root }), { git_repo: 'override-repo' });
  shim('echo "fatal: detected dubious ownership" >&2\nexit 128');
  invalidateDisplayNameContext();
  assert.deepEqual(await resolveDisplayNameValues(new Set(['git_repo']), { ...baseInput, cwd: root }), {});
  const captured = readFileSync(capture, 'utf8');
  assert.match(captured, /args=rev-parse --show-toplevel GIT_DIR= GIT_WORK_TREE=\n/g);
  assert.equal(captured.match(/args=rev-parse/g)?.length, 2);
});

test('help lines show the scope, every variable, the example and pipe guidance', () => {
  const lines = displayNameHelpLines('Discord server nickname in each configured server.');
  assert.match(lines[0], /Discord server/);
  for (const [name, description] of Object.entries(displayNameVariables)) {
    assert.ok(lines.some((line) => line.includes('{' + name + '}') && line.includes(description)), name);
  }
  assert.ok(lines.some((line) => line.includes('{bot_name} · {git_repo|cwd_basename} · {hostname_short}')));
  assert.ok(lines.some((line) => line.includes('first available')));
  assert.ok(lines.some((line) => line.includes('Double braces')));
});

const validRecord = (): NamingRecord => ({
  v: 1,
  generation: 'gen-1',
  revision: 'rev-1',
  generatedName: 'Atlas',
  source: '{bot_name} · {cwd_basename}',
  targets: {
    default: {
      expected: 'Atlas · sub',
      previous: 'Old name',
      pending: { operationId: 'op-1', revision: 'rev-1', before: 'Old name', desired: 'Atlas · sub', assignmentId: 'asg-1' },
    },
  },
});

test('strict naming records validate target combinations without imposing a local length budget on observed text', () => {
  const telegramTarget = (id: string) => id === 'default';
  const longObserved = 'x'.repeat(200);
  assert.equal(isValidNamingRecord(validRecord(), telegramTarget), true);
  assert.equal(isValidNamingRecord({
    ...validRecord(), targets: { default: { expected: longObserved, previous: null } },
  }, telegramTarget), true);
  assert.equal(isValidObservedName(longObserved), true);
  assert.equal(isValidObservedName(''), true);
  assert.equal(isValidObservedName('\uD800'), false);
  assert.equal(isValidObservedName('a\tb'), false);
});

test('strict naming records reject unknown keys, invalid state combinations and provider-forbidden override', () => {
  const telegramTarget = (id: string) => id === 'default';
  const invalid = (mutate: (record: NamingRecord & Record<string, unknown>) => void, options?: { allowOverride?: boolean }) => {
    const record = validRecord() as NamingRecord & Record<string, unknown>;
    mutate(record);
    assert.equal(isValidNamingRecord(record, telegramTarget, options), false, JSON.stringify(record));
  };
  invalid((r) => { r.extra = true; });
  invalid((r) => { r.v = 2 as never; });
  invalid((r) => { r.source = 'plain literal'; });
  invalid((r) => { r.source = '{unknown}'; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.extra = 1; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).other = {}; });
  invalid((r) => { delete (r.targets as Record<string, Record<string, unknown>>).default.expected; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.previous = 'x'; delete (r.targets as Record<string, Record<string, unknown>>).default.expected; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.normalizedFrom = (r.targets as Record<string, Record<string, unknown>>).default.expected; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.cooldownUntil = -1; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.pending = { operationId: 'op' }; });
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.override = true; }, { allowOverride: false });
  const discordRecord = { ...validRecord(), targets: { 'guild-1': { expected: null, override: true } } };
  assert.equal(isValidNamingRecord(discordRecord, (id) => id === 'guild-1'), true);
  const rejectedRecord = { ...validRecord(), targets: { default: { expected: 'Before', rejected: 'Rejected Candidate' } } };
  assert.equal(isValidNamingRecord(rejectedRecord, telegramTarget), true);
  for (const rejected of ['', '   ', '\uD800', 'a\nb', 42]) {
    assert.equal(isValidNamingRecord({ ...rejectedRecord, targets: { default: { expected: 'Before', rejected } } }, telegramTarget), false, String(rejected));
  }
  invalid((r) => { (r.targets as Record<string, Record<string, unknown>>).default.rejected = 'Rejected Candidate'; });
  const rejectedOverride = { ...validRecord(), targets: { 'guild-1': { expected: null, rejected: 'Rejected Candidate', override: true } } };
  assert.equal(isValidNamingRecord(rejectedOverride, (id) => id === 'guild-1'), false);
});

test('pending decisions converge only on exact desired and always hold on before', () => {
  const pending = { operationId: 'op', revision: 'rev', before: 'Before', desired: 'After  Name', assignmentId: 'asg' };
  assert.deepEqual(classifyPendingName(pending, 'After  Name'), { kind: 'converged' });
  assert.deepEqual(classifyPendingName(pending, 'Before'), { kind: 'ambiguous_hold' });
  assert.deepEqual(classifyPendingName(pending, 'After Name'), { kind: 'external', observed: 'After Name' });
  assert.deepEqual(classifyPendingName(pending, 'Someone else'), { kind: 'external', observed: 'Someone else' });
  assert.deepEqual(classifyPendingName(pending, undefined), { kind: 'unreadable' });
  assert.deepEqual(classifyPendingName({ ...pending, before: null }, null), { kind: 'ambiguous_hold' });
});

test('observed decisions hold on previous, treat any other unexpected change as external even when it equals desired, and baseline only without expected', () => {
  const state = { expected: 'Confirmed', previous: 'Before', normalizedFrom: 'Desired  Name' };
  assert.deepEqual(classifyObservedName(state, 'Before', 'Desired  Name'), { kind: 'ambiguous_hold' });
  assert.deepEqual(classifyObservedName(state, 'Desired  Name', 'Desired  Name'), { kind: 'external', observed: 'Desired  Name' });
  assert.deepEqual(classifyObservedName(state, 'Someone else', 'Desired  Name'), { kind: 'external', observed: 'Someone else' });
  assert.deepEqual(classifyObservedName(state, 'Confirmed', 'Desired  Name'), { kind: 'already_desired' });
  assert.deepEqual(classifyObservedName({ expected: 'A' }, 'A', 'B'), { kind: 'write' });
  assert.deepEqual(classifyObservedName({ expected: 'B' }, 'B', 'B'), { kind: 'already_desired' });
  assert.deepEqual(classifyObservedName({}, 'B', 'B'), { kind: 'baseline', observed: 'B' });
  assert.deepEqual(classifyObservedName({ expected: null }, null, undefined), { kind: 'already_desired' });
  assert.deepEqual(classifyObservedName(state, undefined, 'Desired  Name'), { kind: 'unreadable' });
});

test('coalescer runs once per drain, replays dirty latest work, exposes dirty and resolves after drain', async () => {
  let runs = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const coalescer = new DisplayNameCoalescer(async () => {
    runs++;
    if (runs === 1) await gate;
    return undefined;
  }, () => true);
  const first = coalescer.request();
  const second = coalescer.request();
  assert.equal(coalescer.draining, true);
  assert.equal(coalescer.dirty, true);
  release!();
  await Promise.all([first, second]);
  assert.equal(runs, 2);
  assert.equal(coalescer.dirty, false);
  assert.equal(coalescer.draining, false);
});

test('coalescer wakes unaided after a returned delay and stop cancels the wake', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let runs = 0;
    let secondRun: (() => void) | undefined;
    const secondRunSeen = new Promise<void>((resolve) => { secondRun = resolve; });
    const coalescer = new DisplayNameCoalescer(async () => {
      runs++;
      if (runs === 1) return 5;
      secondRun!();
      return undefined;
    }, () => true);
    await coalescer.request();
    assert.equal(runs, 1);
    mock.timers.tick(5);
    await secondRunSeen;
    assert.equal(runs, 2);
    let stoppedRuns = 0;
    const stopped = new DisplayNameCoalescer(async () => { stoppedRuns++; return 5; }, () => true);
    await stopped.request();
    stopped.stop();
    assert.equal(stopped.dirty, false);
    mock.timers.tick(60_000);
    assert.equal(stoppedRuns, 1);
  } finally {
    mock.timers.reset();
  }
});

test('coalescer stop during an in-flight run prevents further work and wake', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let runs = 0;
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runStarted = new Promise<void>((resolve) => { started = resolve; });
    const coalescer = new DisplayNameCoalescer(async () => {
      runs++;
      started!();
      await gate;
      return 5;
    }, () => true);
    const pending = coalescer.request();
    await runStarted;
    coalescer.stop();
    release!();
    await pending;
    mock.timers.tick(60_000);
    assert.equal(runs, 1);
    assert.equal(coalescer.dirty, false);
    assert.equal(coalescer.draining, false);
  } finally {
    mock.timers.reset();
  }
});

test('coalescer does nothing while not live and propagates run failures after resetting state', async () => {
  let runs = 0;
  const offline = new DisplayNameCoalescer(async () => { runs++; return undefined; }, () => false);
  await offline.request();
  assert.equal(runs, 0);
  const failing = new DisplayNameCoalescer(async () => { throw new Error('nope'); }, () => true);
  await assert.rejects(failing.request(), /nope/);
  assert.equal(failing.draining, false);
  assert.equal(failing.dirty, false);
});
