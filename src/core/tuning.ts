/**
 * Tuning a model's profile by measurement: settings are tried one at a time (the best option of
 * each is kept before the next is tried), each candidate plays the calibration steps over several
 * rounds, and candidates are ranked by the rounds solved (right answers), then by what the engine
 * accepted at the first try, then by how often the same step got the same result across rounds,
 * then by time and tokens. No AI writes a prompt: every
 * candidate is one of a fixed list of declarative options.
 */
import type { ModelProfile, PromptShape, Sampling, SessionShape } from './model-profiles.js';
import type { Answer } from './scoreboard.js';
import { REPEAT_SEED } from './server-checks.js';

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

/** What a candidate's rounds of the calibration steps came to. */
export interface TrialOutcome {
  /** Rounds whose answers were right (the task's check passed), over all rounds. */
  readonly solved: number;
  readonly answers: readonly Answer[];
  /** Each step's accepted result per round (fingerprints), by step id. */
  readonly results: Readonly<Record<string, readonly string[]>>;
}

export interface Trial extends Candidate {
  readonly outcome: TrialOutcome;
}

const sameAs = (a: ModelProfile, b: ModelProfile): boolean =>
  JSON.stringify([a.prompt, a.session, a.sampling ?? {}]) ===
  JSON.stringify([b.prompt, b.session, b.sampling ?? {}]);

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

export interface TrialScore {
  readonly solved: number;
  /** Accepted at the first try, over the steps played. */
  readonly firstTry: number;
  readonly agreement: number;
  readonly rejected: number;
  readonly seconds: number;
  readonly inputTokens: number;
}

const sum = (values: readonly (number | undefined)[]): number =>
  values.reduce<number>((a, b) => a + (b ?? 0), 0);

export function scoreTrial(outcome: TrialOutcome): TrialScore {
  const steps = outcome.answers.filter((a) => a.accepted || a.stuck).length;
  return {
    solved: outcome.solved,
    firstTry: steps === 0 ? 0 : outcome.answers.filter((a) => a.firstTry).length / steps,
    agreement: agreement(outcome.results),
    rejected: outcome.answers.filter((a) => !a.accepted).length,
    seconds: sum(outcome.answers.map((a) => a.seconds)),
    inputTokens: sum(outcome.answers.map((a) => a.inputTokens)),
  };
}

/** Negative when `a` is better: solved, first try, agreement, then fewer rejected, time, tokens. */
export function compareTrials(a: TrialScore, b: TrialScore): number {
  return (
    b.solved - a.solved ||
    b.firstTry - a.firstTry ||
    b.agreement - a.agreement ||
    a.rejected - b.rejected ||
    a.seconds - b.seconds ||
    a.inputTokens - b.inputTokens
  );
}

/** The best of the trials; on a tie the earliest (the incumbent) stays. */
const best = (trials: readonly Trial[]): Trial =>
  trials.reduce((winner, t) =>
    compareTrials(scoreTrial(t.outcome), scoreTrial(winner.outcome)) < 0 ? t : winner,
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
    current = best([current, ...options.map((c) => played(c.profile)!)]);
  }
  return { best: current };
}
