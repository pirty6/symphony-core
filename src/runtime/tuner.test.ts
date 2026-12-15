import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '../core/model-profiles.js';
import type { Dimension } from '../core/tuning.js';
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

/** A clock that each round moves on by `minutes`; rounds of candidates labelled `wrong` fail. */
function playing(minutes: number) {
  let now = 0;
  const played: string[] = [];
  return {
    now: () => now,
    played,
    playRound: async (c: { label: string }, _index: number, round: number) => {
      now += minutes * 60_000;
      played.push(`${c.label} #${round}`);
      return { pass: !c.label.includes('symphony-only') };
    },
  };
}

describe('tune', () => {
  it('plays a candidate per untried option until every setting is decided', async () => {
    const result = await tune({
      start: START,
      dimensions: [PREAMBLE, ENDING],
      budgetMs: 60 * 60_000,
      rounds: 1,
      ...playing(5),
    });
    expect([result.stopped, result.trials.length]).toEqual(['decided', 3]);
  });

  it('stops before a candidate that would not fit in the budget, keeping the best so far', async () => {
    const result = await tune({
      start: START,
      dimensions: [PREAMBLE, ENDING],
      budgetMs: 25 * 60_000,
      rounds: 1,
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
      rounds: 1,
      measureNoise: true,
      ...playing(5),
    });
    expect([result.repeat?.label, result.trials.length, result.noise.seconds]).toEqual([
      'start, again',
      2,
      1,
    ]);
  });

  it('stops a candidate after the round that means it can no longer match', async () => {
    const clock = playing(5);
    await tune({
      start: START,
      dimensions: [PREAMBLE],
      budgetMs: 60 * 60_000,
      rounds: 3,
      ...clock,
    });
    expect(clock.played).toEqual([
      'start #1',
      'start #2',
      'start #3',
      'start, preamble=symphony-only #1',
    ]);
  });

  it('lets the start hold its place with the rounds of both its plays', async () => {
    const result = await tune({
      start: START,
      dimensions: [],
      budgetMs: 60 * 60_000,
      rounds: 2,
      measureNoise: true,
      ...playing(5),
    });
    expect(result.best?.outcome.rounds).toBe(4);
  });
});
