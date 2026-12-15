/**
 * Model profiles: how a step is delivered to one model, kept apart from every other model's.
 * A step's directive is the same for every model; a profile only shapes how it is sent (how
 * much preamble, which wording, extra notes) and how the session behaves. Each session
 * resolves exactly one profile from its model, so tuning one model cannot change another.
 * A profile holds only what differs from the run's own settings: an unset field leaves them
 * as they are, so the built-in defaults, which set nothing, change nothing. Profiles are plain
 * data: the run record names the one used, and a replay is exact.
 */

/** How much system prompt surrounds the step. */
export type SystemPrompt = 'sdk' | 'symphony-only';

export interface PromptShape {
  /** sdk: the agent SDK's own preamble plus the step; symphony-only: the step's instructions alone. */
  readonly system?: SystemPrompt;
  /** full: each step's directive; brief: its author-written short one where it has one. */
  readonly directive?: 'full' | 'brief';
  /** The step's fixed instructions in the system message, its input in the user message. */
  readonly headerInSystem?: boolean;
  /** A prompt longer than this is reported (never cut): the step needs a brief for this model. */
  readonly maxChars?: number;
  /** Lines added for this model: to every step, or to one role's steps. */
  readonly notes?: {
    readonly all?: readonly string[];
    readonly assessor?: readonly string[];
    readonly executor?: readonly string[];
  };
}

export interface SessionShape {
  /** End the session once a valid result is in, instead of one more model turn. */
  readonly endOnSubmit?: boolean;
  /**
   * When endOnSubmit ends it: at the end of the model's turn, or right after the call that
   * made the result (for a local model the turn ends only after one more call).
   */
  readonly endAt?: 'turn' | 'result';
  /** After a rejected result, the model may resend only the fields it changes. */
  readonly deltaRepair?: boolean;
  /** sdk: the agent's tools as they are; lean: without the ones no step uses. */
  readonly tools?: 'sdk' | 'lean';
  /** tier: each complexity tier's reasoning effort; none: the model's own. */
  readonly effort?: 'tier' | 'none';
}

/** Sampling a model server should use for this model (applied by the model ledger). */
export interface Sampling {
  readonly temperature?: number;
  readonly top_p?: number;
  readonly top_k?: number;
  /** Pins the server's random choices, so the same request gets the same answer. */
  readonly seed?: number;
}

export interface ModelProfile {
  readonly name: string;
  readonly description: string;
  /** Regular expression on the model id; built-in defaults match nothing and are chosen by where the model runs. */
  readonly matches?: string;
  /** For a local model: only a local model resolves to it. */
  readonly local?: boolean;
  readonly prompt: PromptShape;
  readonly session: SessionShape;
  readonly sampling?: Sampling;
  /**
   * Chat-template options the model server should apply (vLLM `chat_template_kwargs`), e.g.
   * `{ enable_thinking: false }` for a Qwen3 that need not reason before every call. Applied by
   * the model ledger, like sampling.
   */
  readonly template?: Readonly<Record<string, boolean | number | string>>;
  /** What a healthy server for this model needs, with why (shown at run start, not enforced). */
  readonly server?: readonly string[];
  /** Where a profile loaded from data came from, e.g. "symphony-model-profiles@abc1234". */
  readonly source?: string;
}

/** Copilot-hosted models (GPT, Claude…): the run's own settings, as Symphony has always played them. */
export const DEFAULT_PROFILE: ModelProfile = {
  name: 'default',
  description: 'Copilot-hosted models: the run settings as they are',
  prompt: {},
  session: {},
};

/** A model on your own server with no profile of its own: the run's settings for local models. */
export const LOCAL_PROFILE: ModelProfile = {
  name: 'local',
  description: 'A model on your own server: the run settings for local models as they are',
  local: true,
  prompt: {},
  session: {},
};

/**
 * Qwen3 on vLLM. Measured on Qwen3-32B (Tenstorrent P300x2, December 2026): the SDK preamble
 * helps it finish (without it, it overran its token budget or edited the code under test);
 * one more turn after a result cost about a minute; vLLM's prefix cache on the Tenstorrent
 * backend corrupts prompts that resume from cached blocks.
 */
export const QWEN3_PROFILE: ModelProfile = {
  ...LOCAL_PROFILE,
  name: 'qwen3',
  description: 'Qwen3 on vLLM: the SDK preamble, real tool calls, the session ends at the result',
  matches: '^Qwen/Qwen3',
  prompt: {
    system: 'sdk',
    notes: {
      all: [
        'Act only through real tool calls: never write a tool call, JSON or a result as text in your answer.',
      ],
    },
  },
  session: { endOnSubmit: true, endAt: 'result' },
  sampling: { temperature: 0.6, top_p: 0.95, top_k: 20 },
  server: [
    '--no-enable-prefix-caching: the Tenstorrent backend corrupts prompts that resume from cached blocks',
    '--enable-auto-tool-choice --tool-call-parser hermes: steps act through tool calls',
    '--reasoning-parser qwen3: its reasoning kept apart from the answer',
  ],
};

export const PROFILES: readonly ModelProfile[] = [DEFAULT_PROFILE, LOCAL_PROFILE, QWEN3_PROFILE];

/** Profiles loaded from data come first: one of the same name or for the same model wins. */
export const profilesWith = (loaded: readonly ModelProfile[]): readonly ModelProfile[] => [
  ...loaded,
  ...PROFILES,
];

export interface ProfileChoice {
  /** The model a session plays on. */
  readonly model: string;
  /** Whether it runs on your own server. */
  readonly local: boolean;
  /** A profile named outright (SYMPHONY_MODEL_PROFILE); "name:variant" tags a trial. */
  readonly forced?: string;
}

export interface ResolvedProfile {
  readonly profile: ModelProfile;
  /** "qwen3", or "qwen3:brief" for a trial variant: what the run record and the ledger tag. */
  readonly tag: string;
}

/**
 * The one profile for a session: the one named outright, else the first whose pattern matches
 * the model and that runs where the model runs, else the built-in default for where it runs.
 */
export function profileFor(
  choice: ProfileChoice,
  profiles: readonly ModelProfile[] = PROFILES,
): ResolvedProfile {
  const [forcedName, variant] = (choice.forced ?? '').split(':');
  const forced = forcedName ? profiles.find((p) => p.name === forcedName) : undefined;
  const matched = profiles.find(
    (p) =>
      p.matches && new RegExp(p.matches).test(choice.model) && (p.local ?? false) === choice.local,
  );
  const profile = forced ?? matched ?? (choice.local ? LOCAL_PROFILE : DEFAULT_PROFILE);
  return { profile, tag: forced && variant ? `${profile.name}:${variant}` : profile.name };
}

/** The notes a profile adds to one step: those for every step, then those for its role. */
export function notesFor(profile: ModelProfile, role: 'assessor' | 'executor'): readonly string[] {
  return [...(profile.prompt.notes?.all ?? []), ...(profile.prompt.notes?.[role] ?? [])];
}
