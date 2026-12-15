/**
 * The model ledger: a proxy between Symphony and a model server (SYMPHONY_MODEL_URL points
 * at it) that forwards every request byte for byte, the streamed answer as it arrives, and
 * writes each exchange to a JSONL file: what was sent (the messages, the tools offered) and
 * what came back (text, reasoning, tool calls, tokens), with its status and time. The API key
 * goes upstream and never into the ledger. The files hold your prompts, so only you can read them.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { answerFrom, type Exchange } from '../core/ledger.js';
import { profileFor, type ModelProfile } from '../core/model-profiles.js';

/** One exchange, as the ledger writes it. */
export type LedgerEntry = Exchange;

export interface LedgerOptions {
  /** The model server, e.g. http://198.168.20.25:8000 (paths are kept as sent). */
  readonly upstream: string;
  readonly dir: string;
  readonly port?: number;
  readonly host?: string;
  readonly now?: () => Date;
  /** A profile named outright for every request (SYMPHONY_MODEL_PROFILE), as the provider has it. */
  readonly modelProfile?: string;
  /** The profiles to resolve from (default: the built-in ones). */
  readonly profiles?: readonly ModelProfile[];
  /**
   * Also keep each request exactly as sent on (full tool definitions included), one file per
   * exchange under `requests/`, so a step can be replayed byte for byte. The API key travels in a
   * header, never in the body, so it is not kept.
   */
  readonly keepRequests?: boolean;
}

interface Shaped {
  /** The body to send on: the request with the profile's sampling where it set none. */
  readonly body: Buffer;
  readonly profile?: string;
  readonly applied?: Record<string, number | boolean | string>;
}

/**
 * The request as the model's profile wants it: its sampling added where the request set none
 * (a value the request sets is kept). A body that is not a JSON object passes as it is.
 */
function shape(body: Buffer, opts: LedgerOptions): Shaped {
  let request: Record<string, unknown>;
  try {
    request = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
  } catch {
    return { body };
  }
  if (!request || typeof request !== 'object' || typeof request.model !== 'string') return { body };
  const { profile, tag } = profileFor(
    {
      model: request.model,
      local: true,
      ...(opts.modelProfile ? { forced: opts.modelProfile } : {}),
    },
    opts.profiles,
  );
  const sampling = Object.fromEntries(
    Object.entries(profile.sampling ?? {}).filter(
      ([k, v]) => v !== undefined && request[k] === undefined,
    ),
  ) as Record<string, number>;
  const kwargs = (request.chat_template_kwargs ?? {}) as Record<string, unknown>;
  const template = Object.fromEntries(
    Object.entries(profile.template ?? {}).filter(([k]) => kwargs[k] === undefined),
  );
  const applied = {
    ...sampling,
    ...Object.fromEntries(
      Object.entries(template).map(([k, v]) => [`chat_template_kwargs.${k}`, v]),
    ),
  };
  if (Object.keys(applied).length === 0) return { body, profile: tag };
  const shaped = {
    ...request,
    ...sampling,
    ...(Object.keys(template).length > 0
      ? { chat_template_kwargs: { ...kwargs, ...template } }
      : {}),
  };
  return { body: Buffer.from(JSON.stringify(shaped)), profile: tag, applied };
}

export interface RunningLedger {
  /** What SYMPHONY_MODEL_URL points at: the ledger's own address, with /v1. */
  readonly url: string;
  readonly close: () => Promise<void>;
}

const MAX_BODY_LOGGED = 4096;
/** Headers that describe one hop, not the request: never passed on. */
const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive']);

const readAll = async (req: IncomingMessage): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
};

function forwardHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  Object.entries(req.headers).forEach(([name, value]) => {
    if (!HOP.has(name) && value !== undefined)
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  });
  return headers;
}

/** What was sent, for the ledger: the model, the messages, the names of the tools. */
function sentOf(body: Buffer): Pick<LedgerEntry, 'model' | 'messages' | 'tools'> {
  try {
    const sent = JSON.parse(body.toString('utf8')) as {
      model?: string;
      messages?: LedgerEntry['messages'];
      tools?: { function?: { name?: string } }[];
    };
    return {
      ...(sent.model ? { model: sent.model } : {}),
      ...(sent.messages ? { messages: sent.messages } : {}),
      ...(sent.tools ? { tools: sent.tools.map((t) => t.function?.name ?? '?') } : {}),
    };
  } catch {
    return {};
  }
}

