/**
 * `symphony eval`: run tasks with known answers and record what matters for every
 * change to Symphony: solved or not, citations valid or not, tokens, time, models.
 * A change ships only if it keeps the solved count and the citation validity.
 */
import { scrubbingOn, scrubValue } from '../core/scrub.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compileScore } from '../core/compile.js';
import { RUN_SCHEMA_VERSION } from '../core/migrate.js';
import type { Complexity, Improvisation, Pattern, SavedRun, TokenUsage } from '../core/types.js';
import {
  addCacheSplit,
  addUsage,
  cacheSplitByNode,
  type CacheSplit,
  costliest,
  growth,
  firstCallCache,
  type FirstCalls,
  growthRatios,
  formatUsage,
  performanceUsage,
  rateLimits,
  recordSize,
  rejectionReasons,
  rejectionUsage,
  wallTimeByNode,
} from '../core/usage.js';
import { Run } from '../runtime/driver.js';
import { checkCitations } from '../runtime/evidence.js';
import { runtimeExtras } from '../runtime/factory.js';
import type { Provider } from '../runtime/provider.js';
import { sandboxFor } from '../runtime/worktree.js';
import { buildFixture, finalFiles, writeFiles, type EvalTask, type ReviewScore } from './tasks.js';
import { stateDir } from '../runtime/state.js';

export interface EvalResult {
  readonly task: string;
  readonly pattern: string;
  readonly pass: boolean;
  readonly notes: readonly string[];
  readonly outcome: string;
  readonly ms: number;
  readonly steps: number;
  readonly tokens: TokenUsage;
  /** Tokens per step of the run (rejected attempts included). */
  readonly byNode?: Readonly<Record<string, TokenUsage>>;
  /** Steps whose input grew visit by visit ("assess: 40k → 120k in"). */
  readonly growing?: readonly string[];
  /** Per step visited more than once: last visit's input over the first's. */
  readonly growth?: Readonly<Record<string, number>>;
  /** Wall time per step, ms (AI answers, rejected ones included). */
  readonly msByNode?: Readonly<Record<string, number>>;
  /** Per step, what each session's first call read from the cache (shared prefixes reused?). */
  readonly firstCalls?: Readonly<Record<string, FirstCalls>>;
  /** Per step, its model calls cold (nothing read from the prompt cache) and warm apart. */
  readonly cacheByNode?: Readonly<Record<string, CacheSplit>>;
  readonly models: readonly string[];
  /** Workspace citations among the run's findings: how many were checked, how many held. */
  readonly citations: { readonly checked: number; readonly invalid: number };
  /** Answers thrown away: attempts, their premium requests, and answers with updates as text. */
  readonly rejected?: {
    readonly attempts: number;
    readonly premiumRequests: number;
    readonly textUpdates: number;
    /** Why, by "<step>: <reason>" (values folded), and how often. */
    readonly reasons?: Readonly<Record<string, number>>;
  };
  /** A review task's score (see ReviewScore). */
  readonly review?: ReviewScore;
  /** What the task's check measured beyond pass or fail (EvalCheck.measures). */
  readonly measures?: Readonly<Record<string, number>>;
  /** What the run found: findings, and of its sub-answers how many are still open. */
  readonly evidence?: {
    readonly findings: number;
    readonly subQuestions: number;
    readonly open: number;
  };
  /** Rate limits hit: failed model calls, and items a reader could not read for one. */
  readonly rateLimits?: { readonly provider: number; readonly reads: number };
  /** The saved run's size (characters of JSON), and what the read record adds to it. */
  readonly recordSize?: {
    readonly run: number;
    readonly readNotes: number;
    readonly preloaded: number;
  };
}

export interface EvalReport {
  readonly startedAt: string;
  readonly provider: string;
  /** What this report's runs were played with (eval --with, trial switches): an A/B's label. */
  readonly settings?: readonly string[];
  readonly results: readonly EvalResult[];
}

