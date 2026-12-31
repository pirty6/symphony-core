import { describe, expect, it } from 'vitest';
import { answerFrom, describeExchange } from './ledger.js';

const sse = (...chunks: readonly unknown[]) =>
  [...chunks.map((c) => `data: ${JSON.stringify(c)}`), 'data: [DONE]', ''].join('\n\n');

describe('answerFrom', () => {
  it('joins a streamed answer and its reasoning in the order the pieces came', () => {
    const body = sse(
      { choices: [{ delta: { reasoning_content: 'The loop ' } }] },
      { choices: [{ delta: { reasoning_content: 'is O(n).' } }] },
      { choices: [{ delta: { content: 'Use a ' } }] },
      { choices: [{ delta: { content: 'table.' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 812, completion_tokens: 40 } },
    );
    expect(answerFrom(body)).toEqual({
      content: 'Use a table.',
      reasoning: 'The loop is O(n).',
      toolCalls: [],
      finishReason: 'stop',
      usage: { prompt_tokens: 812, completion_tokens: 40 },
    });
  });

  it('joins a tool call streamed in pieces', () => {
    const body = sse(
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { name: 'edit_file', arguments: '{"path":' } }],
            },
          },
        ],
      },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"fib.c"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    );
    expect(answerFrom(body)?.toolCalls).toEqual([
      { name: 'edit_file', arguments: '{"path":"fib.c"}' },
    ]);
  });

  it('reads an answer that came whole', () => {
    const body = JSON.stringify({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    });
    expect(answerFrom(body)?.content).toBe('ok');
  });

  it('is undefined for a body that is not an answer (an error, a model list)', () => {
    expect(answerFrom('{"error":{"message":"Authentication Error"}}')).toBeUndefined();
  });
});

describe('describeExchange', () => {
  it('shows what was sent and what came back, with its time and tokens', () => {
    const text = describeExchange({
      id: 3,
      at: '2026-12-05T01:00:00.000Z',
      ms: 2140,
      method: 'POST',
      path: '/v1/chat/completions',
      status: 200,
      model: 'Qwen/Qwen3-32B',
      messages: [
        { role: 'system', content: 'You plan profiles.' },
        { role: 'user', content: 'make this faster' },
      ],
      tools: ['view', 'grep'],
      answer: {
        content: '',
        reasoning: 'Profile first.',
        toolCalls: [{ name: 'view', arguments: '{"path":"fib.c"}' }],
        finishReason: 'tool_calls',
        usage: { prompt_tokens: 812, completion_tokens: 40 },
      },
    });
    expect(text).toBe(
      [
        '#3 2026-12-05T01:00:00.000Z · POST /v1/chat/completions · 200 · 2140 ms · Qwen/Qwen3-32B · 812 in / 40 out',
        '  sent 2 messages; the last:',
        '  → user: make this faster',
        '  tools offered: 2 (view, grep)',
        '  ← reasoning: Profile first.',
        '  ← tool call: view({"path":"fib.c"})',
        '  ← finish: tool_calls',
      ].join('\n'),
    );
  });

  it('names the profile and the sampling the ledger added', () => {
    const text = describeExchange({
      id: 4,
      at: '2026-12-05T01:00:00.000Z',
      ms: 90,
      method: 'POST',
      path: '/v1/chat/completions',
      status: 200,
      model: 'Qwen/Qwen3-32B',
      profile: 'qwen3:brief',
      applied: { temperature: 0.6, top_k: 20 },
    });
    expect(text.split('\n').slice(0, 2)).toEqual([
      '#4 2026-12-05T01:00:00.000Z · POST /v1/chat/completions · 200 · 90 ms · Qwen/Qwen3-32B · profile qwen3:brief',
      '  applied by the ledger: temperature 0.6, top_k 20',
    ]);
  });
});
