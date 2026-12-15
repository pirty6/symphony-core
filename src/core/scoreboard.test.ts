import { describe, expect, it } from 'vitest';
import { answersIn, describeScoreboard, scoreboard as scoreboardOf } from './scoreboard.js';
import type { AiTranscript, Performance, PerformedStep } from './types.js';

const said = (profile: string, extra: Partial<AiTranscript> = {}): AiTranscript => ({
  provider: 'copilot',
  model: 'Qwen/Qwen3-32B',
  profile,
  prompt: 'Make fib faster.',
  output: '',
  toolCalls: [],
  ...extra,
});

const step = (extra: Partial<PerformedStep>): PerformedStep => ({
  step: 1,
  nodeId: 'designBench',
  kind: 'agent',
  moveKey: 'k',
  stateHashBefore: 'a',
  stateHashAfter: 'b',
  changes: [],
  ...extra,
});

const rejected = (transcript: AiTranscript) => ({ errors: ['no result'], transcript });

const run = (...steps: PerformedStep[]): Pick<Performance, 'steps' | 'pending'> => ({ steps });

const scoreboard = (runs: readonly Pick<Performance, 'steps' | 'pending'>[]) =>
  scoreboardOf(runs.flatMap(answersIn));

describe('scoreboard', () => {
  it('counts an answer accepted at the first try', () => {
    const [score] = scoreboard([run(step({ transcript: said('qwen3') }))]);
    expect(score).toMatchObject({ answers: 1, accepted: 1, firstTry: 1, rejected: 0, stuck: 0 });
  });

  it('counts the answers rejected before the one accepted, which is then not a first try', () => {
    const retried = step({ attempts: [rejected(said('qwen3'))], transcript: said('qwen3') });
    const [score] = scoreboard([run(retried)]);
    expect(score).toMatchObject({ answers: 2, accepted: 1, firstTry: 0, rejected: 1 });
  });

  it('keeps each model and profile apart', () => {
    const scores = scoreboard([
      run(step({ transcript: said('qwen3') }), step({ transcript: said('qwen3:brief') })),
      run(step({ transcript: said('default', { model: 'claude-sonnet-5' }) })),
    ]);
    expect(scores.map((s) => `${s.model} ${s.profile}`).toSorted()).toEqual([
      'Qwen/Qwen3-32B qwen3',
      'Qwen/Qwen3-32B qwen3:brief',
      'claude-sonnet-5 default',
    ]);
  });

  it('charges a stuck step to the model whose answer was rejected last', () => {
    const stuck = step({
      attempts: [rejected(said('qwen3')), rejected(said('default', { model: 'claude-sonnet-5' }))],
      recoveries: [{ action: 'retry', complexity: 3 }],
      transcript: said('default', { model: 'claude-sonnet-5' }),
    });
    expect(scoreboard([run(stuck)]).map((s) => [s.model, s.stuck])).toEqual([
      ['claude-sonnet-5', 1],
      ['Qwen/Qwen3-32B', 0],
    ]);
  });

  it('counts the rejected attempts of a run saved mid-step', () => {
    const halted = {
      steps: [],
      pending: { nodeId: 'designBench', step: 1, attempts: [rejected(said('qwen3'))] },
    };
    expect(scoreboard([halted])).toMatchObject([{ answers: 1, accepted: 0, rejected: 1 }]);
  });

  it('leaves out answers replayed from a recorded run: no model played them', () => {
    expect(
      scoreboard([run(step({ transcript: said('qwen3', { fromRepertoire: 'run.json' }) }))]),
    ).toEqual([]);
  });

  it('averages what each answer was sent, its input tokens and its time', () => {
    const timed = (prompt: string, inputTokens: number, completedAt: string) =>
      said('qwen3', {
        prompt,
        usage: { calls: 1, inputTokens, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 },
        startedAt: '2026-12-05T01:00:00.000Z',
        completedAt,
      });
    const [score] = scoreboard([
      run(
        step({ transcript: timed('ab', 100, '2026-12-05T01:00:02.000Z') }),
        step({ transcript: timed('abcd', 300, '2026-12-05T01:00:03.000Z') }),
      ),
    ]);
    expect(score).toMatchObject({ avgPromptChars: 3, avgInputTokens: 200, avgSeconds: 2.5 });
  });
});

describe('describeScoreboard', () => {
  it('lines each model and profile up under the columns', () => {
    const text = describeScoreboard([
      {
        model: 'Qwen/Qwen3-32B',
        profile: 'qwen3',
        answers: 4,
        accepted: 2,
        firstTry: 1,
        rejected: 2,
        stuck: 1,
        avgPromptChars: 1200,
        avgSeconds: 41.5,
      },
    ]);
    expect(text.split('\n')).toEqual([
      'model           profile  answers  accepted  first try  rejected  stuck  prompt chars  input tokens  seconds',
      'Qwen/Qwen3-32B  qwen3    4        2         1 (50%)    2 (50%)   1      1200          -             41.5',
    ]);
  });
});
