/**
 * Checks of a model server before tuning a profile for it: what it needs to play Symphony's
 * steps at all. Each check is a fixed request and a judgment of the answer; a failure names the
 * server setting that fixes it (a profile's `server` notes) or a note for the model's prompts.
 */
import type { LedgerAnswer } from './ledger.js';

export interface ServerCheck {
  readonly name: string;
  readonly ok: boolean;
  /** What was seen, for a person. */
  readonly detail: string;
  /** The server setting that fixes a failure, with why (goes to the profile's `server`). */
  readonly needs?: string;
  /** A line for every step's prompt that works around it (goes to the profile's notes). */
  readonly note?: string;
}

export type ChatRequest = Readonly<Record<string, unknown>>;

/** Steps act and submit through tool calls: the model must make real ones. */
export function toolRequest(model: string): ChatRequest {
  return {
    model,
    temperature: 0,
    max_tokens: 2048,
    messages: [
      { role: 'system', content: 'You submit every result with the submit_result tool.' },
      { role: 'user', content: "Submit the word 'ready' as the result." },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'submit_result',
          description: 'Submit the result.',
          parameters: {
            type: 'object',
            properties: { word: { type: 'string' } },
            required: ['word'],
          },
        },
      },
    ],
    tool_choice: 'auto',
  };
}

const parses = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

export function judgeToolCall(answer: LedgerAnswer | undefined): ServerCheck {
  const call = answer?.toolCalls.find((c) => c.name === 'submit_result');
  if (call && parses(call.arguments))
    return { name: 'tool calls', ok: true, detail: 'a real submit_result call' };
  if (answer?.content.includes('submit_result'))
    return {
      name: 'tool calls',
      ok: false,
      detail: 'the call came back as text, not as a tool call',
      needs:
        "--enable-auto-tool-choice --tool-call-parser <the model's parser>: steps act through tool calls",
      note: 'Act only through real tool calls: never write a tool call, JSON or a result as text in your answer.',
    };
  return { name: 'tool calls', ok: false, detail: 'the model did not call the tool' };
}

export function judgeReasoning(answer: LedgerAnswer | undefined): ServerCheck {
  if (answer?.content.includes('<think>'))
    return {
      name: 'reasoning',
      ok: false,
      detail: 'its reasoning came inside the answer',
      needs: "--reasoning-parser <the model's parser>: its reasoning kept apart from the answer",
    };
  const kept = answer?.reasoning ? 'kept apart from the answer' : 'none shown';
  return { name: 'reasoning', ok: true, detail: kept };
}

/** A step's prompt with the agent SDK's preamble and a few files read reaches about this. */
export const MIN_CONTEXT_TOKENS = 32_768;

export function judgeContext(maxModelLen: number | undefined): ServerCheck {
  if (maxModelLen === undefined)
    return { name: 'context', ok: true, detail: 'the server does not say its context length' };
  if (maxModelLen >= MIN_CONTEXT_TOKENS)
    return { name: 'context', ok: true, detail: `${maxModelLen} tokens` };
  return {
    name: 'context',
    ok: false,
    detail: `${maxModelLen} tokens`,
    needs: `--max-model-len ${MIN_CONTEXT_TOKENS} or more: a step's prompt with its files reaches about that`,
  };
}

const COLOURS = ['red', 'amber', 'green', 'teal', 'blue', 'violet', 'grey'];
const ANIMALS = [
  'otter',
  'heron',
  'lynx',
  'stoat',
  'wren',
  'ibex',
  'newt',
  'crane',
  'vole',
  'puffin',
  'gecko',
];

/** Numbered lines of filler, the same for the same seed. */
export const filler = (seed: number, lines: number): string =>
  Array.from({ length: lines }, (_, i) => {
    const n = seed * 1000 + i;
    return `Line ${n}: the ${COLOURS[n % 7]} ${ANIMALS[n % 11]} counts ${(n * 37) % 1000}.`;
  }).join('\n');

const QUESTION = 'What is the code word? Answer with the word only.';