export interface EvalOptions {
  readonly tasks: readonly EvalTask[];
  readonly library: readonly Pattern[];
  readonly provider: (workspace: string, pattern: Pattern) => Provider;
  readonly providerName: string;
  readonly repoRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly repeat?: number;
  /** Keep each task's workspace (printed in the notes) for a closer look. */
  readonly keep?: boolean;
  /** Save each task's run (score + performance) here, to open or replay it later. */
  readonly runsDir?: string;
  readonly onResult?: (r: EvalResult) => void;
  /** Inputs over each task's own, for this pattern (eval --with: a trial's setting). */
  readonly inputs?: (pattern: Pattern) => Readonly<Record<string, unknown>>;
  /** Play every task at this improvisation (0 classical … 4 free); a trial's setting. */
  readonly improvisation?: Improvisation;
  /** Every task at this complexity (eval --complexity), over the task's own. */
  readonly complexity?: Complexity;
  /** Saved in the report: what the runs were played with. */
  readonly settings?: readonly string[];
  /**
   * Carry each task's memory from one take to the next (eval --carry-memory): take 1 starts
   * empty, later takes recall what earlier takes learned. Off, every take starts empty.
   */
  readonly carryMemory?: boolean;
}

/** A task's memory between its takes: the memory.json text the last take left. */
interface CarriedMemory {
  text?: string;
}

