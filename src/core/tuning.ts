/**
 * Tuning a model's profile by measurement: settings are tried one at a time (the best option of
 * each is kept before the next is tried), each candidate plays the calibration task over several
 * rounds, and is measured on every core pillar it can change: right answers, the same result
 * round after round, edits kept in scope, clean edits, time, tokens and record size. An option
 * replaces the current setting only when it is better in one measure and measurably worse in
 * none, the rule every Symphony feature is held to; noisy measures (time, tokens, size) change
 * only past eval --compare's slack. No AI writes a prompt: every candidate is one of a fixed list
 * of declarative options.
 */
import type { ModelProfile, PromptShape, Sampling, SessionShape } from './model-profiles.js';
import type { Answer } from './scoreboard.js';
import { canonical, REPEAT_SEED } from './server-checks.js';
import { COST_SLACK, TIME_FLOOR_MS, TIME_SLACK } from './slack.js';

/** What one option changes in a profile. */
export interface ProfilePatch {
  readonly prompt?: PromptShape;
  readonly session?: SessionShape;
  /** null: no sampling of its own (the server's defaults). */
  readonly sampling?: Sampling | null;
}

export interface TuningOption {
  readonly label: string;
  readonly patch: ProfilePatch;
}

/** One setting to tune and the options tried for it. */
export interface Dimension {
  readonly name: string;
  readonly options: readonly TuningOption[];
}

export function applyPatch(profile: ModelProfile, patch: ProfilePatch): ModelProfile {
  const { sampling: _dropped, ...rest } = profile;
  const sampling = patch.sampling === null ? undefined : { ...profile.sampling, ...patch.sampling };
  return {
    ...(patch.sampling === null ? rest : profile),
    prompt: { ...profile.prompt, ...patch.prompt },
    session: { ...profile.session, ...patch.session },
    ...(sampling && Object.keys(sampling).length > 0 ? { sampling } : {}),
  };
}

export interface DimensionInputs {
  /** A model on your own server: sampling and session endings are tuned too. */
  readonly local: boolean;
  /** Prompt notes the server checks call for (e.g. "act only through real tool calls"). */
  readonly notes: readonly string[];
  /** The sampling the model's authors recommend (its generation_config), when known. */
  readonly modelCard?: Sampling;
}

const option = (label: string, patch: ProfilePatch): TuningOption => ({ label, patch });

/** The settings to tune, in order: the ones that change most first. */
export function dimensionsFor(inputs: DimensionInputs): Dimension[] {
  const shared: Dimension[] = [
    {
      name: 'preamble',
      options: [
        option('sdk', { prompt: { system: 'sdk' } }),
        option('symphony-only', { prompt: { system: 'symphony-only' } }),
      ],
    },
    {
      name: 'directive',
      options: [
        option('full', { prompt: { directive: 'full' } }),
        option('brief', { prompt: { directive: 'brief' } }),
      ],
    },
  ];
  if (!inputs.local) return shared;
  const notes: Dimension[] =
    inputs.notes.length > 0
      ? [
          {
            name: 'notes',
            options: [
              option('none', { prompt: { notes: {} } }),
              option('server checks', { prompt: { notes: { all: inputs.notes } } }),
            ],
          },
        ]
      : [];
  return [
    ...shared,
    ...notes,
    {
      name: 'session end',
      options: [
        option('turn', { session: { endOnSubmit: true, endAt: 'turn' } }),
        option('result', { session: { endOnSubmit: true, endAt: 'result' } }),
      ],
    },
    {
      name: 'sampling',
      options: [
        option('server default', { sampling: null }),
        ...(inputs.modelCard ? [option('model card', { sampling: inputs.modelCard })] : []),
        option('greedy, seeded', { sampling: { temperature: 0, seed: REPEAT_SEED } }),
      ],
    },
  ];
}

/** A candidate as the tuner plays it: its profile and the choices that made it. */
export interface Candidate {
  readonly profile: ModelProfile;
  /** e.g. "preamble=sdk, directive=full". */
  readonly label: string;
}

/** What a candidate's rounds of the calibration task came to. */
export interface TrialOutcome {
  readonly rounds: number;
  /** Rounds whose answers were right (the task's check passed), over all rounds. */
  readonly solved: number;
  readonly answers: readonly Answer[];
  /** Each step's accepted result per round (fingerprints), by step id. */
  readonly results: Readonly<Record<string, readonly string[]>>;
  /** Rounds whose saved run replays exactly, over all rounds. */
  readonly replayed: number;
  /** Edits outside what the edit step was asked to change, per round. */
  readonly outOfScope: number;
  /** What the deterministic lens scan finds in the edits, per round. */
  readonly lensFindings: number;
  /** The saved run's size in characters, per round. */
  readonly recordChars: number;
}

export interface Trial extends Candidate {
  readonly outcome: TrialOutcome;
}

