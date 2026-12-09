import { describe, expect, it } from 'vitest';
import type { ModelProfile } from './model-profiles.js';
import type { Answer } from './scoreboard.js';
import {
  agreement,
  applyPatch,
  dimensionsFor,
  cannotMatch,
  exactly,
  improves,
  noiseBetween,
  pooled,
  searchStep,
  serverNotesFor,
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
    rounds: 2,
    solved: 1,
    answers: [answer(firstTries > 0), answer(firstTries > 1)],
    results: { pick: ['a', 'a'] },
    replayed: 1,
    outOfScope: 0,
    lensFindings: 0,
    recordChars: 1000,
  },
});

const score = (extra: Partial<TrialScore>): TrialScore => ({
  solved: 1,
  agreement: 1,
  firstTry: 1,
  replayed: 1,
  outOfScope: 0,
  lensFindings: 0,
  seconds: 60,
  inputTokens: 10_000,
  recordChars: 50_000,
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

describe('cannotMatch', () => {
  const firstRound = (solved: number, outOfScope = 0) => ({
    ...trial(START, 2).outcome,
    rounds: 1,
    solved,
    outOfScope,
  });

  it('gives up on a candidate whose wrong round means it cannot solve as many', () => {
    expect(cannotMatch(firstRound(0), 2, score({ solved: 1 }))).toBe(true);
  });

  it('plays on when its remaining rounds could still tie', () => {
    expect(cannotMatch(firstRound(0), 2, score({ solved: 0.5 }))).toBe(false);
  });

  it('gives up on a candidate whose edit left its scope where the incumbent stayed in it', () => {
    expect(cannotMatch(firstRound(1, 1), 2, score({ outOfScope: 0 }))).toBe(true);
  });
});

describe('pooled', () => {
  it('weighs each play of the same candidate by its rounds', () => {
    const once = { ...trial(START, 2).outcome, rounds: 1, solved: 0, recordChars: 100 };
    const twice = { ...trial(START, 2).outcome, rounds: 3, solved: 1, recordChars: 300 };
    expect(pooled(once, twice)).toMatchObject({ rounds: 4, solved: 0.75, recordChars: 250 });
  });
});

describe('noiseBetween', () => {
  it('is how far apart the same profile played twice came out, per noisy measure', () => {
    expect(noiseBetween(score({ seconds: 91 }), score({ seconds: 51 })).seconds).toBeCloseTo(
      91 / 51,
    );
  });
});

describe('improves', () => {
  it('does not count a speed-up within the measured noise as better', () => {
    const noise = noiseBetween(score({ seconds: 91 }), score({ seconds: 51 }));
    expect(improves(score({ seconds: 51 }), score({ seconds: 91 }), noise)).toBe(false);
  });

  it('takes an option better in one pillar and no worse in any', () => {
    expect(improves(score({ agreement: 1 }), score({ agreement: 0.5 }))).toBe(true);
  });

  it('refuses a much faster option that gets a round wrong', () => {
    expect(improves(score({ solved: 0.5, seconds: 10 }), score({ seconds: 60 }))).toBe(false);
  });

  it('refuses a more accurate option whose edits leave their scope', () => {
    expect(improves(score({ agreement: 1, outOfScope: 1 }), score({ agreement: 0.5 }))).toBe(false);
  });

  it('does not count a slowdown within the slack as worse', () => {
    expect(
      improves(score({ agreement: 1, seconds: 80 }), score({ agreement: 0.5, seconds: 60 })),
    ).toBe(true);
  });

  it('does not count a speed-up within the slack as better', () => {
    expect(improves(score({ seconds: 50 }), score({ seconds: 60 }))).toBe(false);
  });

  it('refuses an option that costs measurably more tokens', () => {
    expect(improves(score({ agreement: 1, inputTokens: 20_000 }), score({ agreement: 0.5 }))).toBe(
      false,
    );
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

  it('does not replay a default spelled out after another one', () => {
    const bare = { profile: { ...BASE, prompt: {} }, label: 'bare' };
    const DIRECTIVE: Dimension = {
      name: 'directive',
      options: [
        { label: 'full', patch: { prompt: { directive: 'full' } } },
        { label: 'brief', patch: { prompt: { directive: 'brief' } } },
      ],
    };
    expect(searchStep(bare, [DIRECTIVE], [trial(bare, 2)]).next?.label).toBe(
      'bare, directive=brief',
    );
  });

  it('does not replay an option that only spells out a default', () => {
    const bare = { profile: { ...BASE, prompt: {} }, label: 'bare' };
    expect(searchStep(bare, [PREAMBLE], [trial(bare, 2)]).next?.label).toBe(
      'bare, preamble=symphony-only',
    );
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

describe('serverNotesFor', () => {
  const qwen3 = { ...BASE, matches: '^Qwen/Qwen3', server: ['--tool-call-parser hermes'] };

  it("does not give a newer model its family's server flags", () => {
    expect(serverNotesFor(qwen3, 'Qwen/Qwen3.8-27B', [])).toEqual([]);
  });

  it('keeps the notes of a profile made for this very model, and adds what the checks found', () => {
    const own = { ...qwen3, matches: exactly('Qwen/Qwen3.8-27B') };
    expect(serverNotesFor(own, 'Qwen/Qwen3.8-27B', ['--max-model-len 32768'])).toEqual([
      '--tool-call-parser hermes',
      '--max-model-len 32768',
    ]);
  });
});