async function seedMemory(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

async function runTask(
  task: EvalTask,
  o: EvalOptions,
  take: number,
  /** Told the run as soon as it exists, so an error later still reports what it spent. */
  onRun: (run: Run) => void = () => undefined,
  carried?: CarriedMemory,
): Promise<EvalResult> {
  const pattern = o.library.find((p) => p.name === task.pattern);
  if (!pattern) throw new Error(`eval task '${task.id}': no pattern '${task.pattern}'`);
  const workspace = await mkdtemp(join(tmpdir(), `symphony-eval-${task.id}-`));
  const memoryFile = join(stateDir(workspace, o.env, { move: false }), 'memory.json');
  try {
    await buildFixture(workspace, task.files, task.history);
    if (carried?.text !== undefined) await seedMemory(memoryFile, carried.text);
    if (task.changes) await writeFiles(workspace, task.changes);
    // The task's workspace only: no MCP servers, no user configuration.
    const extras = await runtimeExtras(workspace, o.repoRoot, { ...o.env, SYMPHONY_MCP: 'off' });
    const score = compileScore(pattern, {
      context: { ...task.inputs, ...o.inputs?.(pattern) },
      ...(pattern.goalFrom ? {} : { goal: task.goal ?? task.id }),
      ...((o.complexity ?? task.complexity) ? { complexity: o.complexity ?? task.complexity } : {}),
      ...(o.improvisation !== undefined ? { improvisation: o.improvisation } : {}),
    });
    const started = Date.now();
    const run = new Run({
      score,
      provider: o.provider(workspace, pattern),
      tools: extras.tools,
      toolContext: extras.toolContext,
      autoApprove: true,
      // Experiments try things in a throwaway copy of the fixture, as in a real run.
      sandbox: sandboxFor(workspace),
    });
    onRun(run);
    const perf = await run.start();
    const ms = Date.now() - started;
    const state = perf.finalState;
    let saved: string | undefined;
    if (o.runsDir) {
      await mkdir(o.runsDir, { recursive: true });
      saved = join(o.runsDir, `${task.id}-${take}.json`);
      const record: SavedRun = { schemaVersion: RUN_SCHEMA_VERSION, score, performance: perf };
      const clean = scrubbingOn()
        ? { ...record, performance: scrubValue(record.performance) }
        : record;
      await writeFile(saved, `${JSON.stringify(clean, null, 2)}\n`);
    }
    if (carried) carried.text = await readFile(memoryFile, 'utf8').catch(() => carried.text);
    const verdict = await task.check({ workspace, outcome: perf.outcome, state });
    const findings = Array.isArray(state.findings)
      ? state.findings.filter((f): f is string => typeof f === 'string')
      : [];
    // Findings describe the code before any edit: check them against the fixture as given.
    const pristine = await mkdtemp(join(tmpdir(), `symphony-eval-${task.id}-orig-`));
    const cited = await writeFiles(pristine, finalFiles(task))
      .then(() => checkCitations(pristine, findings))
      .finally(() => rm(pristine, { recursive: true, force: true }));
    const models = [
      ...new Set(perf.steps.flatMap((s) => (s.transcript?.model ? [s.transcript.model] : []))),
    ].toSorted();
    return {
      task: task.id,
      pattern: task.pattern,
      pass: verdict.pass,
      ...(verdict.review ? { review: verdict.review } : {}),
      ...(verdict.measures ? { measures: verdict.measures } : {}),
      notes: [
        ...verdict.notes,
        ...(perf.outcome !== 'success' && perf.reason ? [perf.reason] : []),
        ...(o.keep ? [`workspace ${workspace}`] : []),
        ...(saved ? [`run ${saved}`] : []),
      ],
      outcome: perf.outcome,
      ms,
      steps: perf.steps.length,
      tokens: performanceUsage(perf).total,
      byNode: performanceUsage(perf).byNode,
      growing: growth(performanceUsage(perf).byVisit),
      growth: growthRatios(performanceUsage(perf).byVisit),
      msByNode: wallTimeByNode(perf),
      firstCalls: firstCallCache(perf),
      cacheByNode: cacheSplitByNode(perf),
      rejected: (({ attempts, attemptUsage, textUpdates }) => ({
        attempts,
        premiumRequests: attemptUsage.premiumRequests ?? 0,
        textUpdates,
        reasons: rejectionReasons(perf),
      }))(rejectionUsage(perf)),
      ...(Array.isArray(state.subAnswers)
        ? {
            evidence: {
              findings: findings.length,
              subQuestions: state.subAnswers.length,
              open: state.subAnswers.filter(
                (a) => typeof a === 'string' && /^S[0-9]+: OPEN/.test(a),
              ).length,
            },
          }
        : {}),
      rateLimits: rateLimits(perf),
      recordSize: recordSize(perf),
      models,
      citations: { checked: cited.checked, invalid: cited.invalid.length },
    };
  } finally {
    if (!o.keep) {
      // The task's Symphony folder (memory, scratch; outside the workspace) goes with it.
      const state = stateDir(workspace, o.env, { move: false });
      await rm(workspace, { recursive: true, force: true });
      await rm(state, { recursive: true, force: true });
    }
  }
}

export async function runEval(o: EvalOptions): Promise<EvalReport> {
  const startedAt = new Date().toISOString();
  const results: EvalResult[] = [];
  for (const task of o.tasks) {
    const carried: CarriedMemory | undefined = o.carryMemory ? {} : undefined;
    for (let i = 0; i < (o.repeat ?? 1); i += 1) {
      let played: Run | undefined;
      const r = await runTask(task, o, i + 1, (run) => (played = run), carried).catch(
        (e: Error): EvalResult => ({
          task: task.id,
          pattern: task.pattern,
          pass: false,
          notes: [`error: ${e.message}`],
          outcome: 'error',
          ms: 0,
          // Whatever threw, the steps the run played were paid for.
          steps: played?.engine.steps.length ?? 0,
          ...(played
            ? (({ total, byNode }) => ({ tokens: total, byNode }))(
                performanceUsage({ steps: played.engine.steps }),
              )
            : {
                tokens: {
                  calls: 0,
                  inputTokens: 0,
                  outputTokens: 0,
                  cacheReadTokens: 0,
                  reasoningTokens: 0,
                },
              }),
          models: [],
          citations: { checked: 0, invalid: 0 },
        }),
      );
      results.push(r);
      o.onResult?.(r);
    }
  }
  return {
    startedAt,
    provider: o.providerName,
    ...(o.settings?.length ? { settings: o.settings } : {}),
    results,
  };
}

export interface EvalSummary {
  readonly runs: number;
  readonly solved: number;
  readonly citationsChecked: number;
  readonly citationsInvalid: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly ms: number;
  /** Time inside the model and billing units, when the provider reports them. */
  readonly apiMs: number;
  readonly premiumRequests: number;
  readonly rejectedAttempts: number;
  readonly rejectedPremiumRequests: number;
  readonly textUpdates: number;
  /** Rejections by "<pattern> <step>: <reason>", over every run. */
  readonly rejectionReasons: Readonly<Record<string, number>>;
  /** Findings, and sub-questions answered of those asked, over the runs that have them. */
  readonly findings: number;
  readonly subQuestions: number;
  readonly answered: number;
  readonly rateLimitedCalls: number;
  readonly rateLimitedReads: number;
  /** Saved-run characters, and the read record's share of them. */
  readonly recordChars: number;
  readonly readRecordChars: number;
  /** Review tasks: the seeded defect found, by category, and false flags over every review run. */
  readonly reviewRecall: Readonly<Record<string, { readonly hit: number; readonly of: number }>>;
  readonly reviewFalseFlags: number;
  readonly reviewRuns: number;
  /** Composing (maestro runs) vs performing (every other pattern). */
  readonly compose: TokenUsage;
  readonly perform: TokenUsage;
  /** Tokens per "<pattern> <step>", over every run. */
  readonly byNode: Readonly<Record<string, TokenUsage>>;
  /** Wall time per "<pattern> <step>", ms, over every run. */
  readonly msByNode: Readonly<Record<string, number>>;
  /** Largest input growth per "<pattern> <step>" over its visits, in any run. */
  readonly growth: Readonly<Record<string, number>>;
  /** First calls per "<pattern> <step>", over every run. */
  readonly firstCalls: Readonly<Record<string, FirstCalls>>;
  /** Cold and warm calls per "<pattern> <step>", over every run. */
  readonly cacheByNode: Readonly<Record<string, CacheSplit>>;
}

const NO_TOKENS: TokenUsage = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  reasoningTokens: 0,
};
const total = (rs: readonly EvalResult[]): TokenUsage =>
  rs.reduce((acc, r) => addUsage(acc, r.tokens), NO_TOKENS);

