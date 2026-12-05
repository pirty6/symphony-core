/**
 * How each model and profile fared across runs, from their records: every AI answer, whether
 * the engine accepted it (first try or after retries), where a step got stuck, the prompt it was
 * sent and what it cost. It tells which prompt shape works for which model, measured, not guessed.
 */
import type { AiTranscript, Performance, PerformedStep } from './types.js';
import { transcriptOf } from './usage.js';

/** One model under one profile: its answers across the runs read. */
export interface ProfileScore {
  readonly model: string;
  /** The profile tag, e.g. "qwen3" or "qwen3:brief"; "(none)" for runs before profiles. */
  readonly profile: string;
  readonly answers: number;
  readonly accepted: number;
  /** Accepted answers that were the step's first (no answer rejected before them). */
  readonly firstTry: number;
  readonly rejected: number;
  /** Steps that got stuck after this model's answers were rejected. */
  readonly stuck: number;
  readonly avgPromptChars?: number;
  readonly avgInputTokens?: number;
  readonly avgSeconds?: number;
}

/** One AI answer, reduced to what the scoreboard counts (a run's transcripts can be huge). */
export interface Answer {
  readonly model: string;
  readonly profile: string;
  readonly accepted: boolean;
  readonly firstTry: boolean;
  readonly stuck: boolean;
  readonly promptChars?: number;
  readonly inputTokens?: number;
  readonly seconds?: number;
}

const NO_PROFILE = '(none)';

const secondsOf = (t: AiTranscript): number | undefined =>
  t.startedAt && t.completedAt
    ? (Date.parse(t.completedAt) - Date.parse(t.startedAt)) / 1000
    : undefined;

function answerOf(
  t: AiTranscript,
  outcome: Pick<Answer, 'accepted' | 'firstTry' | 'stuck'>,
): Answer {
  const seconds = secondsOf(t);
  return {
    model: t.model ?? t.provider,
    profile: t.profile ?? NO_PROFILE,
    ...outcome,
    // A compacted run keeps no prompt text: its size is unknown, not zero.
    ...(t.prompt ? { promptChars: t.prompt.length } : {}),
    ...(t.usage ? { inputTokens: t.usage.inputTokens } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
  };
}

const rejectedAnswer = (t: AiTranscript, stuck = false): Answer =>
  answerOf(t, { accepted: false, firstTry: false, stuck });

const played = (t: AiTranscript | undefined): t is AiTranscript => !!t && !t.fromRepertoire;

function stepAnswers(steps: readonly PerformedStep[], s: PerformedStep): Answer[] {
  const tried = (s.attempts ?? []).filter((a) => !a.ahead).map((a) => a.transcript);
  const gotStuck = (s.recoveries ?? []).length > 0;
  const rejected = tried
    .map((t, i) => (played(t) ? [rejectedAnswer(t, gotStuck && i === tried.length - 1)] : []))
    .flat();
  const own = transcriptOf(steps, s);
  const accepted = played(own)
    ? [answerOf(own, { accepted: true, firstTry: tried.length === 0, stuck: false })]
    : [];
  return [...rejected, ...accepted];
}

/** Every answer a model gave in a run (one replayed from a recorded run was not played: left out). */
export function answersIn(perf: Pick<Performance, 'steps' | 'pending'>): Answer[] {
  const fromSteps = perf.steps
    .filter((s) => s.kind === 'agent')
    .flatMap((s) => stepAnswers(perf.steps, s));
  const pending = (perf.pending?.attempts ?? []).flatMap((a) =>
    played(a.transcript) ? [rejectedAnswer(a.transcript)] : [],
  );
  return [...fromSteps, ...pending];
}

const mean = (values: readonly (number | undefined)[]): number | undefined => {
  const known = values.filter((v): v is number => v !== undefined);
  return known.length === 0 ? undefined : known.reduce((a, b) => a + b, 0) / known.length;
};

const rounded = (value: number | undefined, decimals = 0): number | undefined =>
  value === undefined ? undefined : Number(value.toFixed(decimals));

function scoreOf(answers: readonly [Answer, ...Answer[]]): ProfileScore {
  const promptChars = rounded(mean(answers.map((a) => a.promptChars)));
  const inputTokens = rounded(mean(answers.map((a) => a.inputTokens)));
  const seconds = rounded(mean(answers.map((a) => a.seconds)), 1);
  return {
    model: answers[0].model,
    profile: answers[0].profile,
    answers: answers.length,
    accepted: answers.filter((a) => a.accepted).length,
    firstTry: answers.filter((a) => a.firstTry).length,
    rejected: answers.filter((a) => !a.accepted).length,
    stuck: answers.filter((a) => a.stuck).length,
    ...(promptChars !== undefined ? { avgPromptChars: promptChars } : {}),
    ...(inputTokens !== undefined ? { avgInputTokens: inputTokens } : {}),
    ...(seconds !== undefined ? { avgSeconds: seconds } : {}),
  };
}

/** Each model and profile's score across the answers (answersIn of each run), most answers first. */
export function scoreboard(answers: readonly Answer[]): ProfileScore[] {
  const groups = new Map<string, [Answer, ...Answer[]]>();
  answers.forEach((a) => {
    const key = `${a.model}\u0000${a.profile}`;
    groups.set(key, [...(groups.get(key) ?? []), a] as [Answer, ...Answer[]]);
  });
  return [...groups.values()].map(scoreOf).toSorted((a, b) => b.answers - a.answers);
}

const COLUMNS = [
  'model',
  'profile',
  'answers',
  'accepted',
  'first try',
  'rejected',
  'stuck',
  'prompt chars',
  'input tokens',
  'seconds',
];

const percent = (part: number, whole: number) =>
  whole === 0 ? String(part) : `${part} (${Math.round((part / whole) * 100)}%)`;

const rowOf = (s: ProfileScore): string[] => [
  s.model,
  s.profile,
  String(s.answers),
  String(s.accepted),
  percent(s.firstTry, s.accepted),
  percent(s.rejected, s.answers),
  String(s.stuck),
  String(s.avgPromptChars ?? '-'),
  String(s.avgInputTokens ?? '-'),
  String(s.avgSeconds ?? '-'),
];

/** The scoreboard as a plain-text table, one line per model and profile. */
export function describeScoreboard(scores: readonly ProfileScore[]): string {
  const rows = [COLUMNS, ...scores.map(rowOf)];
  const widths = COLUMNS.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows
    .map((r) =>
      r
        .map((cell, c) => cell.padEnd(widths[c]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}
