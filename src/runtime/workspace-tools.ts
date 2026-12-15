/**
 * Workspace tools for patterns that change code: the engine runs the tests
 * and reads the diff itself, so "tests passed" and "nothing changed" are
 * facts, not an AI's report. Commands come from the run inputs or the
 * project's own test script, never from the AI, except the profilers' commands:
 * an AI plans those, so they run without credentials and are refused when they
 * would escalate or reach another machine. Without setpriv (macOS), the refusal and the scrubbed
 * environment are the only controls: files on disk (ssh keys, stored logins) are not hidden.
 */
import {
  metricFrom,
  readingFrom,
  summarize,
  peakMemoryFrom,
  PRIVILEGED_COMMAND,
  storageFrom,
  WALL_CLOCK_RESOLUTION,
  type Reading,
} from '../core/bench.js';
import { filesOf, scanDiff, TEST_FILE } from '../core/diffscan.js';
import { addedTestBreaks, lensLeads } from '../core/lensscan.js';
import { CODE_PILLARS, lensBrief } from '../core/pillars.js';
import { keepFiles, restoreFiles } from './bench-lock.js';
import { checkCitations } from './evidence.js';
import {
  describeHost,
  noPushEnvironment,
  parseHost,
  remoteDir,
  remoteElapsed,
  runCommandOn,
  measuredCommand,
  profilerProbe,
  remoteBenchRefusal,
  storageProbe,
  syncCommand,
  withoutPrivilegeGain,
  buildCommandOn,
  type Isolation,
  type RemoteHost,
  type RemoteRun,
} from './bench-host.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ToolContext, ToolSpec } from './tools.js';
import { preloadFiles } from './preload.js';

const git = promisify(execFile);

/** Default time a test or lint command may run. */
export const TEST_TIMEOUT_MS = 10 * 60_000;
const MAX_LINES = 120;
const NPM_NO_TEST = /no test specified/;

/**
 * Make command output stable across runs and machines, so identical results
 * hash identically: no colours, durations, timestamps, temp or workspace paths.
 * Long output keeps its head and tail, where failures and summaries are.
 */