export function summarize(results: readonly EvalResult[]): EvalSummary {
  const sum = (f: (r: EvalResult) => number) => results.reduce((a, r) => a + f(r), 0);
  return {
    runs: results.length,
    solved: results.filter((r) => r.pass).length,
    reviewRecall: results.reduce<Record<string, { hit: number; of: number }>>((acc, r) => {
      if (!r.review?.category) return acc;
      const c = (acc[r.review.category] ??= { hit: 0, of: 0 });
      c.of += 1;
      if (r.review.hit) c.hit += 1;
      return acc;
    }, {}),
    reviewFalseFlags: sum((r) => r.review?.falseFlags ?? 0),
    reviewRuns: results.filter((r) => r.review).length,
    citationsChecked: sum((r) => r.citations.checked),
    citationsInvalid: sum((r) => r.citations.invalid),
    inputTokens: sum((r) => r.tokens.inputTokens),
    outputTokens: sum((r) => r.tokens.outputTokens),
    cachedTokens: sum((r) => r.tokens.cacheReadTokens),
    ms: sum((r) => r.ms),
    apiMs: sum((r) => r.tokens.apiMs ?? 0),
    premiumRequests: sum((r) => r.tokens.premiumRequests ?? 0),
    // Reports from before these were recorded count as none.
    rejectedAttempts: sum((r) => r.rejected?.attempts ?? 0),
    rejectedPremiumRequests: sum((r) => r.rejected?.premiumRequests ?? 0),
    textUpdates: sum((r) => r.rejected?.textUpdates ?? 0),
    rejectionReasons: results.reduce<Record<string, number>>((acc, r) => {
      for (const [why, n] of Object.entries(r.rejected?.reasons ?? {}))
        acc[`${r.pattern} ${why}`] = (acc[`${r.pattern} ${why}`] ?? 0) + n;
      return acc;
    }, {}),
    findings: sum((r) => r.evidence?.findings ?? 0),
    subQuestions: sum((r) => r.evidence?.subQuestions ?? 0),
    answered: sum((r) => (r.evidence ? r.evidence.subQuestions - r.evidence.open : 0)),
    rateLimitedCalls: sum((r) => r.rateLimits?.provider ?? 0),
    rateLimitedReads: sum((r) => r.rateLimits?.reads ?? 0),
    recordChars: sum((r) => r.recordSize?.run ?? 0),
    readRecordChars: sum((r) => (r.recordSize?.readNotes ?? 0) + (r.recordSize?.preloaded ?? 0)),
    compose: total(results.filter((r) => r.pattern === 'maestro')),
    perform: total(results.filter((r) => r.pattern !== 'maestro')),
    byNode: results.reduce<Record<string, TokenUsage>>((acc, r) => {
      for (const [node, u] of Object.entries(r.byNode ?? {}))
        acc[`${r.pattern} ${node}`] = addUsage(acc[`${r.pattern} ${node}`] ?? NO_TOKENS, u);
      return acc;
    }, {}),
    msByNode: results.reduce<Record<string, number>>((acc, r) => {
      for (const [node, ms] of Object.entries(r.msByNode ?? {}))
        acc[`${r.pattern} ${node}`] = (acc[`${r.pattern} ${node}`] ?? 0) + ms;
      return acc;
    }, {}),
    firstCalls: results.reduce<Record<string, FirstCalls>>((acc, r) => {
      for (const [node, f] of Object.entries(r.firstCalls ?? {})) {
        const key = `${r.pattern} ${node}`;
        const was = acc[key] ?? { sessions: 0, inputTokens: 0, cacheReadTokens: 0 };
        acc[key] = {
          sessions: was.sessions + f.sessions,
          inputTokens: was.inputTokens + f.inputTokens,
          cacheReadTokens: was.cacheReadTokens + f.cacheReadTokens,
        };
      }
      return acc;
    }, {}),
    cacheByNode: results.reduce<Record<string, CacheSplit>>((acc, r) => {
      for (const [node, c] of Object.entries(r.cacheByNode ?? {})) {
        const key = `${r.pattern} ${node}`;
        acc[key] = acc[key] ? addCacheSplit(acc[key], c) : c;
      }
      return acc;
    }, {}),
    growth: results.reduce<Record<string, number>>((acc, r) => {
      for (const [node, g] of Object.entries(r.growth ?? {}))
        acc[`${r.pattern} ${node}`] = Math.max(acc[`${r.pattern} ${node}`] ?? 0, g);
      return acc;
    }, {}),
  };
}

