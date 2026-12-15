/**
 * The tuning loop: plays the candidate the search asks for next until every setting is decided
 * or the time budget would run out. It starts a candidate only when the slowest one so far would
 * still fit (a pessimistic estimate, so a budget is not overrun by much). With `measureNoise`, it
 * plays the starting profile twice first: how far apart those two came out is how much a noisy
 * measure (time, tokens, size) must change before it counts, and the start then holds its place
 * with the rounds of both plays. Rounds are played one at a time: a
 * candidate that can no longer match the best so far on correctness, security or good practices
 * stops there.
 */
import { outcomeOf, type PlayedRound } from '../core/trial-outcome.js';
import {
  cannotMatch,
  noiseBetween,
  pooled,
  scoreTrial,
  searchStep,
  type Candidate,
  type Dimension,
  type Noise,
  type Trial,
  type TrialScore,
} from '../core/tuning.js';

export interface TuneOptions {
  readonly start: Candidate;
  readonly dimensions: readonly Dimension[];
  readonly budgetMs: number;
  readonly now: () => number;
  /** Rounds per candidate (fewer when it stops early). */
  readonly rounds: number;
  /** Plays one round of one candidate; `index` and `round` count from 1. */
  readonly playRound: (candidate: Candidate, index: number, round: number) => Promise<PlayedRound>;
  readonly onTrial?: (trial: Trial) => void;
  /** Play the starting profile twice, to measure the noise. */
  readonly measureNoise?: boolean;
}

export interface TuneResult {
  readonly best?: Trial;
  readonly trials: readonly Trial[];
  /** The starting profile played again, and the noise it showed. */
  readonly repeat?: Trial;
  readonly noise: Noise;
  /** decided: every setting was; budget: the next candidate would not have fit. */
  readonly stopped: 'decided' | 'budget';
}

export async function tune(o: TuneOptions): Promise<TuneResult> {
  const started = o.now();
  const trials: Trial[] = [];
  let slowest = 0;
  let played = 0;
  let repeat: Trial | undefined;
  let noise: Noise = {};
  const fits = () => played === 0 || o.now() - started + slowest <= o.budgetMs;
  const playOne = async (candidate: Candidate, incumbent?: TrialScore): Promise<Trial> => {
    const playStarted = o.now();
    played += 1;
    const rounds: PlayedRound[] = [];
    let outcome = outcomeOf(rounds);
    const hopeless = (partial: typeof outcome) =>
      incumbent !== undefined && cannotMatch(partial, o.rounds, incumbent);
    do {
      rounds.push(await o.playRound(candidate, played, rounds.length + 1));
      outcome = outcomeOf(rounds);
    } while (rounds.length < o.rounds && !hopeless(outcome));
    const trial: Trial = { ...candidate, outcome };
    slowest = Math.max(slowest, o.now() - playStarted);
    o.onTrial?.(trial);
    return trial;
  };
  const end = (stopped: TuneResult['stopped']): TuneResult => {
    const { best } = searchStep(o.start, o.dimensions, trials, noise);
    return { ...(best ? { best } : {}), trials, ...(repeat ? { repeat } : {}), noise, stopped };
  };
  let step = searchStep(o.start, o.dimensions, trials, noise);
  while (step.next) {
    if (!fits()) return end('budget');
    const incumbent = step.best ? scoreTrial(step.best.outcome) : undefined;
    trials.push(await playOne(step.next, incumbent));
    if (o.measureNoise && trials.length === 1) {
      if (!fits()) return end('budget');
      repeat = await playOne({ ...o.start, label: `${o.start.label}, again` });
      const first = trials[0]!;
      noise = noiseBetween(scoreTrial(first.outcome), scoreTrial(repeat.outcome));
      // The start holds its place with every round it played, not its first play alone.
      trials[0] = { ...first, outcome: pooled(first.outcome, repeat.outcome) };
    }
    step = searchStep(o.start, o.dimensions, trials, noise);
  }
  return end('decided');
}
