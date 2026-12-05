/**
 * The tuning loop: plays the candidate the search asks for next until every setting is decided
 * or the time budget would run out. It starts a candidate only when the slowest one so far would
 * still fit (a pessimistic estimate, so a budget is not overrun by much). With `measureNoise`, it
 * plays the starting profile twice first: how far apart those two came out is how much a noisy
 * measure (time, tokens, size) must change before it counts.
 */
import {
  noiseBetween,
  scoreTrial,
  searchStep,
  type Candidate,
  type Dimension,
  type Noise,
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
  const playOne = async (candidate: Candidate): Promise<Trial> => {
    const playStarted = o.now();
    played += 1;
    const trial: Trial = { ...candidate, outcome: await o.play(candidate, played) };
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
    trials.push(await playOne(step.next));
    if (o.measureNoise && trials.length === 1) {
      if (!fits()) return end('budget');
      repeat = await playOne({ ...o.start, label: `${o.start.label}, again` });
      noise = noiseBetween(scoreTrial(trials[0]!.outcome), scoreTrial(repeat.outcome));
    }
    step = searchStep(o.start, o.dimensions, trials, noise);
  }
  return end('decided');
}