const rate = (a: number, b: number) => (b === 0 ? 0 : a / b);

/** Input tokens per run may grow this much over the baseline before it counts as worse. */
export const COST_SLACK = 1.25;
/** Wall time per run: looser, live latency is noisy. */
export const TIME_SLACK = 1.5;
/**
 * ...and only when it is also this much slower per run: a few hundred ms of engine time (a
 * scripted run) vary by more than 1.5x with the machine's load, which says nothing.
 */
export const TIME_FLOOR_MS = 10_000;
/** A step's cached share of input may drop this many points before it counts as worse. */
export const CACHE_DROP = 0.15;
/** Only steps with this much input in both reports are judged on their cache share. */
const CACHE_MIN_INPUT = 100_000;

const cacheShare = (u: TokenUsage) => (u.inputTokens > 0 ? u.cacheReadTokens / u.inputTokens : 0);

/**
 * Why a run is worse than its baseline (empty = not worse): fewer tasks solved, more
 * invalid citations, no citations checked where the baseline had some (nothing
 * checked is not "all valid"), or a quarter more input tokens per run.
 */
export function regressions(s: EvalSummary, b: EvalSummary): string[] {
  const out: string[] = [];
  if (rate(s.solved, s.runs) < rate(b.solved, b.runs)) out.push('fewer tasks solved');
  // As a share and per run: more citations checked must not hide more invalid ones.
  if (
    rate(s.citationsInvalid, s.citationsChecked) > rate(b.citationsInvalid, b.citationsChecked) ||
    rate(s.citationsInvalid, s.runs) > rate(b.citationsInvalid, b.runs)
  )
    out.push('more invalid citations');
  if (s.citationsChecked === 0 && b.citationsChecked > 0) out.push('no citations checked');
  const perRun = (x: EvalSummary) => rate(x.inputTokens, x.runs);
  if (perRun(b) > 0 && perRun(s) > perRun(b) * COST_SLACK)
    out.push(`input tokens per run up ${Math.round((perRun(s) / perRun(b) - 1) * 100)}%`);
  const timePerRun = (x: EvalSummary) => rate(x.ms, x.runs);
  if (
    timePerRun(b) > 0 &&
    timePerRun(s) > timePerRun(b) * TIME_SLACK &&
    timePerRun(s) - timePerRun(b) > TIME_FLOOR_MS
  )
    out.push(`time per run up ${Math.round((timePerRun(s) / timePerRun(b) - 1) * 100)}%`);
  // Reports from before these were recorded have none: nothing to compare.
  for (const [node, u] of Object.entries(s.byNode)) {
    const was = b.byNode[node];
    if (!was || u.inputTokens < CACHE_MIN_INPUT || was.inputTokens < CACHE_MIN_INPUT) continue;
    if (cacheShare(u) < cacheShare(was) - CACHE_DROP)
      out.push(
        `cache share of ${node} down from ${Math.round(cacheShare(was) * 100)}% to ${Math.round(cacheShare(u) * 100)}%`,
      );
  }
  for (const [node, g] of Object.entries(s.growth ?? {})) {
    const was = b.growth?.[node];
    if (was !== undefined && g > 1.5 && g > was * COST_SLACK)
      out.push(`context of ${node} grows ${g}× over its visits (baseline ${was}×)`);
  }
  return out;
}

