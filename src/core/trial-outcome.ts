/**
 * What a candidate profile's rounds of the calibration task came to, from each round's check and
 * saved run: the answers, each step's result per round (for agreement), whether the run replays
 * exactly, and the check's measures.
 */
import { replayPerformance } from './replay.js';
import { answersIn } from './scoreboard.js';
import { canonical } from './server-checks.js';
import type { TrialOutcome } from './tuning.js';
import type { ExecutableScore, Performance } from './types.js';

export interface PlayedRound {
  /** The task's check passed: the answers were right. */
  readonly pass: boolean;
  readonly measures?: Readonly<Record<string, number>>;
  readonly recordChars?: number;
  /** The round's saved run, when it got that far. */
  readonly run?: { readonly score: ExecutableScore; readonly performance: Performance };
}

export const NOT_REACHED = '(not reached)';

/** Per AI step, what it settled on in one run: every visit's accepted updates, in order. */
function resultsIn(perf: Performance): Map<string, string> {
  const visits = new Map<string, unknown[]>();
  perf.steps
    .filter((s) => s.kind === 'agent' && s.updates)
    .forEach((s) => visits.set(s.nodeId, [...(visits.get(s.nodeId) ?? []), canonical(s.updates)]));
  return new Map([...visits].map(([node, updates]) => [node, JSON.stringify(updates)]));
}

function resultsByStep(rounds: readonly PlayedRound[]): Record<string, string[]> {
  const perRound = rounds.map((r) =>
    r.run ? resultsIn(r.run.performance) : new Map<string, string>(),
  );
  const steps = [...new Set(perRound.flatMap((m) => [...m.keys()]))].toSorted();
  return Object.fromEntries(
    steps.map((step) => [step, perRound.map((m) => m.get(step) ?? NOT_REACHED)]),
  );
}

const replays = (r: PlayedRound): boolean =>
  r.run !== undefined && replayPerformance(r.run.score, r.run.performance).divergence.reproduced;

const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

const share = (rounds: readonly PlayedRound[], test: (r: PlayedRound) => boolean): number =>
  rounds.length === 0 ? 0 : rounds.filter(test).length / rounds.length;

export function outcomeOf(rounds: readonly PlayedRound[]): TrialOutcome {
  return {
    rounds: rounds.length,
    solved: share(rounds, (r) => r.pass),
    answers: rounds.flatMap((r) => (r.run ? answersIn(r.run.performance) : [])),
    results: resultsByStep(rounds),
    replayed: share(rounds, replays),
    outOfScope: mean(rounds.map((r) => r.measures?.outOfScope ?? 0)),
    lensFindings: mean(rounds.map((r) => r.measures?.lensFindings ?? 0)),
    recordChars: mean(rounds.map((r) => r.recordChars ?? 0)),
  };
}
