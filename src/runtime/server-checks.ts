/**
 * Runs the server checks (core/server-checks) against an OpenAI-compatible model server, one
 * request at a time so they do not share a batch. Point it at the model ledger to keep a record
 * of every request it sent.
 */
import { answerFrom, type LedgerAnswer } from '../core/ledger.js';
import {
  judgeContext,
  judgePrefixCache,
  judgeReasoning,
  judgeRepeats,
  judgeToolCall,
  needleRound,
  NEEDLE_WORDS,
  repeatRequest,
  REPEATS,
  toolRequest,
  type ChatRequest,
  type NeedleAnswers,
  type ServerCheck,
} from '../core/server-checks.js';

export interface ServerTarget {
  /** The server's OpenAI-compatible base URL, e.g. http://127.0.0.1:8100/v1. */
  readonly url: string;
  readonly model: string;
  readonly key?: string;
  readonly fetch?: typeof fetch;
}

const headers = (key: string | undefined) => ({
  'content-type': 'application/json',
  ...(key ? { authorization: `Bearer ${key}` } : {}),
});

async function chat(t: ServerTarget, request: ChatRequest): Promise<LedgerAnswer | undefined> {
  const answer = await (t.fetch ?? fetch)(`${t.url}/chat/completions`, {
    method: 'POST',
    headers: headers(t.key),
    body: JSON.stringify(request),
  });
  return answer.ok ? answerFrom(await answer.text()) : undefined;
}

async function contextLength(t: ServerTarget): Promise<number | undefined> {
  const answer = await (t.fetch ?? fetch)(`${t.url}/models`, { headers: headers(t.key) });
  const list = answer.ok
    ? ((await answer.json()) as { data?: { id?: string; max_model_len?: number }[] })
    : {};
  return list.data?.find((m) => m.id === t.model)?.max_model_len;
}

async function inTurn<T>(count: number, ask: (i: number) => Promise<T>): Promise<T[]> {
  const answers: T[] = [];
  for (let i = 0; i < count; i++) answers.push(await ask(i));
  return answers;
}

async function needleAnswers(t: ServerTarget, round: number): Promise<NeedleAnswers> {
  const r = needleRound(t.model, round);
  await chat(t, r.warm);
  return { word: r.word, partial: await chat(t, r.partial), cold: await chat(t, r.cold) };
}

/** Every check, in order: context, tool calls, reasoning, same answer, prefix cache. */
export async function checkServer(t: ServerTarget): Promise<ServerCheck[]> {
  const context = judgeContext(await contextLength(t));
  const tool = await chat(t, toolRequest(t.model));
  const repeats = await inTurn(REPEATS, () => chat(t, repeatRequest(t.model)));
  const rounds = await inTurn(NEEDLE_WORDS.length, (i) => needleAnswers(t, i));
  return [
    context,
    judgeToolCall(tool),
    judgeReasoning(tool),
    judgeRepeats(repeats),
    judgePrefixCache(rounds),
  ];
}
