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

/** The benchmark as the engine reports it, with a median of `value`. */
const bench = (value: number, spread = 0.01) => ({
  passed: true,
  value,
  values: [value],
  spread,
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
    expect(state.history).toEqual(['round 1 · ALGORITHMIC · 48.2 -> 21.5']);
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

  it('refuses a micro detection that skipped the system and algorithmic levels', () => {
    const { ran, end } = play({
      agents: {
        detect: () => ({
          updates: {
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

  it('does not measure an edit that changed the benchmark', () => {
    let n = 0;
    const { ran, end } = play({
      tools: {
        captureDiff: freshEdits(),
        checkBench: () => ({ diff: '', hash: ['edited', 'bench'][n++] ?? 'bench', files: [] }),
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
    expect(ran('profile')).toBe(2);
    expect(state.history).toEqual([
      'round 1 · ALGORITHMIC · 48.2 -> 40',
      'round 2 · ALGORITHMIC · 40 -> 30',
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
