/**
 * What a model said, as one record: an OpenAI-compatible answer arrives whole (JSON) or
 * streamed (server-sent events, one delta at a time). Pure, so the ledger that oversees a
 * model server and its tests read answers the same way.
 */

export interface LedgerToolCall {
  readonly name: string;
  readonly arguments: string;
}

export interface LedgerAnswer {
  readonly content: string;
  /** The model's reasoning, when the server separates it (e.g. vLLM's qwen3 parser). */
  readonly reasoning: string;
  readonly toolCalls: readonly LedgerToolCall[];
  readonly finishReason: string;
  readonly usage?: Readonly<Record<string, unknown>>;
}

type Json = Record<string, unknown>;

interface ToolCallPart {
  readonly index?: number;
  readonly function?: { readonly name?: string; readonly arguments?: string };
}

/** A choice's message (whole answer) or delta (one streamed piece). */
interface Part {
  readonly content?: string | null;
  readonly reasoning_content?: string | null;
  readonly reasoning?: string | null;
  readonly tool_calls?: readonly ToolCallPart[];
}

const asJson = (text: string): Json | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Json) : undefined;
  } catch {
    return undefined;
  }
};

/** Builds one answer from its parts, in the order they came. */
class AnswerBuilder {
  private content = '';
  private reasoning = '';
  private finishReason = '';
  private usage?: Json;
  private readonly calls = new Map<number, { name: string; arguments: string }>();

  add(chunk: Json): void {
    const choice = (chunk.choices as readonly Json[] | undefined)?.[0];
    if (chunk.usage && typeof chunk.usage === 'object') this.usage = chunk.usage as Json;
    if (!choice) return;
    if (typeof choice.finish_reason === 'string') this.finishReason = choice.finish_reason;
    this.addPart((choice.delta ?? choice.message ?? {}) as Part);
  }

  private addPart(part: Part): void {
    this.content += part.content ?? '';
    this.reasoning += part.reasoning_content ?? part.reasoning ?? '';
    (part.tool_calls ?? []).forEach((call, i) => {
      const at = call.index ?? i;
      const known = this.calls.get(at) ?? { name: '', arguments: '' };
      this.calls.set(at, {
        name: known.name + (call.function?.name ?? ''),
        arguments: known.arguments + (call.function?.arguments ?? ''),
      });
    });
  }

  build(): LedgerAnswer {
    return {
      content: this.content,
      reasoning: this.reasoning,
      toolCalls: [...this.calls.entries()].toSorted(([a], [b]) => a - b).map(([, c]) => c),
      finishReason: this.finishReason,
      ...(this.usage ? { usage: this.usage } : {}),
    };
  }
}

const SSE_DATA = /^data: ?(.*)$/;

/** The answer in a response body: streamed events or one JSON document; undefined if neither. */
export function answerFrom(body: string): LedgerAnswer | undefined {
  const builder = new AnswerBuilder();
  const events = body
    .split('\n')
    .map((line) => SSE_DATA.exec(line.trim())?.[1])
    .filter((data): data is string => data !== undefined && data !== '[DONE]');
  const chunks = (events.length > 0 ? events : [body]).map(asJson);
  if (!chunks.some((c) => c?.choices)) return undefined;
  chunks.forEach((c) => c && builder.add(c));
  return builder.build();
}

/** One exchange as the ledger keeps it (runtime/model-ledger writes it). */
export interface Exchange {
  readonly id: number;
  readonly at: string;
  readonly ms: number;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly model?: string;
  /** The model profile the ledger resolved for the request, e.g. "qwen3". */
  readonly profile?: string;
  /** The sampling the ledger added from that profile (only what the request did not set). */
  readonly applied?: Readonly<Record<string, number | boolean | string>>;
  readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
  readonly tools?: readonly string[];
  readonly answer?: LedgerAnswer;
  readonly body?: string;
}

const SHORT = 400;

const cut = (text: string, full: boolean): string => {
  const flat = full ? text : text.replace(/\s+/g, ' ').trim();
  return full || flat.length <= SHORT ? flat : `${flat.slice(0, SHORT)}… (${flat.length} chars)`;
};

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : JSON.stringify(content ?? '');

/**
 * An exchange for a person to read: what was sent (the last message, in full with `full`)
 * and what came back (reasoning, text, tool calls), with its time and tokens.
 */
export function describeExchange(x: Exchange, full = false): string {
  const tokens = x.answer?.usage
    ? ` · ${String(x.answer.usage.prompt_tokens ?? '?')} in / ${String(x.answer.usage.completion_tokens ?? '?')} out`
    : '';
  const profile = x.profile ? ` · profile ${x.profile}` : '';
  const lines = [
    `#${x.id} ${x.at} · ${x.method} ${x.path} · ${x.status} · ${x.ms} ms${x.model ? ` · ${x.model}` : ''}${profile}${tokens}`,
  ];
  const applied = Object.entries(x.applied ?? {});
  if (applied.length > 0)
    lines.push(`  applied by the ledger: ${applied.map(([k, v]) => `${k} ${v}`).join(', ')}`);
  const messages = x.messages ?? [];
  const shown = full ? messages : messages.slice(-1);
  if (messages.length > shown.length) lines.push(`  sent ${messages.length} messages; the last:`);
  shown.forEach((m) => lines.push(`  → ${m.role ?? '?'}: ${cut(textOf(m.content), full)}`));
  if (x.tools?.length)
    lines.push(
      `  tools offered: ${x.tools.length} (${x.tools.slice(0, 8).join(', ')}${x.tools.length > 8 ? ', …' : ''})`,
    );
  const a = x.answer;
  if (a?.reasoning) lines.push(`  ← reasoning: ${cut(a.reasoning, full)}`);
  if (a?.content) lines.push(`  ← answer: ${cut(a.content, full)}`);
  a?.toolCalls.forEach((c) => lines.push(`  ← tool call: ${c.name}(${cut(c.arguments, full)})`));
  if (a) lines.push(`  ← finish: ${a.finishReason || '?'}`);
  if (!a && x.body) lines.push(`  ← ${cut(x.body, full)}`);
  return lines.join('\n');
}
