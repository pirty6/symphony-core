import { describe, expect, it } from 'vitest';
import type { LedgerAnswer } from './ledger.js';
import {
  filler,
  judgeContext,
  fingerprint,
  judgePrefixCache,
  judgeReasoning,
  judgeRepeats,
  judgeToolCall,
  needleRound,
} from './server-checks.js';

const said = (extra: Partial<LedgerAnswer>): LedgerAnswer => ({
  content: '',
  reasoning: '',
  toolCalls: [],
  finishReason: 'stop',
  ...extra,
});

describe('judgeToolCall', () => {
  it('passes a real call with arguments that parse', () => {
    const answer = said({ toolCalls: [{ name: 'submit_result', arguments: '{"word":"ready"}' }] });
    expect(judgeToolCall(answer).ok).toBe(true);
  });

  it('names the server setting and the prompt note when the call comes back as text', () => {
    const check = judgeToolCall(
      said({ content: '<tool_call>{"name":"submit_result"}</tool_call>' }),
    );
    expect([
      check.ok,
      check.needs?.startsWith('--enable-auto-tool-choice'),
      check.note?.startsWith('Act only'),
    ]).toEqual([false, true, true]);
  });
});

describe('judgeReasoning', () => {
  it('asks for a reasoning parser when the thinking comes inside the answer', () => {
    expect(judgeReasoning(said({ content: '<think>hm</think>ready' })).needs).toMatch(
      /^--reasoning-parser/,
    );
  });
});

describe('judgeContext', () => {
  it('asks for a longer context than a step prompt needs', () => {
    expect(judgeContext(8192).needs).toMatch(/^--max-model-len 32768/);
  });
});

const promptOf = (r: Record<string, unknown>) => (r.messages as { content: string }[])[0]!.content;

describe('needleRound', () => {
  it('shares half the warm prefix with the partial prompt and none with the control', () => {
    const round = needleRound('m', 0);
    expect([
      promptOf(round.partial).startsWith(filler(10, 150)),
      promptOf(round.cold).startsWith(filler(10, 1)),
    ]).toEqual([true, false]);
  });
});

describe('judgePrefixCache', () => {
  const answer = (content: string) => said({ content });

  it('blames the cache when only the prompt resumed from it loses the code word', () => {
    const check = judgePrefixCache([
      { word: 'marigold', cold: answer('marigold'), partial: answer('Line 3: the red otter') },
    ]);
    expect([check.ok, check.needs?.startsWith('--no-enable-prefix-caching')]).toEqual([
      false,
      true,
    ]);
  });

  it('passes when every prompt is read intact', () => {
    expect(
      judgePrefixCache([
        { word: 'marigold', cold: answer('Marigold'), partial: answer('marigold') },
      ]).ok,
    ).toBe(true);
  });

  it('blames nothing when the model misses the word with nothing cached', () => {
    const check = judgePrefixCache([
      { word: 'marigold', cold: answer('ok'), partial: answer('ok') },
    ]);
    expect([check.ok, check.detail.startsWith('inconclusive')]).toEqual([true, true]);
  });
});

describe('fingerprint', () => {
  it('reads two calls that differ only in key order and spacing as the same', () => {
    const a = said({ toolCalls: [{ name: 'submit_result', arguments: '{"word":"ready","n":1}' }] });
    const b = said({
      toolCalls: [{ name: 'submit_result', arguments: '{ "n": 1, "word": "ready" }' }],
    });
    expect(fingerprint(a)).toBe(fingerprint(b));
  });
});

describe('judgeRepeats', () => {
  const call = (word: string) =>
    said({ toolCalls: [{ name: 'submit_result', arguments: JSON.stringify({ word }) }] });

  it('passes when every repeat of the request gets the same answer', () => {
    expect(judgeRepeats([call('ready'), call('ready'), call('ready')]).detail).toBe(
      '3 of 3 identical',
    );
  });

  it('counts the different answers when the repeats disagree', () => {
    const check = judgeRepeats([call('ready'), call('Ready'), call('ready')]);
    expect([check.ok, check.detail.startsWith('2 different answers to 3')]).toEqual([false, true]);
  });
});
