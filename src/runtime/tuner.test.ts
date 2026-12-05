import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '../core/model-profiles.js';
import type { Dimension, TrialOutcome } from '../core/tuning.js';
import { tune } from './tuner.js';

const START = {
  label: 'start',
  profile: { name: 'm', description: 'm', prompt: { system: 'sdk' }, session: {} } as ModelProfile,
};

const PREAMBLE: Dimension = {
  name: 'preamble',
  options: [
    { label: 'sdk', patch: { prompt: { system: 'sdk' } } },
    { label: 'symphony-only', patch: { prompt: { system: 'symphony-only' } } },
  ],
};
const ENDING: Dimension = {
  name: 'session end',
  options: [{ label: 'result', patch: { session: { endAt: 'result' } } }],
};

const OUTCOME: TrialOutcome = {
  rounds: 1,
  solved: 1,
  answers: [],
  results: {},
  replayed: 1,
  outOfScope: 0,
  lensFindings: 0,
  recordChars: 1,
};

/** A clock that each candidate's play moves on by `minutes`. */
function playing(minutes: number) {
  let now = 0;
  return {
    now: () => now,
    play: async () => {
      now += minutes * 60_000;
      return OUTCOME;
    },
  };
}

describe('tune', () => {
  it('plays a candidate per untried option until every setting is decided', async () => {
    const result = await tune({
      start: START,
      dimensions: [PREAMBLE, ENDING],
      budgetMs: 60 * 60_000,
      ...playing(5),
    });
    expect([result.stopped, result.trials.length]).toEqual(['decided', 3]);
  });

  it('stops before a candidate that would not fit in the budget, keeping the best so far', async () => {
    const result = await tune({
      start: START,
      dimensions: [PREAMBLE, ENDING],
      budgetMs: 25 * 60_000,
      ...playing(12),
    });
    expect([result.stopped, result.trials.length, result.best?.label]).toEqual([
      'budget',
      2,
      'start',
    ]);
  });

  it('plays the starting profile twice when asked to measure the noise', async () => {
    const result = await tune({
      start: START,
      dimensions: [PREAMBLE],
      budgetMs: 60 * 60_000,
      measureNoise: true,
      ...playing(5),
    });
    expect([result.repeat?.label, result.trials.length, result.noise.seconds]).toEqual([
      'start, again',
      2,
      1,
    ]);
  });
});