/** Two plays of the same candidate as one: every round of both, each measure weighted by its rounds. */
export function pooled(a: TrialOutcome, b: TrialOutcome): TrialOutcome {
  const rounds = a.rounds + b.rounds;
  const weighted = (x: number, y: number) =>
    rounds === 0 ? 0 : (x * a.rounds + y * b.rounds) / rounds;
  const steps = [...new Set([...Object.keys(a.results), ...Object.keys(b.results)])];
  return {
    rounds,
    solved: weighted(a.solved, b.solved),
    answers: [...a.answers, ...b.answers],
    results: Object.fromEntries(
      steps.map((s) => [s, [...(a.results[s] ?? []), ...(b.results[s] ?? [])]]),
    ),
    replayed: weighted(a.replayed, b.replayed),
    outOfScope: weighted(a.outOfScope, b.outOfScope),
    lensFindings: weighted(a.lensFindings, b.lensFindings),
    recordChars: weighted(a.recordChars, b.recordChars),
  };
}

/** A profile as the provider plays it: unset settings at the values it uses for them. */
const asPlayed = (p: ModelProfile) =>
  JSON.stringify(
    canonical([
      { ...p.prompt, system: p.prompt.system ?? 'sdk', directive: p.prompt.directive ?? 'full' },
      { ...p.session, endAt: p.session.endAt ?? 'turn' },
      p.sampling ?? {},
    ]),
  );

/** Two profiles the provider plays the same way: an option that only spells out a default is not new. */
const sameAs = (a: ModelProfile, b: ModelProfile): boolean => asPlayed(a) === asPlayed(b);

/**
 * How often a step got the same result across rounds: per step, the rounds that agree with its
 * most common result, over all its rounds, averaged over the steps (1 when every round agreed).
 */
export function agreement(results: TrialOutcome['results']): number {
  const shares = Object.values(results)
    .filter((rounds) => rounds.length > 0)
    .map((rounds) => {
      const counts = new Map<string, number>();
      rounds.forEach((r) => counts.set(r, (counts.get(r) ?? 0) + 1));
      return Math.max(...counts.values()) / rounds.length;
    });
  return shares.length === 0 ? 0 : shares.reduce((a, b) => a + b, 0) / shares.length;
}

/** A candidate's measures, one or more per core pillar (README, "Core pillars"). */
export interface TrialScore {
  readonly solved: number;
  readonly agreement: number;
  /** Accepted at the first try, over the steps played. */
  readonly firstTry: number;
  readonly replayed: number;
  readonly outOfScope: number;
  readonly lensFindings: number;
  /** Model time per round. */
  readonly seconds: number;
  /** Input tokens per round. */
  readonly inputTokens: number;
  readonly recordChars: number;
}

const sum = (values: readonly (number | undefined)[]): number =>
  values.reduce<number>((a, b) => a + (b ?? 0), 0);

export function scoreTrial(o: TrialOutcome): TrialScore {
  const steps = o.answers.filter((a) => a.accepted || a.stuck).length;
  const perRound = (total: number) => (o.rounds === 0 ? 0 : total / o.rounds);
  return {
    solved: o.solved,
    agreement: agreement(o.results),
    firstTry: steps === 0 ? 0 : o.answers.filter((a) => a.firstTry).length / steps,
    replayed: o.replayed,
    outOfScope: o.outOfScope,
    lensFindings: o.lensFindings,
    seconds: perRound(sum(o.answers.map((a) => a.seconds))),
    inputTokens: perRound(sum(o.answers.map((a) => a.inputTokens))),
    recordChars: o.recordChars,
  };
}

/** One measure of a pillar: which way is better, and for a noisy one how much counts as a change. */
export interface PillarMeasure {
  readonly pillar: string;
  readonly measure: keyof TrialScore;
  readonly higherIsBetter: boolean;
  /** A noisy measure changes only past this factor... */
  readonly slack?: number;
  /** ...and by more than this much. */
  readonly floor?: number;
}

export const PILLAR_MEASURES: readonly PillarMeasure[] = [
  { pillar: 'Correctness', measure: 'solved', higherIsBetter: true },
  { pillar: 'Determinism and auditability', measure: 'agreement', higherIsBetter: true },
  { pillar: 'Determinism and auditability', measure: 'firstTry', higherIsBetter: true },
  { pillar: 'Determinism and auditability', measure: 'replayed', higherIsBetter: true },
  { pillar: 'Security', measure: 'outOfScope', higherIsBetter: false },
  { pillar: 'Good practices', measure: 'lensFindings', higherIsBetter: false },
  {
    pillar: 'Speed',
    measure: 'seconds',
    higherIsBetter: false,
    slack: TIME_SLACK,
    floor: TIME_FLOOR_MS / 1000,
  },
  { pillar: 'Token cost', measure: 'inputTokens', higherIsBetter: false, slack: COST_SLACK },
  { pillar: 'Memory', measure: 'recordChars', higherIsBetter: false, slack: COST_SLACK },
];