export function normalizeOutput(text: string, workspace = ''): string {
  const s = plainText(text, workspace)
    .replace(
      /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g,
      '<timestamp>',
    )
    .replace(/\b\d{1,2}:\d{2}:\d{2}(\.\d+)?\b/g, '<time>')
    .replace(/(\/private)?\/var\/folders\/[^\s:'")]+|\/tmp\/[^\s:'")]+/g, '<tmp>')
    .replace(/\b\d+(\.\d+)?\s?(ms|s|sec|secs|seconds|m|min)\b/g, '<duration>')
    // The unit in the label instead: node --test's "duration_ms 90.7", "elapsed: 1.2".
    .replace(/\b(duration|elapsed|took|time)(_\w+)?([:=]?\s+)\d+(\.\d+)?\b/gi, '$1$2$3<duration>')
    .replace(/[ \t]+$/gm, '');
  return headAndTail(s.trim(), MAX_LINES);
}

/** Output as text: no colour codes or carriage returns, the workspace path as ".". */
function plainText(text: string, workspace: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI colour codes are what is being removed
  const s = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n');
  return workspace ? s.split(workspace).join('.') : s;
}

/** Long text keeps its head and tail, where failures and summaries are. */
function headAndTail(text: string, max: number): string {
  const lines = text.split('\n');
  if (lines.length <= max) return text;
  const half = max / 2;
  return [
    ...lines.slice(0, half),
    `… ${lines.length - max} lines omitted …`,
    ...lines.slice(-half),
  ].join('\n');
}

/** The project's own test command: its package.json test script, or a language default. */
export async function detectTestCommand(workspace: string): Promise<string | undefined> {
  const has = (f: string) => existsSync(join(workspace, f));
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(join(workspace, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const test = pkg.scripts?.test;
      if (test && !NPM_NO_TEST.test(test)) {
        if (has('pnpm-lock.yaml')) return 'pnpm test';
        if (has('yarn.lock')) return 'yarn test';
        if (has('bun.lockb') || has('bun.lock')) return 'bun run test';
        return 'npm test';
      }
    } catch {
      // unreadable package.json: try the other defaults
    }
  }
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.py')) return 'python -m pytest';
  return undefined;
}

export type CommandResult = {
  readonly passed: boolean;
  readonly output: string;
  readonly command: string;
};

const MAX_OUTPUT = 32 * 1024 * 1024;

/** Stop a command and everything it started (a test runner's workers too). */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * Run a command in the workspace. A non-zero exit or a timeout is a result, not an
 * error. On timeout or stop the whole process tree is killed: killing only the
 * shell would leave the test processes running (and holding the workspace).
 */
export async function runCommand(
  command: string,
  ctx: ToolContext,
  timeoutMs = TEST_TIMEOUT_MS,
): Promise<CommandResult> {
  const run = await execute(command, ctx, timeoutMs);
  const output = normalizeOutput(run.raw, ctx.workspace);
  if (!run.failure) return { passed: true, output, command };
  return { passed: false, output: `${run.failure}\n${output}`.trim(), command };
}

type Execution = {
  /** Why it failed (exit code, timeout, could not start); empty when it succeeded. */
  readonly failure: string;
  /** Its output as printed: durations and all, which a benchmark may be measuring. */
  readonly raw: string;
  readonly elapsedMs: number;
};

function execute(
  command: string,
  ctx: ToolContext,
  timeoutMs: number,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<Execution> {
  return new Promise((resolve, reject) => {
    if (ctx.signal.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const started = performance.now();
    const child = spawn(command, {
      cwd: ctx.workspace,
      shell: true,
      // Its own process group, so a timeout can kill the group (POSIX).
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...baseEnv, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    let out = '';
    const take = (b: Buffer) => {
      if (out.length < MAX_OUTPUT) out += b.toString('utf8');
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const onAbort = () => killTree(child.pid);
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    const done = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      if (ctx.signal.aborted) {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        return;
      }
      const elapsedMs = performance.now() - started;
      const failure = timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s`
        : error
          ? `could not run: ${error.message}`
          : code === 0
            ? ''
            : `exit code ${String(code ?? '?')}`;
      resolve({ failure, raw: out, elapsedMs });
    };
    child.on('error', (e) => done(null, e));
    child.on('close', (code) => done(code));
  });
}

/** Measured runs a benchmark plays by default: enough for a median, quick enough for a loop. */
const BENCH_RUNS = 5;
/** Unmeasured runs first: caches, JIT and disk warm up before anything counts. */
const BENCH_WARMUP = 1;
const MAX_BENCH_RUNS = 20;
/** Default time one benchmark run may take: a good benchmark takes about a minute at most. */
export const BENCH_TIMEOUT_MS = 2 * 60_000;

export type BenchResult = {
  readonly passed: boolean;
  readonly value: number;
  readonly values: readonly number[];
  readonly spread: number;
  /** The last digit the metric was printed to: a smaller change cannot show. */
  readonly resolution: number;
  /** The median peak memory of the runs, in KB (0: the machine could not say). */
  readonly peakMemoryKb: number;
  /** The size of the build's and the program's files on disk after the runs, in KB (0: none named, or not measured: the output says which). */
  readonly storageKb: number;
  readonly output: string;
  readonly command: string;
};

type BenchPlan = {
  readonly command: string;
  /** Regular expression for the measured number; empty measures wall-clock milliseconds. */
  readonly metric: string;
  readonly runs: number;
  readonly warmup: number;
  readonly timeoutMs: number;
  /** Another machine to play it on (`ssh:<host>`, `codespace:<name>`); empty plays it here. */
  readonly host: string;
  /** How a run on another machine is kept apart from that machine's other work. */
  readonly isolation: Isolation;
  /** Builds the code under test where it is measured, before every measurement; empty: none. */
  readonly build: string;
  /** What the build and the program leave on disk: their size is measured after the runs. */
  readonly artifacts: readonly string[];
};

const runCount = (value: unknown, fallback: number, min: number): number =>
  typeof value === 'number' && Number.isInteger(value)
    ? Math.min(Math.max(value, min), MAX_BENCH_RUNS)
    : fallback;

function benchPlan(args: Readonly<Record<string, unknown>>): BenchPlan {
  return {
    command: typeof args.command === 'string' ? args.command.trim() : '',
    metric: typeof args.metric === 'string' ? args.metric.trim() : '',
    runs: runCount(args.runs, BENCH_RUNS, 1),
    warmup: runCount(args.warmup, BENCH_WARMUP, 0),
    timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : BENCH_TIMEOUT_MS,
    host: typeof args.host === 'string' ? args.host.trim() : '',
    isolation: args.reserveCore === true ? 'reserved' : 'pinned',
    build: typeof args.build === 'string' ? args.build.trim() : '',
    artifacts: stringList(args.artifacts),
  };
}

const benchFailed = (command: string, output: string): BenchResult => ({
  passed: false,
  value: 0,
  values: [],
  spread: 0,
  resolution: 0,
  peakMemoryKb: 0,
  storageKb: 0,
  output,
  command,
});

/** Why the metric cannot be measured at all (a broken pattern), or empty. */
function metricProblem(metric: string): string {
  try {
    metricFrom('', metric);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;

const sampleOf = (run: Execution, metric: string): Reading | undefined =>
  metric
    ? readingFrom(run.raw, metric)
    : {
        value: Number(run.elapsedMs.toFixed(1)),
        resolution: WALL_CLOCK_RESOLUTION,
      };

/** On Windows, commands run through cmd.exe; read when used, so a test can stand in for it. */
const localShellIsPosix = (): boolean => process.platform !== 'win32';

/** Where a benchmark plays: this machine, or another a person named. */
type BenchHost = {
  /** Whether the shell the commands run in is POSIX: the measuring tools are, or are absent. */
  readonly posix: boolean;
  /** Said with the result, so the record shows where it was measured. */
  readonly label: string;
  /** Builds the code under test there, untimed, before the runs. */
  readonly build: () => Promise<Execution>;
  /** Runs a command there, kept apart from the host's other work as the plan says. */
  readonly play: (command: string) => Promise<Execution>;
  /** Runs a command an AI planned: with no credential to act as the person (noPushEnv). */
  readonly playProfiler: (command: string) => Promise<Execution>;
};

const localHost = (plan: BenchPlan, ctx: ToolContext): BenchHost => ({
  posix: localShellIsPosix(),
  label: `this machine: ${cpus().length} cores, load ${loadavg()[0]!.toFixed(1)}`,
  build: () => execute(plan.build, ctx, plan.timeoutMs),
  play: (command) => execute(command, ctx, plan.timeoutMs),
  playProfiler: (command) =>
    execute(
      withoutPrivilegeGain(command, localShellIsPosix()),
      ctx,
      plan.timeoutMs,
      noPushEnvironment(process.env),
    ),
});

const ISOLATION_LABEL: Readonly<Record<Isolation, string>> = {
  pinned: 'pinned to that core alone',
  reserved: 'that core reserved and boost off while measuring',
};

/** The host with the workspace copied in as it is now, or why it could not be. */
async function remoteHost(
  host: RemoteHost,
  plan: BenchPlan,
  ctx: ToolContext,
): Promise<BenchHost | string> {
  const dir = remoteDir(ctx.workspace);
  const sync = await execute(syncCommand(host, dir), ctx, plan.timeoutMs);
  if (sync.failure)
    return `copying the workspace to ${describeHost(host)}: ${sync.failure}\n${normalizeOutput(sync.raw)}`.trim();
  const playOn = async (
    command: string,
    limits: Pick<RemoteRun, 'withoutPrivilegeGain'>,
  ): Promise<Execution> => {
    const run = await execute(
      runCommandOn(host, dir, { ...plan, command, ...limits }),
      ctx,
      plan.timeoutMs,
    );
    const timed = remoteElapsed(run.raw);
    if (timed.elapsedMs === undefined)
      return {
        ...run,
        failure: run.failure || `${describeHost(host)} did not report how long it took`,
      };
    return {
      failure: run.failure,
      raw: timed.raw,
      elapsedMs: timed.elapsedMs,
    };
  };
  return {
    posix: true,
    label: `${describeHost(host)}: ${sync.raw.trim().split('\n').at(-1)!.trim()}, ${ISOLATION_LABEL[plan.isolation]}`,
    build: () => execute(buildCommandOn(host, dir, plan), ctx, plan.timeoutMs),
    play: (command) => playOn(command, {}),
    // Every command on a host already runs under noPushEnv.
    playProfiler: (command) => playOn(command, { withoutPrivilegeGain: true }),
  };
}

/** This machine, unless a person named another: then that one, or why it cannot be used. */
async function hostFor(plan: BenchPlan, ctx: ToolContext): Promise<BenchHost | string> {
  if (!plan.host) return localHost(plan, ctx);
  const host = parseHost(plan.host);
  if (typeof host === 'string') return host;
  return remoteBenchRefusal(localShellIsPosix(), host) ?? remoteHost(host, plan, ctx);
}

/** Why building the code where it is measured failed, or empty (also when nothing is built). */
async function buildOn(host: BenchHost, plan: BenchPlan, ctx: ToolContext): Promise<string> {
  if (!plan.build) return '';
  const run = await host.build();
  return run.failure
    ? `build (${plan.build}): ${run.failure}\n${normalizeOutput(run.raw, ctx.workspace)}`.trim()
    : '';
}

/** The on-disk size of what the build and the program left, after the runs; undefined: not measured. */
async function storageOn(host: BenchHost, plan: BenchPlan): Promise<number | undefined> {
  if (plan.artifacts.length === 0) return undefined;
  const probe = storageProbe(plan.artifacts, host.posix);
  if (probe === undefined) return undefined;
  return storageFrom((await host.play(probe)).raw);
}

type Played = {
  readonly samples: readonly number[];
  /** The coarsest resolution any run printed. */
  readonly resolution: number;
  /** Each measured run's peak memory in KB, where the machine could say. */
  readonly peaks: readonly number[];
  readonly output: string;
};

/** The warm-up runs, then the measured ones: their samples, or why one of them failed. */
async function playRuns(
  host: BenchHost,
  plan: BenchPlan,
  ctx: ToolContext,
): Promise<Played | string> {
  const samples: number[] = [];
  const peaks: number[] = [];
  let resolution = 0;
  let output = '';
  for (let i = 0; i < plan.warmup + plan.runs; i++) {
    const played = await host.play(measuredCommand(plan.command, host.posix));
    const { raw, peakKb } = peakMemoryFrom(played.raw);
    const run = { ...played, raw };
    output = normalizeOutput(run.raw, ctx.workspace);
    const label = i < plan.warmup ? `warm-up ${i + 1}` : `run ${i - plan.warmup + 1}`;
    if (run.failure) return `${label}: ${run.failure}\n${output}`.trim();
    const sample = sampleOf(run, plan.metric);
    if (sample === undefined)
      return `${label}: the output has no match for the metric /${plan.metric}/\n${output}`.trim();
    if (i < plan.warmup) continue;
    samples.push(sample.value);
    resolution = Math.max(resolution, sample.resolution);
    if (peakKb !== undefined) peaks.push(peakKb);
  }
  return { samples, resolution, peaks, output };
}

/**
 * Play a benchmark: the warm-up runs, then the measured runs, one after the other, here or
 * on another machine. Each measures the number `metric` finds in its output, or its wall-clock
 * milliseconds. A failed run, or one that does not print the metric, fails the benchmark:
 * a median of the runs that happened to work would mislead.
 */
export async function runBenchmark(
  args: Readonly<Record<string, unknown>>,
  ctx: ToolContext,
): Promise<BenchResult> {
  const plan = benchPlan(args);
  if (ctx.runsCode === false)
    return benchFailed(plan.command, 'not run: remote callers do not run commands here');
  if (!plan.command) return benchFailed('', 'no benchmark command: set benchCommand');
  const problem = metricProblem(plan.metric);
  if (problem) return benchFailed(plan.command, problem);
  const host = await hostFor(plan, ctx);
  if (typeof host === 'string') return benchFailed(plan.command, host);
  const built = await buildOn(host, plan, ctx);
  if (built) return benchFailed(plan.command, built);
  const played = await playRuns(host, plan, ctx);
  if (typeof played === 'string') return benchFailed(plan.command, played);
  const { value, values, spread, range } = summarize(played.samples);
  const peakMemoryKb = played.peaks.length > 0 ? summarize(played.peaks).value : 0;
  const storageKb = await storageOn(host, plan);
  const footprint = [
    ...(peakMemoryKb > 0 ? [`peak memory ${peakMemoryKb} KB`] : []),
    ...(plan.artifacts.length > 0
      ? [storageKb === undefined ? 'on disk not measured' : `on disk ${storageKb} KB`]
      : []),
  ];
  const summary = [
    `${plan.runs} runs on ${host.label}: median ${value} (printed to ${played.resolution}), spread ${percent(spread)} (middle half), range ${percent(range)}`,
    ...footprint,
  ].join(', ');
  return {
    passed: true,
    value,
    values,
    spread,
    resolution: played.resolution,
    peakMemoryKb,
    storageKb: storageKb ?? 0,
    output: `${summary}\n${played.output}`.trim(),
    command: plan.command,
  };
}

/** Lines kept of each profiler's output: a report's head and its tail. */
const PROFILE_LINES = 200;

export type ProfileResult = {
  readonly passed: boolean;
  readonly tools: string;
  readonly output: string;
};

const profileRefused = (output: string): ProfileResult => ({
  passed: false,
  tools: '',
  output,
});

const stringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];

/** One profiler's output, numbers kept (unlike test output, durations are the data). */
function profileSection(command: string, run: Execution, workspace: string): string {
  const text = headAndTail(plainText(run.raw, workspace).trim(), PROFILE_LINES);
  return [`$ ${command}`, ...(run.failure ? [run.failure] : []), text].join('\n');
}

/**
 * Profile where the benchmark is measured, the way it is measured: on the same machine, the
 * same build, kept apart the same way (lock, core, no push, time limit). The commands run with
 * the run's own rights, minus its credentials and, where the kernel allows, the means to gain
 * privileges: one that would use sudo or reach another machine is refused, since only the
 * engine reaches the host and nothing changes the machine's settings. With no commands it
 * only says which profilers the machine has.
 */
export async function runProfile(
  args: Readonly<Record<string, unknown>>,
  ctx: ToolContext,
): Promise<ProfileResult> {
  if (ctx.runsCode === false)
    return profileRefused('not run: remote callers do not run commands here');
  const commands = stringList(args.commands);
  const privileged = commands.filter((c) => new RegExp(PRIVILEGED_COMMAND).test(c));
  if (privileged.length > 0)
    return profileRefused(
      `refused: profilers run with the run's own rights, and only the engine reaches the benchmark machine: ${privileged.join('; ')}`,
    );
  const plan = benchPlan(args);
  const host = await hostFor(plan, ctx);
  if (typeof host === 'string') return profileRefused(host);
  const probe = await host.play(profilerProbe(host.posix));
  const tools = plainText(probe.raw, ctx.workspace).trim();
  if (commands.length === 0) return { passed: !probe.failure, tools, output: '' };
  const built = await buildOn(host, plan, ctx);
  if (built) return { passed: false, tools, output: built };
  const sections: string[] = [];
  let passed = true;
  for (const command of commands) {
    const run = await host.playProfiler(command);
    passed &&= !run.failure;
    sections.push(profileSection(command, run, ctx.workspace));
  }
  return { passed, tools, output: sections.join('\n\n') };
}

export type WorkspaceDiff = {
  readonly diff: string;
  /** Hash of every change against HEAD, including untracked files. Equal hash, equal workspace. */
  readonly hash: string;
  readonly files: readonly string[];
};

/** Baseline test results by workspace state; a few dozen at most. */
const REUSED = new Map<string, Readonly<Record<string, unknown>>>();
function remember(key: string, result: Readonly<Record<string, unknown>>): void {
  REUSED.set(key, result);
  if (REUSED.size > 50) REUSED.delete(REUSED.keys().next().value!);
}

/** The command plus everything that could change its result: HEAD and the working changes. */
async function workspaceKey(ctx: ToolContext, command: string): Promise<string | undefined> {
  try {
    // No commits yet: no HEAD, and the working changes are everything.
    const [head, { hash }] = await Promise.all([
      git('git', ['rev-parse', '--verify', '-q', 'HEAD'], {
        cwd: ctx.workspace,
      }).then(
        (r) => r.stdout.trim(),
        () => '',
      ),
      workspaceDiff(ctx),
    ]);
    return `${ctx.workspace}\0${command}\0${head}\0${hash}`;
  } catch {
    return undefined;
  }
}

/** Untracked files read at once while hashing the workspace. */
const READ_AT_ONCE = 16;

/** git's id for the empty tree. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_DIFF = 30_000;

/** Cut a long diff, naming every file whose changes were cut off (nothing dropped silently). */
export function truncateDiff(diff: string, max: number): string {
  const headers = [...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => ({
    file: m[1]!,
    at: m.index,
  }));
  const partly = headers.filter((h, i) => h.at < max && (headers[i + 1]?.at ?? diff.length) > max);
  const omitted = headers.filter((h) => h.at >= max);
  const said = [
    ...(partly.length ? [`partly shown: ${partly.map((h) => h.file).join(', ')}`] : []),
    ...(omitted.length ? [`not shown: ${omitted.map((h) => h.file).join(', ')}`] : []),
  ];
  return `${diff.slice(0, max)}\n… diff truncated at ${max} characters${said.length ? `; ${said.join('; ')}` : ''} …`;
}
/** An untracked text file as a new-file diff; undefined for binary or very large files. */
function newFileDiff(file: string, bytes: Buffer): string | undefined {
  if (bytes.length > MAX_DIFF || bytes.includes(0)) return undefined;
  const lines = bytes.toString('utf8').replace(/\n$/, '').split('\n');
  return [
    `diff --git a/${file} b/${file}`,
    'new file (untracked)',
    '--- /dev/null',
    `+++ b/${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join('\n');
}

/** Symphony's own files (saved runs, checkpoints) are never the edit. */
const NOT_THE_EDIT = ':(exclude).symphony';

/**
 * Changes in the workspace against HEAD, or only in `paths` when given (e.g. to
 * check that tests written first were left alone). Read-only: never touches the index.
 */
export async function workspaceDiff(
  ctx: ToolContext,
  paths: readonly string[] = [],
): Promise<WorkspaceDiff> {
  const where = paths.length > 0 ? paths : ['.'];
  const run = async (args: string[]) =>
    (
      await git('git', args, {
        cwd: ctx.workspace,
        maxBuffer: 64 * 1024 * 1024,
        signal: ctx.signal,
      })
    ).stdout;
  // A repository without commits yet has no HEAD: compare with the empty tree.
  const base = await run(['rev-parse', '--verify', '-q', 'HEAD']).then(
    () => 'HEAD',
    () => EMPTY_TREE,
  );
  // Independent of each other: run together (this runs after every edit and for every reuse key).
  const [diff, names, others] = await Promise.all([
    run(['--no-pager', 'diff', base, '--no-color', '--no-ext-diff', '--', ...where, NOT_THE_EDIT]),
    run(['diff', base, '--name-only', '--', ...where, NOT_THE_EDIT]),
    run(['ls-files', '--others', '--exclude-standard', '--', ...where, NOT_THE_EDIT]),
  ]);
  const changed = names.split('\n').filter(Boolean);
  const untracked = others.split('\n').filter(Boolean);
  const h = createHash('sha256').update(diff);
  const sorted = untracked.toSorted();
  const shownNew: string[] = [];
  const unshown: string[] = [];
  // Read a few at a time, hash in order: the same hash as reading them one by one.
  for (let i = 0; i < sorted.length; i += READ_AT_ONCE) {
    const batch = sorted.slice(i, i + READ_AT_ONCE);
    const texts = await Promise.all(
      batch.map((f) => readFile(join(ctx.workspace, f)).catch(() => undefined)),
    );
    batch.forEach((f, j) => {
      h.update(`\0${f}\0`);
      // Vanished or unreadable: its name still counts.
      if (texts[j]) h.update(texts[j]);
      const added = texts[j] && newFileDiff(f, texts[j]);
      if (added) shownNew.push(added);
      else unshown.push(f);
    });
  }
  const files = [...new Set([...changed, ...untracked])].toSorted();
  // New files are shown as additions, so the reviewer (and a check) reads them like any edit.
  const whole = [diff.trimEnd(), ...shownNew].filter(Boolean).join('\n');
  const shown = whole.length > MAX_DIFF ? truncateDiff(whole, MAX_DIFF) : whole;
  const extra = unshown.length
    ? `\nuntracked files:\n${unshown.map((f) => `  ${f}`).join('\n')}`
    : '';
  return {
    diff: `${shown}${extra}`.trim(),
    hash: h.digest('hex').slice(0, 16),
    files,
  };
}

/** A git revision or range ("main...HEAD", "abc123..HEAD", "HEAD~1"): never an option. */
const GIT_RANGE = /^[\w./~^@{}-]+(\.{2,3}[\w./~^@{}-]+)?$/;

/**
 * The diff a review reads (`git diff <range>`, or the uncommitted changes when the range is
 * empty), cut to MAX_DIFF with what was cut named, and scanned whole for smells and changes that
 * may hide a failing test (core/diffscan).
 */
/** The whole diff of a git revision or range, or of the uncommitted changes when it is empty. */
async function rangeDiff(
  ctx: ToolContext,
  range: string,
): Promise<{ diff: string; error: string }> {
  try {
    if (!range.trim()) return { diff: (await workspaceDiff(ctx)).diff, error: '' };
    if (!GIT_RANGE.test(range) || range.startsWith('-'))
      return { diff: '', error: `not a git revision or range: ${range}` };
    const { stdout } = await git(
      'git',
      ['--no-pager', 'diff', '--no-color', '--no-ext-diff', range, '--', '.', NOT_THE_EDIT],
      { cwd: ctx.workspace, maxBuffer: 64 * 1024 * 1024, signal: ctx.signal },
    );
    return { diff: stdout.trimEnd(), error: '' };
  } catch (e) {
    return {
      diff: '',
      error: (e as Error).message.split('\n')[0] ?? 'git diff failed',
    };
  }
}

export async function scanRange(ctx: ToolContext, range: string): Promise<Record<string, unknown>> {
  const { diff, error } = await rangeDiff(ctx, range);
  if (error) return { diff: '', smells: [], masking: [], error };
  const { smells, masking } = scanDiff(diff);
  return {
    // The Correctness reviewers read these smells; robustness (a pillar of theirs) joins them.
    smells: [...smells, ...lensLeads(diff).CORRECTNESS],
    masking,
    diff: diff.length > MAX_DIFF ? truncateDiff(diff, MAX_DIFF) : diff,
    error: '',
  };
}

/** What the change's test files hold inside their test bodies that a test must not. */
async function changedTestBreaks(ctx: ToolContext, diff: string): Promise<string[]> {
  const files = filesOf(diff).filter((f) => !f.deleted && TEST_FILE.test(f.path));
  const texts = await Promise.all(
    files.map((f) => readFile(join(ctx.workspace, f.path), 'utf8').catch(() => '')),
  );
  return files.flatMap((f, i) => addedTestBreaks(f, texts[i]!));
}

/**
 * The lenses' briefs for a change: per pillar asked for, its rulebook and the scan's leads,
 * with the test-body breaks on the lines the change adds to its test files (each read whole).
 */
export async function lensScan(
  ctx: ToolContext,
  range: string,
  pillars: readonly string[],
): Promise<Record<string, unknown>> {
  const { diff, error } = await rangeDiff(ctx, range);
  if (error) return { lenses: [], testBreaks: [], error };
  const testBreaks = await changedTestBreaks(ctx, diff);
  const leads = lensLeads(diff);
  leads.TESTS.push(...testBreaks);
  const lenses = CODE_PILLARS.filter((p) => pillars.includes(p.id)).map((p) =>
    lensBrief(p, leads[p.id]),
  );
  return { lenses, testBreaks, error: '' };
}

export function workspaceTools(): ToolSpec[] {
  return [
    {
      name: 'tests.run',
      description:
        "Run a test, lint or typecheck command in the workspace (the given `command`, or the project's test script). Failure is a result: { passed, output, command }.",
      outputs: ['passed', 'output', 'command'],
      run: async (args, ctx) => {
        // A remote caller never runs code on this machine (review's tests, for one).
        if (ctx.runsCode === false)
          return {
            passed: true,
            output: 'not run: remote callers do not run commands here',
            command: '',
          };
        const given = typeof args.command === 'string' ? args.command.trim() : '';
        const command = given || (await detectTestCommand(ctx.workspace));
        if (!command) {
          const why =
            'no test command: set the testCommand input (e.g. "npm test"), or add a test script to package.json';
          // A step that runs the tests only if there are any (review): not run is not a failure.
          if (args.optional === true)
            return { passed: true, output: `not run: ${why}`, command: '' };
          throw new Error(why);
        }
        const timeout = typeof args.timeoutMs === 'number' ? args.timeoutMs : TEST_TIMEOUT_MS;
        if (args.reuse !== true) return runCommand(command, ctx, timeout);
        // A baseline: the same command on the very same workspace gives the same answer.
        const key = await workspaceKey(ctx, command);
        const known = key ? REUSED.get(key) : undefined;
        if (known)
          return {
            ...known,
            output: `${String(known.output)}\n(reused: the workspace is unchanged since this command last ran)`,
          };
        const result = await runCommand(command, ctx, timeout);
        if (key) remember(key, result);
        return result;
      },
    },
    {
      name: 'bench.run',
      description:
        'Play a benchmark command in the workspace, or on the `host` named (ssh:<host> or codespace:<name>: the workspace is copied in, each run is pinned to a core of its own and timed there; `build` runs first, untimed, on the same machine; `reserveCore` also moves the other work of the host off that core and turns boost off while measuring, with sudo, restored after): warm-up runs, then `runs` measured runs, each measuring the number the `metric` regex finds in its output (or its wall-clock ms). { passed, value (the median), values, spread ((q3 - q1) / median: the middle half of the runs), resolution (the last digit the metric was printed to), peakMemoryKb (median peak memory of the runs), storageKb (on-disk size of `artifacts` after the runs), output, command }.',
      outputs: [
        'passed',
        'value',
        'values',
        'spread',
        'resolution',
        'peakMemoryKb',
        'storageKb',
        'output',
        'command',
      ],
      run: runBenchmark,
    },
    {
      name: 'bench.lock',
      description:
        'Lock the benchmark files in `paths`: { hash (as git.diff of those paths), kept (each file as "<blob> <path>", its content stored in the repository objects; nothing committed) }.',
      outputs: ['hash', 'kept'],
      run: async (args, ctx) => {
        const paths = stringList(args.paths);
        const [{ hash }, kept] = await Promise.all([
          workspaceDiff(ctx, paths),
          keepFiles(ctx, paths),
        ]);
        return { hash, kept };
      },
    },
    {
      name: 'bench.restore',
      description:
        'Put the files bench.lock `kept` back as they were locked (paths inside the workspace only): { restored }.',
      outputs: ['restored'],
      run: async (args, ctx) => ({
        restored: await restoreFiles(ctx, stringList(args.kept)),
      }),
    },
    {
      name: 'bench.profile',
      description:
        "Run profiler `commands` where the benchmark is measured (this machine, or the `host` named), after `build`, kept apart like a measurement; never with sudo or on another machine by themselves. { passed, tools (the profilers there, and perf's access), output (each command's output, numbers kept) }.",
      outputs: ['passed', 'tools', 'output'],
      run: runProfile,
    },
    {
      name: 'files.read',
      description:
        'Read workspace files whole, with line numbers, for a prompt (a step that preloads its files): { files: [{ path, text, lines, omitted? }] }.',
      outputs: ['files'],
      run: async (args, ctx) => ({
        files: await preloadFiles(ctx.workspace, Array.isArray(args.paths) ? args.paths : []),
      }),
    },
    {
      name: 'git.pr',
      description:
        "The pull request this run plays on, checked out at its merge commit: { number, base, files, paths, error }. files are `git diff --name-status <base> HEAD` lines, paths the same files' paths; error says why the PR could not be fetched. All empty when the target names no PR.",
      outputs: ['number', 'base', 'files', 'paths', 'error'],
      run: async (_args, ctx) => {
        const pr = ctx.pr;
        if (!pr) return { number: 0, base: '', files: [], paths: [], error: '' };
        return 'error' in pr
          ? {
              number: pr.number,
              base: '',
              files: [],
              paths: [],
              error: pr.error,
            }
          : {
              number: pr.number,
              base: pr.base,
              files: [...pr.files],
              paths: pr.files.map((f) => f.split('\t').at(-1)!),
              error: '',
            };
      },
    },
    {
      name: 'git.diff',
      description:
        'The workspace changes against HEAD (untracked files included), or only in `paths`: { diff, hash, files }. Equal hash means nothing changed.',
      outputs: ['diff', 'hash', 'files'],
      run: (args, ctx) =>
        workspaceDiff(
          ctx,
          Array.isArray(args.paths)
            ? args.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
            : [],
        ),
    },
    {
      name: 'diff.scan',
      description:
        'The diff of a git revision or range (empty: the uncommitted changes), cut at 30,000 characters with what was cut named, and scanned for smells in added lines and for test changes that may hide a failure: { diff, smells, masking, error }.',
      outputs: ['diff', 'smells', 'masking', 'error'],
      run: (args, ctx) => scanRange(ctx, typeof args.range === 'string' ? args.range : ''),
    },
    {
      name: 'pillars.scan',
      description:
        "One brief per pillar lens for a git range (empty: the uncommitted changes): its rulebook and the leads a deterministic scan found, with the branches, loops, sleeps and clocks inside the changed test files' test bodies: { lenses, testBreaks, error }.",
      outputs: ['lenses', 'testBreaks', 'error'],
      run: (args, ctx) =>
        lensScan(
          ctx,
          typeof args.range === 'string' ? args.range : '',
          Array.isArray(args.pillars) ? args.pillars.map(String) : [],
        ),
    },
    {
      name: 'evidence.check',
      description:
        'Check cited findings against the workspace: a "path:line — fact `quote`" must name a real file and line, and the quote must be there. { valid, invalid } (invalid entries end with why).',
      outputs: ['valid', 'invalid', 'checked'],
      run: async (args, ctx) => {
        const findings = Array.isArray(args.findings)
          ? args.findings.filter((f): f is string => typeof f === 'string')
          : [];
        const r = await checkCitations(ctx.workspace, findings);
        return {
          valid: r.valid,
          invalid: r.invalid.map((i) => `${i.finding} ✗ ${i.reason}`),
          // How many cited a workspace file and were checked: 0 is not "all valid".
          checked: r.checked,
        };
      },
    },
  ];
}
