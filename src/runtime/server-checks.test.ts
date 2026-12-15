import { describe, expect, it } from 'vitest';
import { checkServer } from './server-checks.js';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** A healthy server: real tool calls, the code word read back from whatever prompt holds it. */
const healthy: typeof fetch = async (url, init) => {
  if (String(url).endsWith('/models')) return json({ data: [{ id: 'm', max_model_len: 40960 }] });
  const sent = JSON.parse(String(init?.body)) as {
    tools?: unknown;
    messages: { content: string }[];
  };
  const word = /The code word is (\w+)\./.exec(sent.messages.at(-1)!.content)?.[1] ?? 'ok';
  const message = sent.tools
    ? {
        content: '',
        tool_calls: [{ function: { name: 'submit_result', arguments: '{"word":"ready"}' } }],
      }
    : { content: word };
  return json({ choices: [{ message, finish_reason: 'stop' }] });
};

describe('checkServer', () => {
  it('passes every check on a healthy server', async () => {
    const checks = await checkServer({ url: 'http://x/v1', model: 'm', fetch: healthy });
    expect(checks.map((c) => [c.name, c.ok])).toEqual([
      ['context', true],
      ['tool calls', true],
      ['reasoning', true],
      ['same answer', true],
      ['prefix cache', true],
    ]);
  });
});
