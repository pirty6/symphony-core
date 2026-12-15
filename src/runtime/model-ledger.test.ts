import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, ServerResponse, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { QWEN3_PROFILE } from '../core/model-profiles.js';
import { replyText, startLedger, type RunningLedger } from './model-ledger.js';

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
    headers: {
      authorization: 'Bearer secret-key',
      'content-type': 'application/json',
    },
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

const post = (url: string) => fetch(`${url}/chat/completions`, { method: 'POST', body: '{}' });

const captureResponsesOn = (port: number) => {
  const original = ServerResponse.prototype.writeHead;
  const responses: ServerResponse[] = [];
  const spy = vi.spyOn(ServerResponse.prototype, 'writeHead').mockImplementation(function (
    this: ServerResponse,
    ...args: unknown[]
  ) {
    if (this.socket?.localPort === port) responses.push(this);
    return (original as (...a: unknown[]) => ServerResponse).apply(this, args);
  });
  return {
    restore: () => spy.mockRestore(),
    failResponses: (error: Error) => responses.forEach((res) => res.emit('error', error)),
  };
};

const fakeResponse = (state: Partial<ServerResponse>) => {
  const writeHead = vi.fn();
  const end = vi.fn();
  return {
    res: { writeHead, end, ...state } as unknown as ServerResponse,
    writeHead,
    end,
  };
};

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
      answer: {
        content: 'Use a table.',
        reasoning: 'O(n) loop.',
        finishReason: 'stop',
      },
    });
  });

  it('never writes the API key', async () => {
    await (await ask()).text();
    expect(ledgerText()).not.toContain('secret-key');
  });

  it("sends the model profile's sampling where the request set none", async () => {
    await (await ask()).text();
    expect(received).toMatchObject({
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
    });
  });

  it('keeps the sampling the request set itself', async () => {
    await (await ask({ temperature: 0.2 })).text();
    expect(received.temperature).toBe(0.2);
  });

  it('records the profile and only the sampling the ledger added', async () => {
    await (await ask({ temperature: 0.2 })).text();
    expect(lastExchange()).toMatchObject({
      profile: 'qwen3',
      applied: { top_p: 0.95, top_k: 20 },
    });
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
        headers: {
          authorization: 'Bearer secret-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'Qwen/Qwen3-32B',
          messages: [],
          tools: [
            {
              type: 'function',
              function: { name: 'edit_file', parameters: { type: 'object' } },
            },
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
    const thinkingOff = {
      ...QWEN3_PROFILE,
      template: { enable_thinking: false },
    };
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
    expect(received.chat_template_kwargs).toEqual({
      keep: 1,
      enable_thinking: false,
    });
  });

  describe('when something around the exchange fails', () => {
    const modelUrl = () => `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
    const startIn = (folder: string, extra: Record<string, unknown> = {}) =>
      startLedger({
        upstream: modelUrl(),
        dir: folder,
        now: () => new Date('2026-12-05T01:00:00Z'),
        ...extra,
      });

    it('answers 500 and stays up when the request cannot be kept', async () => {
      const folder = join(root, 'unkeepable');
      mkdirSync(folder);
      writeFileSync(join(folder, 'requests'), 'a file where the folder should be');
      const keeping = await startIn(folder, { keepRequests: true });

      const failed = await post(keeping.url);
      const failedText = await failed.text();
      const next = await post(keeping.url);
      await next.text();
      await keeping.close();

      expect([failed.status, failedText, next.status]).toEqual([
        500,
        expect.stringContaining('could not keep the request'),
        500,
      ]);
    });

    it('still relays the answer and stays up when the ledger file cannot be written', async () => {
      const folder = join(root, 'unwritable');
      mkdirSync(join(folder, '2026-12-05.jsonl'), { recursive: true });
      const failing = await startIn(folder);

      const first = await post(failing.url);
      const firstText = await first.text();
      const second = await post(failing.url);
      const secondText = await second.text();
      await failing.close();

      expect([first.status, firstText, second.status, secondText]).toEqual([
        200,
        STREAMED,
        200,
        STREAMED,
      ]);
    });

    it('stays up when a client hangs up mid-request', async () => {
      const hangingUp = await startIn(join(root, 'hangup'));
      const { port } = new URL(hangingUp.url);
      const socket = connect(Number(port), '127.0.0.1');
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      const closed = new Promise<void>((resolve) => socket.once('close', resolve));
      socket.write(
        'POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\ncontent-length: 1000\r\n\r\n{',
      );
      socket.destroy();
      await closed;

      const next = await post(hangingUp.url);
      await next.text();
      await hangingUp.close();

      expect(next.status).toBe(200);
    });

    it('stays up and reports it when the response to a client fails', async () => {
      const failing = await startIn(join(root, 'response-error'));
      const ledgerPort = Number(new URL(failing.url).port);
      const capture = captureResponsesOn(ledgerPort);
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await (await post(failing.url)).text();
      capture.restore();

      capture.failResponses(new Error('socket reset'));
      const next = await post(failing.url);
      await next.text();
      const reported = stderr.mock.calls.map(([line]) => String(line)).join('');
      stderr.mockRestore();
      await failing.close();

      expect([next.status, reported]).toEqual([
        200,
        expect.stringContaining('response failed: socket reset'),
      ]);
    });
  });

  describe('replying after the answer has begun or ended', () => {
    it('writes nothing to a response that has already ended', () => {
      const { res, writeHead, end } = fakeResponse({
        writableEnded: true,
        headersSent: true,
      });
      replyText(res, 502, 'late');
      expect([writeHead, end].map((write) => write.mock.calls.length)).toEqual([0, 0]);
    });

    it('writes nothing to a response that was destroyed', () => {
      const { res, writeHead, end } = fakeResponse({ destroyed: true });
      replyText(res, 502, 'late');
      expect([writeHead, end].map((write) => write.mock.calls.length)).toEqual([0, 0]);
    });

    it('ends a response whose head is already sent without a second head', () => {
      const { res, writeHead, end } = fakeResponse({ headersSent: true });
      replyText(res, 502, 'cut short');
      expect([writeHead.mock.calls.length, end.mock.calls]).toEqual([0, [['cut short']]]);
    });
  });
});