export function worseThan(s: EvalSummary, b: EvalSummary): boolean {
  return regressions(s, b).length > 0;
}

/** Solved and runs per task. */
function tally(rs: readonly EvalResult[]): Map<string, { solved: number; runs: number }> {
  const m = new Map<string, { solved: number; runs: number }>();
  for (const r of rs) {
    const t = m.get(r.task) ?? { solved: 0, runs: 0 };
    m.set(r.task, { solved: t.solved + (r.pass ? 1 : 0), runs: t.runs + 1 });
  }
  return m;
}

/**
 * Task by task: one solved less often than in the baseline is a regression even when another
 * gains and the totals stay the same (a lost safeguard must not hide behind a won task).
 */
export function taskRegressions(
  results: readonly EvalResult[],
  baseline: readonly EvalResult[],
): string[] {
  const was = tally(baseline);
  return [...tally(results)].flatMap(([task, t]) => {
    const b = was.get(task);
    return b && rate(t.solved, t.runs) < rate(b.solved, b.runs)
      ? [`${task} solved ${t.solved}/${t.runs} (baseline ${b.solved}/${b.runs})`]
      : [];
  });
}

/** Everything that makes a report worse than its baseline: the totals, then task by task. */
export function reportRegressions(report: EvalReport, baseline: EvalReport): string[] {
  return [
    ...regressions(summarize(report.results), summarize(baseline.results)),
    ...taskRegressions(report.results, baseline.results),
  ];
}

const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
const pct = (a: number, b: number) =>
  b === 0 ? '' : ` (${a >= b ? '+' : ''}${Math.round(((a - b) / b) * 100)}%)`;

const per = (x: EvalSummary, f: (x: EvalSummary) => number) => (x.runs ? f(x) / x.runs : 0);

/** What a report's runs were played with. */
const label = (r: EvalReport) => (r.settings?.length ? r.settings.join(' ') : 'defaults');

/** One line per result, then the totals; with a baseline, the change against it. */
/**
 * A name for one eval's report and its runs folder: the time, then the process, so evals
 * started in the same millisecond (in parallel) never overwrite each other.
 */
export const evalStamp = (at: Date = new Date(), pid: number = process.pid): string =>
  `${at.toISOString().replace(/[:.]/g, '-')}-${pid}`;

