/**
 * The tuning loop: plays the candidate the search asks for next until every setting is decided
 * or the time budget would run out. It starts a candidate only when the slowest one so far would
 * still fit (a pessimistic estimate, so a budget is not overrun by much).
 */
import {
  searchStep,
  type Candidate,
  type Dimension,
  type Trial,
  type TrialOutcome,
} from '../core/tuning.js';

export interface TuneOptions {
  readonly start: Candidate;
  readonly dimensions: readonly Dimension[];
  readonly budgetMs: number;
  readonly now: () => number;
  /** Plays one candidate's rounds; `index` counts from 1. */
  readonly play: (candidate: Candidate, index: number) => Promise<TrialOutcome>;
  readonly onTrial?: (trial: Trial) => void;
}

export interface TuneResult {
  readonly best?: Trial;
  readonly trials: readonly Trial[];
  /** decided: every setting was; budget: the next candidate would not have fit. */
  readonly stopped: 'decided' | 'budget';
}

export async function tune(o: TuneOptions): Promise<TuneResult> {
  const started = o.now();
  const trials: Trial[] = [];
  let slowest = 0;
  let step = searchStep(o.start, o.dimensions, trials);
  while (step.next) {
    const wouldEnd = o.now() - started + slowest;
    if (trials.length > 0 && wouldEnd > o.budgetMs)
      return { ...(step.best ? { best: step.best } : {}), trials, stopped: 'budget' };
    const playStarted = o.now();
    const trial: Trial = { ...step.next, outcome: await o.play(step.next, trials.length + 1) };
    slowest = Math.max(slowest, o.now() - playStarted);
    trials.push(trial);
    o.onTrial?.(trial);
    step = searchStep(o.start, o.dimensions, trials);
  }
  return { ...(step.best ? { best: step.best } : {}), trials, stopped: 'decided' };
}