const EPSILON = 1e-9;

/**
 * How far apart the same profile played twice came out, per noisy measure (the larger over the
 * smaller): a candidate's difference counts only beyond it.
 */
export type Noise = Partial<Record<keyof TrialScore, number>>;

export function noiseBetween(a: TrialScore, b: TrialScore): Noise {
  return Object.fromEntries(
    PILLAR_MEASURES.filter((m) => m.slack !== undefined).map((m) => {
      const [low, high] = [a[m.measure], b[m.measure]].toSorted((x, y) => x - y);
      return [m.measure, low! > 0 ? high! / low! : 1];
    }),
  );
}

const slackOf = (m: PillarMeasure, noise: Noise): number | undefined =>
  m.slack === undefined ? undefined : Math.max(m.slack, noise[m.measure] ?? 0);

/** Whether `a` is measurably worse than `b` in the measure (past its slack, for a noisy one). */
function worseIn(m: PillarMeasure, a: TrialScore, b: TrialScore, noise: Noise = {}): boolean {
  const [worse, better] = m.higherIsBetter
    ? [b[m.measure], a[m.measure]]
    : [a[m.measure], b[m.measure]];
  const slack = slackOf(m, noise);
  if (slack === undefined) return worse - better > EPSILON;
  return worse > better * slack && worse - better > (m.floor ?? 0);
}

export interface Weighing {
  /** The measures `a` is better in than `b`, and those it is worse in. */
  readonly better: readonly PillarMeasure[];
  readonly worse: readonly PillarMeasure[];
}

export function weigh(a: TrialScore, b: TrialScore, noise: Noise = {}): Weighing {
  return {
    better: PILLAR_MEASURES.filter((m) => worseIn(m, b, a, noise)),
    worse: PILLAR_MEASURES.filter((m) => worseIn(m, a, b, noise)),
  };
}

/** The pillars' rule: better in at least one measure, measurably worse in none. */
export function improves(a: TrialScore, b: TrialScore, noise: Noise = {}): boolean {
  const { better, worse } = weigh(a, b, noise);
  return better.length > 0 && worse.length === 0;
}

/**
 * Whether a candidate part way through its rounds can no longer match the incumbent on
 * correctness, security or good practices, whatever its remaining rounds do: its other rounds
 * need not be played. A certainty, not a guess: a candidate that could still tie plays on.
 */
export function cannotMatch(partial: TrialOutcome, rounds: number, incumbent: TrialScore): boolean {
  const left = rounds - partial.rounds;
  const bestSolved = (partial.solved * partial.rounds + left) / rounds;
  const atLeast = (perRound: number) => (perRound * partial.rounds) / rounds;
  return (
    bestSolved < incumbent.solved - EPSILON ||
    atLeast(partial.outOfScope) > incumbent.outOfScope + EPSILON ||
    atLeast(partial.lensFindings) > incumbent.lensFindings + EPSILON
  );
}

/** The incumbent, replaced in turn by each option that improves on what holds the place. */
const best = (trials: readonly Trial[], noise: Noise): Trial =>
  trials.reduce((winner, t) =>
    improves(scoreTrial(t.outcome), scoreTrial(winner.outcome), noise) ? t : winner,
  );

export interface SearchStep {
  /** The candidate to play next, or none when every setting is decided. */
  readonly next?: Candidate;
  /** The best candidate so far. */
  readonly best?: Trial;
}

/**
 * Where the search stands, from the trials played so far: settings are decided in order, each
 * by playing its options on the best profile so far; a candidate already played is not replayed.
 */
export function searchStep(
  start: Candidate,
  dimensions: readonly Dimension[],
  trials: readonly Trial[],
  noise: Noise = {},
): SearchStep {
  const played = (p: ModelProfile) => trials.find((t) => sameAs(t.profile, p));
  const first = played(start.profile);
  if (!first) return { next: start };
  let current: Trial = first;
  for (const dimension of dimensions) {
    const options = dimension.options.map((o) => ({
      profile: applyPatch(current.profile, o.patch),
      label: `${current.label}, ${dimension.name}=${o.label}`,
    }));
    const missing = options.find((c) => !played(c.profile));
    if (missing) return { next: missing, best: current };
    current = best([current, ...options.map((c) => played(c.profile)!)], noise);
  }
  return { best: current };
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pattern that names exactly one model: a tuned profile is for that model alone. */
export const exactly = (model: string): string => `^${escapeRegex(model)}$`;

/**
 * The server notes a tuned profile starts with: the profile's own when it was made for this very
 * model, else none (a family profile's flags, e.g. a tool parser, need not fit a newer model),
 * then what the server checks found missing.
 */
export function serverNotesFor(
  start: ModelProfile,
  model: string,
  needs: readonly string[],
): string[] {
  const own = start.matches === exactly(model) ? (start.server ?? []) : [];
  return [...new Set([...own, ...needs])];
}