/**
 * Write a report to `dir` as `<stamp>.json` (by default named by when it started) and say
 * where. Its settings hold --with values as typed, and its notes errors' text: scrubbed where
 * it is written.
 */
export async function saveReport(
  dir: string,
  report: EvalReport,
  stamp: string = report.startedAt.replace(/[:.]/g, '-'),
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${stamp}.json`);
  await writeFile(
    file,
    `${JSON.stringify(scrubbingOn() ? scrubValue(report) : report, null, 2)}\n`,
  );
  return file;
}

/** "3 calls, 12.0k in, 40s" for a group of model calls. */
const callGroupText = (g: CacheSplit['cold']): string =>
  `${g.calls} calls, ${k(g.inputTokens)} in, ${(g.ms / 1000).toFixed(0)}s`;

export function formatReport(report: EvalReport, baseline?: EvalReport): string {
  const lines = report.results.map(
    (r) =>
      `${r.pass ? '✔' : '✘'} ${r.task.padEnd(26)} ${r.outcome.padEnd(9)} ${`${(r.ms / 1000).toFixed(0)}s`.padStart(5)} ${`${k(r.tokens.inputTokens)} in`.padStart(9)} ${`${k(r.tokens.outputTokens)} out`.padStart(9)} citations ${r.citations.checked - r.citations.invalid}/${r.citations.checked}  ${r.notes.join('; ')}`,
  );
  const s = summarize(report.results);
  const b = baseline ? summarize(baseline.results) : undefined;
  if (report.settings?.length || baseline?.settings?.length)
    lines.unshift(`with ${label(report)}${baseline ? ` (baseline: ${label(baseline)})` : ''}`, '');
  // Runs per task may differ from the baseline's: compare averages per run.
  const delta = (f: (x: EvalSummary) => number) =>
    b ? `${pct(per(s, f), per(b, f))} per run` : '';
  lines.push(
    '',
    `solved ${s.solved}/${s.runs}${b ? ` (baseline ${b.solved}/${b.runs})` : ''} · citations valid ${s.citationsChecked - s.citationsInvalid}/${s.citationsChecked}${b ? ` (baseline ${b.citationsChecked - b.citationsInvalid}/${b.citationsChecked})` : ''}`,
    `tokens ${k(s.inputTokens)} in${delta((x) => x.inputTokens)} (${k(s.cachedTokens)} cached) · ${k(s.outputTokens)} out${delta((x) => x.outputTokens)} · time ${(s.ms / 1000).toFixed(0)}s${delta((x) => x.ms)}${s.apiMs ? ` · ${(s.apiMs / 1000).toFixed(0)}s in the model` : ''}${s.premiumRequests ? ` · ${+s.premiumRequests.toFixed(2)} premium requests${delta((x) => x.premiumRequests)}` : ''}`,
  );
  if (s.rejectedAttempts || s.textUpdates)
    lines.push(
      `rejected ${s.rejectedAttempts} attempts${delta((x) => x.rejectedAttempts)} (${+s.rejectedPremiumRequests.toFixed(2)} premium requests) · ${s.textUpdates} answers sent updates as text`,
    );
  const reasons = Object.entries(s.rejectionReasons)
    .toSorted(([, x], [, y]) => y - x)
    .slice(0, 5);
  if (reasons.length > 0)
    lines.push(`rejection reasons: ${reasons.map(([why, n]) => `${n}× ${why}`).join('; ')}`);
  if (s.subQuestions > 0)
    lines.push(
      `evidence: ${s.findings} findings${delta((x) => x.findings)} · sub-questions answered ${s.answered}/${s.subQuestions}${b?.subQuestions ? ` (baseline ${b.answered}/${b.subQuestions})` : ''}`,
    );
  if (s.reviewRuns > 0)
    lines.push(
      `review recall: ${
        Object.entries(s.reviewRecall)
          .toSorted(([x], [y]) => x.localeCompare(y))
          .map(([c, { hit, of }]) => `${c} ${hit}/${of}`)
          .join(' · ') || 'no seeded defects'
      } · false flags ${s.reviewFalseFlags} over ${s.reviewRuns} review runs`,
    );
  if (s.rateLimitedCalls || s.rateLimitedReads)
    lines.push(
      `rate limits: ${s.rateLimitedCalls} model calls${delta((x) => x.rateLimitedCalls)} · ${s.rateLimitedReads} items unreadable`,
    );
  if (s.readRecordChars > 0)
    lines.push(
      `read record: ${k(s.readRecordChars)} of ${k(s.recordChars)} saved characters (${Math.round((100 * s.readRecordChars) / s.recordChars)}%)`,
    );
  if (s.compose.calls > 0 && s.perform.calls > 0)
    lines.push(`compose ${formatUsage(s.compose)} · perform ${formatUsage(s.perform)}`);
  const top = costliest(s.byNode, 5);
  if (top.length > 0)
    lines.push(`costliest steps: ${top.map((t) => `${t.node} (${t.text})`).join('; ')}`);
  const slowest = Object.entries(s.msByNode)
    .toSorted(([, x], [, y]) => y - x)
    .slice(0, 5);
  const allMs = Object.values(s.msByNode).reduce((a, x) => a + x, 0);
  if (slowest.length > 0 && allMs > 0)
    lines.push(
      `slowest steps: ${slowest.map(([n, ms]) => `${n} (${(ms / 1000).toFixed(0)}s, ${Math.round((100 * ms) / allMs)}% of AI time)`).join('; ')}`,
    );
  // Steps whose sessions share a prompt prefix: did the first call of each reuse it?
  const shared = Object.entries(s.firstCalls)
    .filter(([, f]) => f.sessions > 1 && f.inputTokens > 0)
    .toSorted(([, x], [, y]) => y.inputTokens - x.inputTokens)
    .slice(0, 5);
  if (shared.length > 0)
    lines.push(
      `first-call cache: ${shared.map(([n, f]) => `${n} ${Math.round((100 * f.cacheReadTokens) / f.inputTokens)}% of ${k(f.inputTokens)} over ${f.sessions} sessions`).join('; ')}`,
    );
  const slowCalls = Object.entries(s.cacheByNode)
    .toSorted(([, x], [, y]) => y.cold.ms + y.warm.ms - (x.cold.ms + x.warm.ms))
    .slice(0, 5);
  if (slowCalls.length > 0)
    lines.push(
      `cold vs warm calls: ${slowCalls.map(([n, c]) => `${n} cold ${callGroupText(c.cold)}, warm ${callGroupText(c.warm)}`).join('; ')}`,
    );
  // Runs vary (no seed): with repeats, say how much, per task.
  const byTask = new Map<string, EvalResult[]>();
  for (const r of report.results) byTask.set(r.task, [...(byTask.get(r.task) ?? []), r]);
  const spread = [...byTask]
    .filter(([, rs]) => rs.length > 1)
    .map(([task, rs]) => {
      const range = (f: (r: EvalResult) => number, unit: (n: number) => string) => {
        const xs = rs.map(f);
        return `${unit(Math.min(...xs))}–${unit(Math.max(...xs))}`;
      };
      return `${task}: solved ${rs.filter((r) => r.pass).length}/${rs.length}, ${range((r) => r.tokens.inputTokens, k)} in, ${range(
        (r) => r.ms / 1000,
        (n) => `${n.toFixed(0)}s`,
      )}`;
    });
  if (spread.length > 0) lines.push(`spread over repeats: ${spread.join('; ')}`);
  const growing = report.results
    .flatMap((r) => (r.growing ?? []).map((g) => `${r.task} ${g}`))
    .slice(0, 5);
  if (growing.length > 0) lines.push(`growing context: ${growing.join('; ')}`);
  const worse = baseline ? reportRegressions(report, baseline) : [];
  if (worse.length > 0) lines.push(`⚠ worse than the baseline: ${worse.join(', ')}`);
  return lines.join('\n');
}