/** The three requests of one round of the prefix-cache check; the code word differs per round. */
export interface NeedleRound {
  readonly word: string;
  /** Fills the cache with a long prefix. */
  readonly warm: ChatRequest;
  /** Shares half that prefix, then a long new part holding the code word. */
  readonly partial: ChatRequest;
  /** The same new part with nothing cached before it: the control. */
  readonly cold: ChatRequest;
}

const ask = (model: string, text: string): ChatRequest => ({
  model,
  temperature: 0,
  max_tokens: 1024,
  messages: [{ role: 'user', content: text }],
  // Thinking off where the template supports it (Qwen3); other templates ignore it.
  chat_template_kwargs: { enable_thinking: false },
});

export const NEEDLE_WORDS = ['marigold', 'tamarind', 'quillwort'];

export function needleRound(model: string, round: number): NeedleRound {
  const word = NEEDLE_WORDS[round % NEEDLE_WORDS.length]!;
  const base = 10 + round;
  const tail = `${filler(base + 50, 250)}\nThe code word is ${word}.\n${QUESTION}`;
  return {
    word,
    warm: ask(model, `${filler(base, 300)}\nReply ok.`),
    partial: ask(model, `${filler(base, 150)}\n${tail}`),
    cold: ask(model, `${filler(base + 90, 150)}\n${tail}`),
  };
}

export interface NeedleAnswers {
  readonly word: string;
  readonly partial: LedgerAnswer | undefined;
  readonly cold: LedgerAnswer | undefined;
}

const found = (word: string, answer: LedgerAnswer | undefined): boolean =>
  `${answer?.content ?? ''} ${answer?.reasoning ?? ''}`.toLowerCase().includes(word);

export function judgePrefixCache(rounds: readonly NeedleAnswers[]): ServerCheck {
  const coldMissed = rounds.filter((r) => !found(r.word, r.cold)).length;
  const partialMissed = rounds.filter((r) => found(r.word, r.cold) && !found(r.word, r.partial));
  if (coldMissed > 0)
    return {
      name: 'prefix cache',
      ok: true,
      detail: `inconclusive: the model missed the code word ${coldMissed} of ${rounds.length} times with nothing cached`,
    };
  if (partialMissed.length === 0)
    return {
      name: 'prefix cache',
      ok: true,
      detail: `${rounds.length} of ${rounds.length} prompts read intact`,
    };
  return {
    name: 'prefix cache',
    ok: false,
    detail: `${partialMissed.length} of ${rounds.length} prompts that resumed from the cache came back corrupted`,
    needs: '--no-enable-prefix-caching: the server corrupts prompts that resume from cached blocks',
  };
}

/** Same request, same answer: how many times the repeat check sends it. */
export const REPEATS = 5;

/** A fixed seed for the repeat check (and the one a profile can pin with `sampling.seed`). */
export const REPEAT_SEED = 1234;

/** The tool request, at temperature 0 with a fixed seed: asked REPEATS times, it should not vary. */
export const repeatRequest = (model: string): ChatRequest => ({
  ...toolRequest(model),
  seed: REPEAT_SEED,
});

/** A value with its object keys sorted, so the same data always reads the same. */
export const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value;

const argumentsOf = (text: string): unknown => {
  try {
    return canonical(JSON.parse(text));
  } catch {
    return text;
  }
};

/** What an answer did, with key order and spacing that carry no meaning left out. */
export function fingerprint(answer: LedgerAnswer | undefined): string {
  if (!answer) return '(no answer)';
  if (answer.toolCalls.length > 0)
    return JSON.stringify(answer.toolCalls.map((c) => [c.name, argumentsOf(c.arguments)]));
  return answer.content.trim();
}

export function judgeRepeats(answers: readonly (LedgerAnswer | undefined)[]): ServerCheck {
  const distinct = new Set(answers.map(fingerprint)).size;
  if (distinct === 1)
    return {
      name: 'same answer',
      ok: true,
      detail: `${answers.length} of ${answers.length} identical`,
    };
  return {
    name: 'same answer',
    ok: false,
    detail: `${distinct} different answers to ${answers.length} identical requests (temperature 0, seed ${REPEAT_SEED})`,
    needs:
      'deterministic decoding (batch-invariant kernels, if the server has them): the same request gave different answers',
  };
}
