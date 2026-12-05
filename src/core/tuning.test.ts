import { describe, expect, it } from 'vitest';
import type { ModelProfile } from './model-profiles.js';
import type { Answer } from './scoreboard.js';
import {
  agreement,
  applyPatch,
  compareTrials,
  dimensionsFor,
  searchStep,
  type Candidate,
  type Dimension,
  type Trial,
  type TrialScore,
} from './tuning.js';

const BASE: ModelProfile = {
  name: 'gemma3',
  description: 'g',
  prompt: { system: 'sdk' },
  session: {},
  sampling: { temperature: 1 },
};
const START: Candidate = { profile: BASE, label: 'start' };

const PREAMBLE: Dimension = {
  name: 'preamble',
  options: [
    { label: 'sdk', patch: { prompt: { system: 'sdk' } } },
    { label: 'symphony-only', patch: { prompt: { system: 'symphony-only' } } },
  ],
};
const ENDING: Dimension = {
  name: 'session end',
  options: [{ label: 'result', patch: { session: { endOnSubmit: true, endAt: 'result' } } }],
};

const answer = (firstTry: boolean): Answer => ({
  model: 'm',
  profile: 'p',
  accepted: true,
  firstTry,
  stuck: false,
});

/** A trial whose one step was accepted at the first try in `firstTries` of its two rounds. */
const trial = (c: Candidate, firstTries: number): Trial => ({
  ...c,
  outcome: {
    solved: 1,
    answers: [answer(firstTries > 0), answer(firstTries > 1)],
    results: { pick: ['a', 'a'] },
  },
});

const score = (extra: Partial<TrialScore>): TrialScore => ({
  solved: 1,
  firstTry: 1,
  agreement: 1,
  rejected: 0,
  seconds: 10,
  inputTokens: 100,
  ...extra,
});

describe('applyPatch', () => {
  it("drops the profile's sampling for the server's defaults", () => {
    expect(applyPatch(BASE, { sampling: null }).sampling).toBeUndefined();
  });

  it('changes only what the option sets', () => {
    expect(applyPatch(BASE, { session: { endAt: 'result' } })).toEqual({
      ...BASE,
      session: { endAt: 'result' },
    });
  });
});

describe('dimensionsFor', () => {
  it('tunes only the prompt for a Copilot model: its sampling cannot be set', () => {
    expect(dimensionsFor({ local: false, notes: [] }).map((d) => d.name)).toEqual([
      'preamble',
      'directive',
    ]);
  });

  it("tries the model card's sampling for a local model when it is known", () => {
    const sampling = dimensionsFor({ local: true, notes: [], modelCard: { temperature: 0.7 } }).at(
      -1,
    )!;
    expect(sampling.options.map((o) => o.label)).toEqual([
      'server default',
      'model card',
      'greedy, seeded',
    ]);
  });
});

describe('agreement', () => {
  it('averages, per step, the rounds that agree with its most common result', () => {
    expect(agreement({ pick: ['x', 'x', 'y'], name: ['z', 'z'] })).toBeCloseTo((2 / 3 + 1) / 2);
  });
});

describe('compareTrials', () => {
  it('ranks right answers above everything else', () => {
    expect(compareTrials(score({ solved: 1, firstTry: 0.5 }), score({ solved: 0.5 }))).toBeLessThan(
      0,
    );
  });

  it('ranks accepted at the first try above agreement', () => {
    expect(
      compareTrials(score({ firstTry: 1, agreement: 0.5 }), score({ firstTry: 0.5 })),
    ).toBeLessThan(0);
  });

  it('ranks agreement above time', () => {
    expect(
      compareTrials(score({ agreement: 1, seconds: 90 }), score({ agreement: 0.5 })),
    ).toBeLessThan(0);
  });
});

describe('searchStep', () => {
  it('plays the starting profile first', () => {
    expect(searchStep(START, [PREAMBLE], []).next).toBe(START);
  });

  it('does not replay an option the profile already has', () => {
    const { next } = searchStep(START, [PREAMBLE], [trial(START, 2)]);
    expect(next?.label).toBe('start, preamble=symphony-only');
  });

  it('keeps the better option and moves on to the next setting', () => {
    const terse = {
      profile: applyPatch(BASE, PREAMBLE.options[1]!.patch),
      label: 'start, preamble=symphony-only',
    };
    const { next } = searchStep(START, [PREAMBLE, ENDING], [trial(START, 1), trial(terse, 2)]);
    expect(next?.profile).toEqual({
      ...terse.profile,
      session: { endOnSubmit: true, endAt: 'result' },
    });
  });

  it('keeps the profile it has when an option only ties it', () => {
    const terse = {
      profile: applyPatch(BASE, PREAMBLE.options[1]!.patch),
      label: 'start, preamble=symphony-only',
    };
    expect(searchStep(START, [PREAMBLE], [trial(START, 2), trial(terse, 2)])).toEqual({
      best: trial(START, 2),
    });
  });
});
