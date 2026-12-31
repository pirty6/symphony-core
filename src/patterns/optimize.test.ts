import { describe, expect, it } from 'vitest';
import { compileScore } from '../core/compile.js';
import { toPerformance } from '../core/engine.js';
import { replayPerformance } from '../core/replay.js';
import { runScripted } from '../core/scripted.js';
import type { DemoScript } from '../core/types.js';
import { optimize, routePrompt } from './index.js';

const demo = optimize.demo!;

function play(over: Partial<DemoScript> = {}, context: Record<string, unknown> = {}) {
  const script: DemoScript = {
    ...demo,
    ...over,
    agents: { ...demo.agents, ...over.agents },
    tools: { ...demo.tools, ...over.tools },
  };
  const score = compileScore(optimize, {
    context: { ...demo.context!, ...context },
    generatedAt: 't',
  });
  const r = runScripted(score, script, { at: 't' });
  expect(replayPerformance(score, toPerformance(r.state)).divergence.reproduced).toBe(true);
  const ran = (id: string) => r.state.steps.filter((s) => s.nodeId === id).length;
  return { r, ran, state: r.state.state, end: r.state.cursor };
}

/** What the demo's benchmark step writes. */
const designed = demo.agents!.designBench!({}, 1).updates;
/** What the demo's scope steps write. */
const mapped = demo.agents!.mapWorkflow!({}, 1).updates;
const sliced = demo.agents!.chooseSlice!({}, 1).updates;

/** A scripted AI answer that writes `updates`. */
const answer = (updates: Record<string, unknown>) => () => ({
  updates,
  verdict: { outcome: 'applied' as const, confidence: 0.9, shouldTerminate: false, reason: 'x' },
});

/** What the demo's plan step writes. */
const planned = demo.agents!.planFix!({}, 1).updates;

/** The benchmark as the engine reports it, with a median of `value`. */
const bench = (value: number, spread = 0.01, resolution = 0.01, peakMemoryKb = 0) => ({
  passed: true,
  value,
  values: [value],
  spread,
  resolution,
  peakMemoryKb,
  storageKb: 0,
  output: `5 runs: median ${value}`,
  command: 'node bench/explosion.js',
});

/** A new edit each attempt, so none is the same as an earlier one. */
function freshEdits() {
  let n = 0;
  return () => ({ diff: `p${++n}`, hash: `h${n}`, files: ['src/particles.ts'] });
}

