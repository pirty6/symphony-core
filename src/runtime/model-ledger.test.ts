import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QWEN3_PROFILE } from '../core/model-profiles.js';
import { startLedger, type RunningLedger } from './model-ledger.js';

const STREAMED = [
  'data: {"choices":[{"delta":{"reasoning_content":"O(n) loop."}}]}',
  'data: {"choices":[{"delta":{"content":"Use a table."},"finish_reason":"stop"}]}',
  'data: [DONE]',
  '',
].join('\n\n');

const root = mkdtempSync(join(tmpdir(), 'symphony-ledger-'));
const dir = join(root, 'ledger');
let model: Server;
let ledger: RunningLedger;
let received: Record<string, unknown> = {};

beforeAll(async () => {
  model = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    received = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}') as Record<string, unknown>;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(STREAMED);
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const { port } = model.address() as AddressInfo;
  ledger = await startLedger({
    upstream: `http://127.0.0.1:${port}`,
    dir,
    now: () => new Date('2026-12-05T01:00:00Z'),
  });
});

afterAll(async () => {
  await ledger.close();
  await new Promise((resolve) => model.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

const ask = (sampling: Record<string, number> = {}) =>
  fetch(`${ledger.url}/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret-key', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'Qwen/Qwen3-32B',
      messages: [{ role: 'user', content: 'make this faster' }],
      tools: [{ type: 'function', function: { name: 'edit_file', parameters: {} } }],
      stream: true,
      ...sampling,
    }),
  });

const lastExchange = () => JSON.parse(ledgerText().trim().split('\n').at(-1)!);

const ledgerText = () =>
  readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('');

describe('model ledger', () => {
  it('passes the streamed answer on unchanged', async () => {
    expect(await (await ask()).text()).toBe(STREAMED);
  });

  it('records what was sent and what came back, as one exchange', async () => {
    await (await ask()).text();
    const last = JSON.parse(ledgerText().trim().split('\n').at(-1)!);
    expect(last).toMatchObject({
      path: '/v1/chat/completions',
      status: 200,
      model: 'Qwen/Qwen3-32B',
      messages: [{ role: 'user', content: 'make this faster' }],
      tools: ['edit_file'],
      answer: { content: 'Use a table.', reasoning: 'O(n) loop.', finishReason: 'stop' },
    });
  });

  it('never writes the API key', async () => {
    await (await ask()).text();
    expect(ledgerText()).not.toContain('secret-key');
  });

  it("sends the model profile's sampling where the request set none", async () => {
    await (await ask()).text();
    expect(received).toMatchObject({ temperature: 0.6, top_p: 0.95, top_k: 20 });
  });

  it('keeps the sampling the request set itself', async () => {
    await (await ask({ temperature: 0.2 })).text();
    expect(received.temperature).toBe(0.2);
  });

  it('records the profile and only the sampling the ledger added', async () => {
    await (await ask({ temperature: 0.2 })).text();
    expect(lastExchange()).toMatchObject({ profile: 'qwen3', applied: { top_p: 0.95, top_k: 20 } });
  });

  it('records a model server that does not answer, and says so', async () => {
    const offline = await startLedger({ upstream: 'http://127.0.0.1:9', dir });
    const answer = await fetch(`${offline.url}/models`);
    await offline.close();
    expect(answer.status).toBe(502);
    expect(ledgerText()).toMatch(/"path":"\/v1\/models","ms":\d+,"status":502/);
  });

  it('keeps each request exactly as sent on, when asked, and never the key', async () => {
    const kept = join(root, 'kept');
    const keeping = await startLedger({
      upstream: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
      dir: kept,
      keepRequests: true,
    });
    await (
      await fetch(`${keeping.url}/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-key', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'Qwen/Qwen3-32B',
          messages: [],
          tools: [
            { type: 'function', function: { name: 'edit_file', parameters: { type: 'object' } } },
          ],
        }),
      })
    ).text();
    await keeping.close();
    const [file] = readdirSync(join(kept, 'requests'));
    const text = readFileSync(join(kept, 'requests', file!), 'utf8');
    expect([JSON.parse(text), text.includes('secret-key')]).toEqual([received, false]);
  });

  it("sends the profile's chat-template options where the request set none, and records them", async () => {
    const thinkingOff = { ...QWEN3_PROFILE, template: { enable_thinking: false } };
    const shaping = await startLedger({
      upstream: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
      dir: join(root, 'template'),
      profiles: [thinkingOff],
    });
    await (
      await fetch(`${shaping.url}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'Qwen/Qwen3-32B',
          messages: [],
          chat_template_kwargs: { keep: 1 },
        }),
      })
    ).text();
    await shaping.close();
    expect(received.chat_template_kwargs).toEqual({ keep: 1, enable_thinking: false });
  });
});