const receivedOf = (text: string): Pick<LedgerEntry, 'answer' | 'body'> => {
  const answer = answerFrom(text);
  return answer ? { answer } : { body: text.slice(0, MAX_BODY_LOGGED) };
};

/** Send the upstream answer on as it arrives, and keep it for the ledger. */
async function relay(upstream: Response, res: ServerResponse): Promise<string> {
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!HOP.has(name) && name !== 'content-encoding') headers[name] = value;
  });
  res.writeHead(upstream.status, headers);
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of upstream.body ?? []) {
    res.write(chunk);
    text += decoder.decode(chunk as Uint8Array, { stream: true });
  }
  res.end();
  return text + decoder.decode();
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const warn = (message: string): void => {
  process.stderr.write(`model ledger: ${message}\n`);
};

/** Answer with plain text, unless the answer has already begun or ended. */
export function replyText(res: ServerResponse, status: number, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(message);
}

export async function startLedger(opts: LedgerOptions): Promise<RunningLedger> {
  await mkdir(opts.dir, { recursive: true, mode: 0o700 });
  const now = opts.now ?? (() => new Date());
  const upstream = opts.upstream.replace(/\/+$/, '');
  let next = 0;

  /** Best effort: a ledger that cannot be written never changes what the client gets. */
  const record = async (entry: LedgerEntry): Promise<void> => {
    try {
      await appendFile(
        join(opts.dir, `${entry.at.slice(0, 10)}.jsonl`),
        `${JSON.stringify(entry)}\n`,
        { mode: 0o600 },
      );
    } catch (error) {
      warn(`could not write exchange ${entry.id}: ${messageOf(error)}`);
    }
  };

  const keep = async (at: string, id: number, body: Buffer) => {
    if (!opts.keepRequests || body.length === 0) return;
    await mkdir(join(opts.dir, 'requests'), { recursive: true, mode: 0o700 });
    await writeFile(join(opts.dir, 'requests', `${at.slice(0, 10)}-${id}.json`), body, {
      mode: 0o600,
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const started = now();
    const id = ++next;
    let shaped: Shaped;
    try {
      shaped = shape(await readAll(req), opts);
    } catch (error) {
      warn(`could not read request ${id}: ${messageOf(error)}`);
      res.destroy();
      return;
    }
    const body = shaped.body;
    try {
      await keep(started.toISOString(), id, body);
    } catch (error) {
      replyText(res, 500, `model ledger: could not keep the request: ${messageOf(error)}`);
      return;
    }
    const base = {
      id,
      at: started.toISOString(),
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      ...(shaped.profile ? { profile: shaped.profile } : {}),
      ...(shaped.applied ? { applied: shaped.applied } : {}),
    };
    try {
      const answer = await fetch(`${upstream}${base.path}`, {
        method: base.method,
        headers: forwardHeaders(req),
        ...(body.length > 0 ? { body } : {}),
      });
      const text = await relay(answer, res);
      const ms = now().getTime() - started.getTime();
      await record({
        ...base,
        ms,
        status: answer.status,
        ...sentOf(body),
        ...receivedOf(text),
      });
    } catch (e) {
      const ms = now().getTime() - started.getTime();
      await record({
        ...base,
        ms,
        status: 502,
        ...sentOf(body),
        body: messageOf(e),
      });
      replyText(res, 502, `model ledger: the model server did not answer: ${messageOf(e)}`);
    }
  };

  const server: Server = createServer((req, res) => {
    req.on('error', (error) => warn(`request failed: ${messageOf(error)}`));
    res.on('error', (error) => warn(`response failed: ${messageOf(error)}`));
    handle(req, res).catch((error: unknown) => {
      warn(`could not handle a request: ${messageOf(error)}`);
      replyText(res, 500, 'model ledger: could not handle the request');
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve),
  );
  const { address, port } = server.address() as AddressInfo;
  return {
    url: `http://${address}:${port}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
