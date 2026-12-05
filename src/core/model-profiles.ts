/**
 * Model profiles: how a step is delivered to one model, kept apart from every other model's.
 * A step's directive is the same for every model; a profile only shapes how it is sent (how
 * much preamble, which wording, extra notes) and how the session behaves. Each session
 * resolves exactly one profile from its model, so tuning one model cannot change another.
 * Profiles are plain data: the run record names the one used, and a replay is exact.
 */

/** How much system prompt surrounds the step. */
export type SystemPrompt = 'sdk' | 'symphony-only';

export interface PromptShape {
  /** sdk: the agent SDK's own preamble plus the step; symphony-only: the step's instructions alone. */
  readonly system: SystemPrompt;
  /** full: each step's directive; brief: its author-written short one where it has one. */
  readonly directive: 'full' | 'brief';
  /** The step's fixed instructions in the system message, its input in the user message. */
  readonly headerInSystem: boolean;
  /** A prompt longer than this is reported (never cut): the step needs a brief for this model. */
  readonly maxChars?: number;
  /** Lines added for this model: to every step, or to one role's steps. */
  readonly notes: {
    readonly all: readonly string[];
    readonly assessor: readonly string[];
    readonly executor: readonly string[];
  };
}

export interface SessionShape {
  /** End the session once a valid result is in, instead of one more model turn. */
  readonly endOnSubmit: boolean;
  /** After a rejected result, the model may resend only the fields it changes. */
  readonly deltaRepair: boolean;
  /** sdk: the agent's tools as they are; lean: without the ones no step uses. */
  readonly tools: 'sdk' | 'lean';
  /** tier: each complexity tier's reasoning effort; none: the model's own. */
  readonly effort: 'tier' | 'none';
}

/** Sampling a model server should use for this model (applied by the model ledger). */
export interface Sampling {
  readonly temperature?: number;
  readonly top_p?: number;
  readonly top_k?: number;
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
  /** What a healthy server for this model needs, with why (shown at run start, not enforced). */
  readonly server?: readonly string[];
}

const NO_NOTES: PromptShape['notes'] = { all: [], assessor: [], executor: [] };

/** Copilot-hosted models (GPT, Claude…), as Symphony has always delivered steps to them. */
export const DEFAULT_PROFILE: ModelProfile = {
  name: 'default',
  description: 'Copilot-hosted models: the SDK preamble, every tier its effort',
  prompt: { system: 'sdk', directive: 'full', headerInSystem: false, notes: NO_NOTES },
  session: { endOnSubmit: false, deltaRepair: false, tools: 'sdk', effort: 'tier' },
};

/** A model on your own server with no profile of its own, as Symphony has always played them. */
export const LOCAL_PROFILE: ModelProfile = {
  ...DEFAULT_PROFILE,
  name: 'local',
  description: 'A model on your own server: lean tools, its own reasoning effort',
  local: true,
  session: { ...DEFAULT_PROFILE.session, tools: 'lean', effort: 'none' },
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
    ...LOCAL_PROFILE.prompt,
    notes: {
      all: [
        'Act only through real tool calls: never write a tool call, JSON or a result as text in your answer.',
      ],
      assessor: [],
      executor: [],
    },
  },
  session: { ...LOCAL_PROFILE.session, endOnSubmit: true },
  sampling: { temperature: 0.6, top_p: 0.95, top_k: 20 },
  server: [
    '--no-enable-prefix-caching: the Tenstorrent backend corrupts prompts that resume from cached blocks',
    '--enable-auto-tool-choice --tool-call-parser hermes: steps act through tool calls',
    '--reasoning-parser qwen3: its reasoning kept apart from the answer',
  ],
};

export const PROFILES: readonly ModelProfile[] = [DEFAULT_PROFILE, LOCAL_PROFILE, QWEN3_PROFILE];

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
  return [...profile.prompt.notes.all, ...profile.prompt.notes[role]];
}