describe('optimize', () => {
  it('benchmarks, detects the sink, solves it at its level and measures the gain', () => {
    const { r, ran, state, end } = play();
    expect(r.state.outcome).toBe('success');
    expect(end).toBe('optimized');
    expect(ran('measureBaseline')).toBe(1);
    expect(ran('measure')).toBe(1);
    expect(state.history).toEqual([
      'round 1 · ALGORITHMIC · 48.2 -> 21.5 · peak memory 52000 -> 52040 KB',
      'whole workflow · 9000 -> 7400 ms',
    ]);
    expect(state.targetMet).toBe(true);
  });

  it('will not start on red tests: no benchmark is written', () => {
    const { r, ran, end } = play({
      tools: { baseline: () => ({ passed: false, output: 'FAIL a.test.ts', command: 'npm test' }) },
    });
    expect(r.state.outcome).toBe('failed');
    expect(end).toBe('notGreen');
    expect(ran('designBench')).toBe(0);
  });

  it('sends an inconsistent benchmark back with the spread, then stops without a baseline', () => {
    const { r, ran, state, end } = play({ tools: { measureBaseline: () => bench(48, 0.3) } });
    expect(r.state.outcome).toBe('failed');
    expect(end).toBe('noBench');
    expect(ran('designBench')).toBe(2);
    expect(state.benchProblem).toBe(
      'the middle half of the runs differ by 0.3 of the median, more than 0.1',
    );
    expect(ran('approveBench')).toBe(0);
  });

  it('refuses a benchmark that does not say what it measures and why', () => {
    const { ran, end } = play({
      agents: {
        designBench: () => ({
          updates: { ...designed, metricName: '', metricReason: '' },
          verdict: { outcome: 'applied', confidence: 0.9, shouldTerminate: false, reason: 'x' },
        }),
      },
    });
    expect(end).toBe('designBench');
    expect(ran('measureBaseline')).toBe(0);
  });

  it('keeps the metric you gave: the benchmark step cannot swap it', () => {
    const { ran, end } = play({}, { metric: 'p95: ([\\d.]+) ms' });
    expect(end).toBe('designBench');
    expect(ran('measureBaseline')).toBe(0);
  });

  it('refuses a benchmark that does not say how the code is built', () => {
    const { ran, end } = play({
      agents: {
        designBench: () => ({
          updates: { ...designed, buildReason: '' },
          verdict: { outcome: 'applied', confidence: 0.9, shouldTerminate: false, reason: 'x' },
        }),
      },
    });
    expect(end).toBe('designBench');
    expect(ran('measureBaseline')).toBe(0);
  });

  it('keeps the build you gave: the benchmark step cannot swap it', () => {
    const { ran, end } = play({}, { buildCommand: 'make CFLAGS=-O3' });
    expect(end).toBe('designBench');
    expect(ran('measureBaseline')).toBe(0);
  });

  it('refuses profiler commands that would use sudo: the engine alone reaches the machine', () => {
    const { ran, end } = play({
      agents: {
        planProfile: () => ({
          updates: { profileCommands: ['sudo perf stat ./bench/bench_fib'] },
          verdict: { outcome: 'applied', confidence: 0.9, shouldTerminate: false, reason: 'x' },
        }),
      },
    });
    expect(end).toBe('planProfile');
    expect(ran('runProfile')).toBe(0);
  });

  // The fibonacci trial: "%.3f" printed 0.000 once the code took nanoseconds.
  it('records a cost below what the benchmark can show as below it, not as 0', () => {
    const { state } = play({ tools: { measure: () => bench(0, 0, 0.001) } });
    expect(state.history).toEqual([
      'round 1 · ALGORITHMIC · 48.2 -> below 0.001 (what the benchmark can show)',
      'whole workflow · 9000 -> 7400 ms',
    ]);
  });

  it('sends back a benchmark too coarse to show a large gain', () => {
    const { ran, state } = play({ tools: { measureBaseline: () => bench(1.3, 0.01, 0.1) } });
    expect(ran('approveBench')).toBe(0);
    expect(state.benchProblem).toMatch(/^the baseline reads 1.3 printed to 0.1/);
  });

  it('counts a faster change that grows memory beyond the limit as no gain', () => {
    const { ran, end, state } = play(
      { tools: { captureDiff: freshEdits(), measure: () => bench(21.5, 0.01, 0.01, 70_000) } },
      { maxMemoryGrowth: 0.1 },
    );
    expect(end).toBe('noGain');
    expect(ran('record')).toBe(0);
    expect(state.failureReason).toMatch(
      /^faster \(48.2 -> 21.5\), but .* peak memory 52000 -> 70000 KB/,
    );
  });

  it('lets memory grow without a limit unless one is set', () => {
    const { end } = play({ tools: { measure: () => bench(21.5, 0.01, 0.01, 70_000) } });
    expect(end).toBe('optimized');
  });

  it('refuses a plan that does not say what it costs in memory', () => {
    const { ran, end } = play({
      agents: {
        planFix: () => ({
          updates: { ...planned, memoryCost: '' },
          verdict: { outcome: 'applied', confidence: 0.9, shouldTerminate: false, reason: 'x' },
        }),
      },
    });
    expect(end).toBe('planFix');
    expect(ran('apply')).toBe(0);
  });

  it('ends when you reject the scope, before any benchmark is written', () => {
    const { end, ran } = play({ approvals: { approveScope: () => ({ approved: false }) } });
    expect(end).toBe('scopeRejected');
    expect(ran('designBench')).toBe(0);
  });

  it('refuses a map with a dependency it does not say it controls or not', () => {
    const { end, ran } = play({
      agents: { mapWorkflow: answer({ ...mapped, dependencies: ['leaderboard API'] }) },
    });
    expect(end).toBe('mapWorkflow');
    expect(ran('approveScope')).toBe(0);
  });

  it('refuses a benchmark that does not replay your recordings of what you do not control', () => {
    const { end, ran } = play({
      agents: { designBench: answer({ ...designed, benchFiles: ['bench/explosion.js'] }) },
    });
    expect(end).toBe('designBench');
    expect(ran('measureBaseline')).toBe(0);
  });

  it('judges a sink against the whole workflow, not only the slice', () => {
    const { end } = play({ agents: { chooseSlice: answer({ ...sliced, sliceShare: 10 }) } });
    expect(end).toBe('noBigSink');
  });

  it('chooses a slice without playing the whole workflow when it cannot be played', () => {
    const { end, ran } = play({
      agents: { mapWorkflow: answer({ ...mapped, wholeCommand: '', wholeProfileCommands: [] }) },
    });
    expect(end).toBe('optimized');
    expect(ran('measureWhole')).toBe(0);
    expect(ran('verifyWhole')).toBe(0);
  });

  it('does not call it optimized when the slice got faster and the whole workflow did not', () => {
    const { end, r } = play({
      tools: { verifyWhole: () => ({ ...demo.tools!.verifyWhole!({}), value: 9100 }) },
    });
    expect(end).toBe('notInWhole');
    expect(r.state.outcome).toBe('partial');
  });

  it('refuses a micro detection that skipped the system and algorithmic levels', () => {
    const { ran, end } = play({
      agents: {
        detect: () => ({
          updates: {
            profile: 'perf annotate: the distance check is the hottest line',
            level: 'MICRO',
            ruledOut: [],
            hotspots: ['src/particles.ts:44 — 71% of the benchmark — the distance check'],
            sinkShare: 71,
          },
          verdict: { outcome: 'applied', confidence: 0.9, shouldTerminate: false, reason: 'x' },
        }),
      },
    });
    expect(end).toBe('detect');
    expect(ran('planFix')).toBe(0);
  });

  it('does not optimize what is not a big performance sink', () => {
    const { r, ran, end } = play({
      agents: {
        detect: () => ({
          updates: {
            profile: 'perf stat: the HUD draws in 4% of the frame',
            level: 'SYSTEM',
            ruledOut: [],
            hotspots: ['src/hud.ts:9 — 4% of the benchmark — draws the score'],
            sinkShare: 4,
          },
          verdict: { outcome: 'applied', confidence: 0.9, shouldTerminate: false, reason: 'x' },
        }),
      },
    });
    expect(r.state.outcome).toBe('partial');
    expect(end).toBe('noBigSink');
    expect(ran('planFix')).toBe(0);
  });

  it('edits again when the benchmark does not improve, then stops: passing tests are not a gain', () => {
    const { r, ran, state, end } = play({
      tools: { captureDiff: freshEdits(), measure: () => bench(47.9) },
    });
    expect(r.state.outcome).toBe('failed');
    expect(end).toBe('noGain');
    expect(ran('apply')).toBe(3);
    expect(state.failureReason).toBe(
      'the benchmark went from 48.2 to 47.9, not better by 0.05 of it',
    );
  });

  // The fibonacci trial: asked to restore the benchmark an edit had changed, the AI did not.
  it('puts back a benchmark the edit changed, then measures the edit without another attempt', () => {
    const { ran, end } = play({
      tools: { checkBench: () => ({ diff: '', hash: 'edited', files: [] }) },
    });
    expect(end).toBe('optimized');
    expect(ran('restoreBench')).toBe(1);
    expect(ran('apply')).toBe(1);
  });

  it('does not measure a benchmark it could not put back', () => {
    let n = 0;
    const { ran, end } = play({
      tools: {
        captureDiff: freshEdits(),
        checkBench: () => ({ diff: '', hash: ['edited', 'bench'][n++] ?? 'bench', files: [] }),
        recheckBench: () => ({ diff: '', hash: 'still-edited', files: [] }),
      },
    });
    expect(end).toBe('optimized');
    expect(ran('apply')).toBe(2);
    expect(ran('measure')).toBe(1);
  });

  it('starts another round from the new numbers until the target is met', () => {
    let n = 0;
    const { r, ran, state } = play({
      tools: { captureDiff: freshEdits(), measure: () => bench([40, 30][n++]!) },
    });
    expect(r.state.outcome).toBe('success');
    expect(ran('runProfile')).toBe(2);
    expect(state.history).toEqual([
      'round 1 · ALGORITHMIC · 48.2 -> 40',
      'round 2 · ALGORITHMIC · 40 -> 30',
      'whole workflow · 9000 -> 7400 ms',
    ]);
  });

  it('keeps the gains for review when the rounds run out short of the target', () => {
    const { r, ran, end } = play({ tools: { measure: () => bench(40) } }, { maxRounds: 1 });
    expect(r.state.outcome).toBe('partial');
    expect(end).toBe('shortOfTarget');
    expect(ran('prReview')).toBe(1);
  });

  it('is what speed requests route to; bug reports still go to fix', () => {
    expect(routePrompt('optimize the particle collision step')?.name).toBe('optimize');
    expect(routePrompt('speed up the level load')?.name).toBe('optimize');
    expect(routePrompt('fix the broken pagination')?.name).toBe('fix');
  });
});
