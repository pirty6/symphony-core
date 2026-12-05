import { describe, expect, it } from 'vitest';
import { calibrate, CALIBRATION_ANSWERS } from '../eval/calibration.js';
import { compileScore } from './compile.js';
import { advance, createEngine, toPerformance } from './engine.js';
import { NOT_REACHED, outcomeOf, type PlayedRound } from './trial-outcome.js';
import type { AgentResolution } from './types.js';

const score = compileScore(calibrate, { goal: 'g', generatedAt: 't' });

const answer = (updates: Record<string, unknown>): Omit<AgentResolution, 'pauseId'> => ({
  kind: 'agent',
  result: {
    updates,
    verdict: { outcome: 'applied', confidence: 1, shouldTerminate: false, reason: 'done' },
  },
  transcript: {
    provider: 'local',
    model: 'm',
    profile: 'p',
    prompt: 'x',
    output: '',
    toolCalls: [],
  },
  at: 't',
});

/** One round of the calibration task, its bug located at this line. */
const round = (bugLine: number, pass = true): PlayedRound => {
  const { bugFunction, slowRequests, changedLine } = CALIBRATION_ANSWERS;
  const end = [
    answer({ bugFunction, bugLine }),
    answer({ slowRequests: [...slowRequests] }),
    answer({ changedLine }),
  ].reduce(
    (r, a) => advance(score, r.state, { ...a, pauseId: r.state.pause!.pauseId }),
    createEngine(score, { startedAt: 't' }),
  );
  return {
    pass,
    measures: { outOfScope: 0, lensFindings: 2 },
    recordChars: 100,
    run: { score, performance: toPerformance(end.state) },
  };
};

describe('outcomeOf', () => {
  it("keeps each step's result per round, so a step that changed its answer shows", () => {
    const { results } = outcomeOf([round(4), round(5)]);
    expect([new Set(results.locate).size, new Set(results.classify).size]).toEqual([2, 1]);
  });

  it('finds that recorded runs replay exactly', () => {
    expect(outcomeOf([round(4), round(4)]).replayed).toBe(1);
  });

  it("averages the rounds solved and the check's measures", () => {
    expect(outcomeOf([round(4), round(5, false)])).toMatchObject({
      solved: 0.5,
      lensFindings: 2,
      recordChars: 100,
    });
  });

  it('marks every step not reached in a round that saved no run', () => {
    const { results } = outcomeOf([round(4), { pass: false }]);
    expect(results.locate?.[1]).toBe(NOT_REACHED);
  });
});
