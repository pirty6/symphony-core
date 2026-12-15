/**
 * Copilot SDK provider: one fresh session per agent node.
 *
 *   - structured output through a `submit_result` tool whose JSON schema is
 *     derived from the node's `writes` (the engine still re-validates)
 *   - assessors are kept read-only by the permission handler
 *   - deltas, reasoning, tool calls and permission decisions stream to the UI
 *   - AbortSignal aborts the live session (stop mid-node)
 */
import {
  notesFor,
  profileFor,
  type ModelProfile,
  type ResolvedProfile,
} from '../core/model-profiles.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signInFreeEnv } from './signins.js';
import { CopilotClient, defineTool, ToolSet } from '@github/copilot-sdk';
import type { MCPServerConfig, SessionConfig } from '@github/copilot-sdk';
import { webSearch, type SearchResult } from './web-search.js';
import { acceptance, isProviderBlock } from '../core/engine.js';
import { checkAgentResult, resultJsonSchema } from '../core/schema.js';
import { EFFORTS } from '../core/types.js';
import { addUsage } from '../core/usage.js';
import { checkCitations } from './evidence.js';
import { modelSettings } from './repertoire.js';
import type {
  AgentPause,
  CallUsage,
  SubmitOutcome,
  Complexity,
  ContextSplit,
  Role,
  TokenUsage,
  ToolCallRecord,
} from '../core/types.js';
import type {
  AgentRequest,
  AgentResponse,
  DraftRequest,
  Provider,
  ProviderEvent,
} from './provider.js';
import {
  buildAgentPrompt,
  buildIntegrationPrompt,
  decidePermission,
  KEEP_ANSWER,
  extractJson,
  SUBMIT_TOOL,
} from './provider.js';

export const DRAFT_TOOL = 'submit_draft';
export const WEB_SEARCH_TOOL = 'web_search';

export interface SessionLike {
  on(handler: (event: { type: string; data?: unknown }) => void): () => void;
  send(options: { prompt: string }): Promise<string>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface ClientLike {
  start(): Promise<void>;
  createSession(config: SessionConfig): Promise<SessionLike>;
  stop(): Promise<unknown>;
  getAuthStatus?(): Promise<{ isAuthenticated: boolean; login?: string; statusMessage?: string }>;
}

/** Copilot cannot be used as configured: no retry can help, so the run stops with this. */
export class SetupError extends Error {
  override name = 'SetupError';
}

/** What to do when no GitHub account is signed in for Copilot. */
export const SIGN_IN_HELP =
  'Copilot is not signed in on this machine. Run `npm run login` in a terminal (it signs in your GitHub account; Copilot access is required), or put COPILOT_GITHUB_TOKEN=<a fine-grained token with the "Copilot Requests" permission> in .env. Then run again. The offline demo (AI: Scripted) works without signing in.';

const NOT_SIGNED_IN =
  /No GitHub OAuth token|Copilot HMAC key|not authenticated|authentication required/i;
/** Signed in, but Copilot refuses the credential (no Copilot access, or a token that cannot use it). */
const REFUSED = /Authorization error|you may need to run \/login|\b401\b|Unauthorized/i;

/** The account's Copilot quota is used up: every model refuses until it resets. */
const QUOTA =
  /exceeded your (monthly )?quota|quota (has been |was )?exceeded|out of premium requests/i;

/** A rate limit (not the quota): it clears with time, so the session may be tried again. */
const RATE_LIMITED = /\b429\b|rate.?limit|too many requests/i;
const DEFAULT_RATE_LIMIT_DELAYS = [10_000, 30_000, 60_000] as const;

/** "retry after 20 seconds" / "Retry-After: 20" in the error: how long the service asks for. */
export function retryAfterMs(said: string): number | undefined {
  const m = /retry[- ]after:?\s*(\d+)\s*(ms|milliseconds?|s|sec|seconds?)?/i.exec(said);
  if (!m) return undefined;
  const n = Number(m[1]);
  return /^m/i.test(m[2] ?? '') ? n : n * 1000;
}

/** What to do when the Copilot quota is used up. */
export function quotaHelp(said: string): string {
  return `Your Copilot quota is used up, so no model will answer (Copilot said: ${said.replace(/^\[|\]$/g, '').trim()}). Wait for it to reset, or raise your premium-request budget in your GitHub Copilot settings (https://github.com/settings/copilot). Retrying cannot help. The offline demo (AI: Scripted) still works.`;
}

/** Copilot token variables, which the CLI would otherwise prefer over the signed-in account. */
export function withoutTokenVars(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const { COPILOT_GITHUB_TOKEN: _a, GH_TOKEN: _b, GITHUB_TOKEN: _c, ...rest } = env;
  return rest;
}

/** What to do when Copilot refuses the account that is signed in. */
/** Copilot was chosen where no sign-in may be used: say what to choose instead. */
export const NO_SIGNINS_HELP =
  "Copilot runs as the GitHub account signed in on the computer that runs Symphony, and that account is not used here (SYMPHONY_SIGNINS is off, or 'here' and this run comes from another computer). Choose AI: Local (the model server, SYMPHONY_MODEL_URL) or the offline demo; to use your own Copilot, run Symphony on your computer.";

/** A studio visitor's own GitHub account is not signed in (or no longer). */
export const VISITOR_SIGN_IN_HELP =
  'Your GitHub account is not signed in to Copilot in this studio: choose AI: GitHub Copilot and "Sign in with GitHub", then run again (or choose AI: Local, the model server, when there is one).';

export function refusedHelp(login?: string): string {
  return `Copilot refused the GitHub account signed in on this machine${login ? ` (${login})` : ''}. Check that it has Copilot (https://github.com/settings/copilot) and that your organization allows Copilot in the CLI, then run \`npm run login\` again. The offline demo (AI: Scripted) works without it.`;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface Tier {
  readonly model: string;
  readonly effort?: ReasoningEffort;
}

/** Default model per complexity tier (overridable with SYMPHONY_TIERS). */
export const DEFAULT_TIERS: Readonly<Record<Complexity, Tier>> = {
  1: { model: 'claude-haiku-5.5', effort: 'low' },
  2: { model: 'claude-sonnet-5', effort: 'medium' },
  3: { model: 'claude-sonnet-5.5', effort: 'high' },
  4: { model: 'claude-opus-5.5', effort: 'xhigh' },
};

/** Parse "1=model:effort,2=model,..." into tiers. */
export function parseTiers(spec: string | undefined): Partial<Record<Complexity, Tier>> {
  const out: Partial<Record<Complexity, Tier>> = {};
  for (const part of (spec ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = /^([1-4])\s*=\s*([^:\s]+)(?::(low|medium|high|xhigh))?$/.exec(part);
    if (!m) throw new Error(`invalid tier '${part}' (expected N=model[:low|medium|high|xhigh])`);
    out[Number(m[1]) as Complexity] = {
      model: m[2]!,
      ...(m[3] ? { effort: m[3] as ReasoningEffort } : {}),
    };
  }
  return out;
}

/** "claude-opus-5.5:high" → the model and its effort; no effort keeps the tier's. */
export function splitModelEffort(spec: string): Tier {
  const m = /^(.+):(low|medium|high|xhigh)$/.exec(spec.trim());
  return m ? { model: m[1]!, effort: m[2] as ReasoningEffort } : { model: spec.trim() };
}

export interface CopilotProviderOptions {
  /** Forces one model for every tier (overrides `tiers`). */
  readonly model?: string;
  /** Model per complexity tier; defaults to DEFAULT_TIERS. */
  readonly tiers?: Partial<Record<Complexity, Tier>>;
  /** For steps that want another model family (otherModel); default gpt-6.1-sol. */
  readonly alternateModel?: string;
  /**
   * Per step id, the model to use instead of the tier's, as "model" or "model:effort" (a trial:
   * one step on another model or effort). Without an effort the step keeps its tier's.
   */
  readonly nodeModels?: Readonly<Record<string, string>>;
  /** Waits before retrying a session a rate limit stopped (default 10 s, 30 s, 60 s). */
  readonly rateLimitDelaysMs?: readonly number[];
  /** After a rejected submit_result, the AI may resend only the fields it changes. */
  readonly deltaRepair?: boolean;
  /** A model profile named outright for every step (SYMPHONY_MODEL_PROFILE), "name:variant" for a trial. */
  readonly modelProfile?: string;
  /** The profiles steps resolve theirs from (default: the built-in ones). */
  readonly profiles?: readonly ModelProfile[];
  /** The step's fixed instructions go in the system message, the input in the prompt. */
  readonly headerInSystem?: boolean;
  /**
   * End the session when the model turn that made a valid submit_result ends, instead of
   * letting the model answer "stop now" with one more call. Parallel submissions in that
   * turn still count (the last valid one wins); a revision in a later turn is given up.
   */
  readonly endOnSubmit?: boolean;
  /** false: ignore the steps' maxEffort and play each tier's own effort. */
  readonly effortCaps?: boolean;
  /**
   * Leave out the CLI tools no step uses (LOCAL_EXCLUDED_TOOLS) on every session: each call sends
   * every tool's schema, and the whole conversation is sent again on each call of a step.
   */
  readonly leanTools?: boolean;
  /**
   * Tool output above this many bytes goes to a temp file the AI reads in parts, not into the
   * conversation (the SDK's largeOutput; its default is 51200). Each later call of the step sends
   * what earlier tools returned again, so a big file view is paid for on every call after it.
   */
  readonly toolOutputBytes?: number;
  readonly workingDirectory?: string;
  /** MCP servers connected to nodes with the 'mcp' capability. */
  readonly mcpServers?: Readonly<Record<string, MCPServerConfig>>;
  /** Backend for the web_search tool (nodes with the 'web' capability). */
  readonly webSearch?: (query: string, signal: AbortSignal) => Promise<readonly SearchResult[]>;
  readonly gitHubToken?: string;
  /**
   * Every step on a model server of your own (OpenAI-compatible, e.g. vLLM on a Tenstorrent
   * machine) instead of Copilot: no GitHub sign-in is used. `model` unset: the first one the
   * server lists (GET {baseUrl}/models).
   */
  readonly localModel?: {
    readonly baseUrl: string;
    readonly apiKey?: string;
    readonly model?: string;
    /** Copilot when the server does not answer (only with sign-ins allowed). */
    readonly fallback?: boolean;
    /** How long to wait for it to answer GET /models (default 5 s). */
    readonly probeMs?: number;
  };
  /**
   * false: steps run with none of the host's credentials (runtime/signins.ts).
   */
  readonly signIns?: boolean;
  /**
   * Copilot as the account signed in at this Copilot home (a studio visitor's own sign-in,
   * runtime/accounts.ts), never the host's: with sign-ins off, only Copilot itself is allowed.
   */
  readonly copilotHome?: string;
  /** Where the token was set (e.g. TOKEN), named in messages when Copilot refuses it. */
  readonly gitHubTokenSource?: string;
  /** Safety net per call; default a minute after the step limit the driver enforces (limits.ts). */
  readonly timeoutMs?: number;
  /** Builds the SDK client; `gitHubToken` is undefined when using the signed-in GitHub user. */
  readonly clientFactory?: (auth: { readonly gitHubToken?: string }) => ClientLike;
  readonly clock?: () => string;
}

interface SessionRun {
  readonly prompt: string;
  /** Appended to the system message (headerInSystem). */
  readonly system?: string;
  /** Rate-limit waits so far for this session (each one starts it again). */
  readonly rateLimitWaits?: number;
  readonly role: Role;
  readonly tools: readonly ReturnType<typeof defineTool>[];
  readonly onlyCustomTools: boolean;
  /** Where the session works instead of the workspace (a sandbox step's throwaway copy). */
  readonly cwd?: string;
  /** The run's scratch folder: the one place a read-only step's downloads may go. */
  readonly scratchDir?: string;
  readonly mcpServers?: Readonly<Record<string, MCPServerConfig>>;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  /** Tier the model came from; re-resolved if the client changes (token fallback). */
  readonly complexity?: Complexity;
  readonly signal: AbortSignal;
  readonly onEvent: (e: ProviderEvent) => void;
  /** The submit_result outcomes since the last model call; each call is tagged with them. */
  readonly takeSubmits?: () => SubmitOutcome[];
  /** Asked when a model turn ends: true ends the session there (endOnSubmit). */
  readonly endAfterTurn?: () => boolean;
  /** Asked when a model call is reported: true ends the session there (endAt 'result'). */
  readonly endAfterResult?: () => boolean;
  /** The step's model profile: what it sets overrides the run's own settings. */
  readonly profile?: ModelProfile;
}

/** '@github/copilot-sdk@x.y.z', read once from the installed package. */
const SDK = (() => {
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve('@github/copilot-sdk')));
    for (let i = 0; i < 4; i++, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === '@github/copilot-sdk') return `${pkg.name}@${pkg.version}`;
      } catch {
        // keep walking up
      }
    }
  } catch {
    // not resolvable (e.g. bundled): leave it out
  }
  return undefined;
})();

export const SAMPLING_NOTE =
  'provider default: the Copilot SDK does not expose seed or temperature; use classical mode (recorded answers) for identical notes';

const DEFAULT_ALTERNATE = 'gpt-6.1-sol';
/** 'claude-sonnet-5' -> 'claude'. */
const family = (model: string) => model.split('-')[0];

/** System prompt for sessions with only Symphony's own tools (no workspace, files or shell). */
/**
 * CLI tools no Symphony step uses. A local model gets every request with each tool's schema,
 * and a smaller model picks from a shorter list more reliably.
 */
export const LOCAL_EXCLUDED_TOOLS = [
  'task',
  'list_agents',
  'read_agent',
  'skill',
  'sql',
  'list_bash',
] as const;

export const ISOLATED_SYSTEM = [
  'You work on one step of a deterministic workflow, inside a session with no workspace, files or shell.',
  'Use only the tools you are given (always submit_result; web_search and web_fetch when listed).',
  'Reason only from what the user message gives you and what those tools return. Never invent facts, file contents, line numbers or citations; say what you do not know.',
  'Finish by calling submit_result exactly once with the requested JSON. Make one tool call at a time, never several in parallel. Tool arguments are JSON values: `updates` is a JSON object (not a string) with exactly the listed keys, and lists are JSON arrays.',
].join('\n');

/** The system message of a profile that sends the step alone (system: 'symphony-only'). */
export const STEP_ONLY_SYSTEM = [
  'You work on one step of a deterministic workflow, in the workspace named below, with the tools you are given.',
  'Finish by calling submit_result exactly once with the requested JSON. Tool arguments are JSON values.',
].join('\n');

/** The profile's notes for one step, after its prompt. */
const withNotes = (prompt: string, notes: readonly string[]): string =>
  notes.length === 0
    ? prompt
    : `${prompt}\n\n## For this model\n${notes.map((n) => `- ${n}`).join('\n')}`;

const checkErrors = (c: { ok: boolean; errors?: readonly string[] }) =>
  c.ok ? [] : [...(c.errors ?? [])];

/**
 * Repair the commonest malformed submission before judging it: `updates` (or the
 * whole result) sent as a JSON string instead of an object.
 */
function parseObject(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    const o = JSON.parse(v) as unknown;
    return o && typeof o === 'object' && !Array.isArray(o) ? o : v;
  } catch {
    return v;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const tryObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const o = JSON.parse(text) as unknown;
    return isRecord(o) ? o : undefined;
  } catch {
    return undefined;
  }
};

/** `<parameter name="k">value` blocks (the AI wrote tool-call markup into a string). */
function fromParameterMarkup(text: string): Record<string, unknown> | undefined {
  const blocks = [
    ...text.matchAll(
      /<parameter name="([\w-]+)">\s*([\s\S]*?)\s*(?:<\/parameter>|(?=<parameter name=")|$)/g,
    ),
  ];
  if (blocks.length === 0) return undefined;
  return Object.fromEntries(
    blocks.map(([, key, value]) => {
      try {
        return [key, JSON.parse(value!) as unknown];
      } catch {
        return [key, value];
      }
    }),
  );
}

/** Trailing commas before a closing bracket or at the end (the commonest near-JSON slip). */
const withoutTrailingCommas = (t: string) => t.replace(/,(\s*[}\]])/g, '$1').replace(/,\s*$/, '');

/**
 * `updates` sent as text, repaired deterministically (recorded Claude payloads):
 * the whole result with its `{"updates":` cut off, sometimes also its last `}`; an
 * object never closed or closed once too often, its other fields sent beside it;
 * trailing commas; or tool-call markup. Returns the updates and, when the text held
 * the whole result, its other parts. The schema still judges whatever comes out.
 */
function repairUpdates(
  text: string,
): { updates: Record<string, unknown>; rest: Record<string, unknown> } | undefined {
  for (const t of [text, withoutTrailingCommas(text)]) {
    const asIs = tryObject(t);
    if (asIs) return { updates: asIs, rest: {} };
    for (const whole of [`{"updates":${t}`, `{"updates":${t}}`]) {
      const o = tryObject(whole);
      if (o && isRecord(o.updates)) {
        const { updates, ...rest } = o;
        return { updates, rest };
      }
    }
    const closed = tryObject(`${t}}`) ?? tryObject(t.replace(/}\s*$/, ''));
    if (closed) return { updates: closed, rest: {} };
  }
  const markup = fromParameterMarkup(text);
  return markup ? { updates: markup, rest: {} } : undefined;
}

/** A verdict sent as JSON text or as tool-call markup, as an object. */
/** A verdict's fields read one by one from text that is not valid JSON (an unescaped quote, cut short). */
function verdictFields(text: string): Record<string, unknown> | undefined {
  const outcome = /"outcome"\s*:\s*"(applied|failed|skipped)"/.exec(text)?.[1];
  if (!outcome) return undefined;
  const confidence = /"confidence"\s*:\s*"?([0-9.]+)/.exec(text)?.[1];
  const stop = /"shouldTerminate"\s*:\s*"?(true|false)/.exec(text)?.[1];
  const reason = /"reason"\s*:\s*"([\s\S]*?)"?\s*[,}]?\s*$/.exec(text)?.[1];
  return {
    outcome,
    ...(confidence ? { confidence: Number(confidence) } : {}),
    ...(stop ? { shouldTerminate: stop === 'true' } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * A verdict in the shapes models send it: as a JSON string (even a broken one), with "true"
 * or "0.8" as text, or without shouldTerminate (which only aborts the whole run when asked for,
 * so its absence means false). An outcome that cannot be read is left for the schema to reject.
 */
function repairVerdict(v: unknown): unknown {
  const o =
    typeof v === 'string' ? (tryObject(v) ?? fromParameterMarkup(v) ?? verdictFields(v)) : v;
  if (!isRecord(o)) return v;
  const { shouldTerminate: stop, confidence } = o;
  return {
    ...o,
    ...(typeof confidence === 'string' &&
    confidence.trim() !== '' &&
    !Number.isNaN(Number(confidence))
      ? { confidence: Number(confidence) }
      : {}),
    shouldTerminate: stop === true || stop === 'true',
  };
}

const RESULT_KEYS = new Set(['updates', 'verdict', 'next']);
const VERDICT_KEYS = new Set(['outcome', 'confidence', 'shouldTerminate', 'reason']);

/**
 * Repair the shapes a submission arrives in before the schema judges it: the
 * result or `updates` as a JSON string, `updates` as broken text (repairUpdates),
 * update fields sent beside `updates`, verdict fields sent beside `verdict`'s place.
 * Anything still wrong is left for the schema check to reject.
 */
export function normalizeSubmission(raw: unknown): unknown {
  const r = parseObject(raw);
  if (!isRecord(r) || !('updates' in r)) return r;
  let updates = parseObject(r.updates);
  let outer: Record<string, unknown> = r;
  if (typeof updates === 'string') {
    const repaired = repairUpdates(updates);
    if (!repaired) return { ...r, updates };
    updates = repaired.updates;
    outer = { ...repaired.rest, ...r };
  }
  if (!isRecord(updates)) return { ...outer, updates };
  // verdict and next can never be state fields: inside updates, they were misplaced.
  const { verdict: innerVerdict, next: innerNext, ...fields } = updates;
  if (outer.verdict === undefined && innerVerdict !== undefined)
    outer = { ...outer, verdict: innerVerdict };
  if (outer.next === undefined && innerNext !== undefined) outer = { ...outer, next: innerNext };
  const strays = Object.entries(outer).filter(([k]) => !RESULT_KEYS.has(k) && !VERDICT_KEYS.has(k));
  const flatVerdict = Object.fromEntries(
    Object.entries(outer).filter(([k]) => VERDICT_KEYS.has(k)),
  );
  const verdict =
    repairVerdict(outer.verdict) ?? (Object.keys(flatVerdict).length > 0 ? flatVerdict : undefined);
  return {
    // Fields named in updates win over strays of the same name.
    updates: { ...Object.fromEntries(strays), ...fields },
    ...(verdict !== undefined ? { verdict } : {}),
    ...('next' in outer ? { next: outer.next } : {}),
  };
}

/** A key a model adds to explain a field (`_check`, `queries_note`, `hypothesesNote`). */
const ANNOTATION_KEY = /^_|[_-]?(note|notes|comment|comments)$/i;

/**
 * Drop the annotations a model adds beside the fields it may write: they explain an answer,
 * they are not part of it. Any other unknown field is left for the schema to reject.
 */
export function withoutAnnotations(raw: unknown, writable: readonly string[]): unknown {
  if (!isRecord(raw) || !isRecord(raw.updates)) return raw;
  const kept = Object.entries(raw.updates).filter(
    ([k]) => writable.includes(k) || !ANNOTATION_KEY.test(k),
  );
  return { ...raw, updates: Object.fromEntries(kept) };
}

/** Keep the record small: optional measurements the provider never reported are left out. */
/** What one session produced. */
interface SessionOutput {
  readonly output: string;
  readonly toolCalls: ToolCallRecord[];
  readonly model?: string;
  readonly usage?: TokenUsage;
  readonly calls?: readonly CallUsage[];
  readonly context?: ContextSplit;
  readonly rateLimitWaits?: number;
}

const submitsOf = (o: SubmitOutcome[] | undefined): { submits?: SubmitOutcome[] } =>
  o?.length ? { submits: o } : {};

/** Update fields the earlier answer filled that the next one empties. */
export function emptiedFields(earlier: unknown, next: unknown): string[] {
  const a = isRecord(earlier) && isRecord(earlier.updates) ? earlier.updates : {};
  const b = isRecord(next) && isRecord(next.updates) ? next.updates : {};
  return Object.keys(b).filter(
    (k) => hasContent({ updates: { [k]: a[k] } }) && !hasContent({ updates: { [k]: b[k] } }),
  );
}

function withoutZeros(u: TokenUsage): TokenUsage {
  const out: Record<string, number> = {};
  for (const [key, v] of Object.entries(u))
    if (
      v !== 0 ||
      ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens'].includes(key)
    )
      out[key] = v as number;
  return out as unknown as TokenUsage;
}

/** Whether an answer says anything: some text, list or object in its updates is filled. */
export function hasContent(result: unknown): boolean {
  const updates = isRecord(result) ? result.updates : undefined;
  if (!isRecord(updates)) return false;
  return Object.values(updates).some((v) =>
    typeof v === 'string'
      ? v.trim() !== ''
      : Array.isArray(v)
        ? v.length > 0
        : isRecord(v) && Object.keys(v).length > 0,
  );
}

const INPUT_HEADING = '\n## Input (current workflow state you may use)';

/**
 * The prompt split for headerInSystem: the step's fixed instructions (role, rules, directive,
 * goal) and the rest (input, files, feedback). No input heading: all of it is the prompt.
 */
export function splitHeader(prompt: string): [string | undefined, string] {
  const at = prompt.indexOf(INPUT_HEADING);
  return at < 0 ? [undefined, prompt] : [prompt.slice(0, at).trim(), prompt.slice(at + 1)];
}

/** A corrected submission over the rejected one: the fields it sends replace the old ones. */
export function mergeSubmission(previous: unknown, next: unknown): unknown {
  if (!isRecord(previous) || !isRecord(next)) return next;
  const updates =
    isRecord(previous.updates) && isRecord(next.updates)
      ? { ...previous.updates, ...next.updates }
      : (next.updates ?? previous.updates);
  return { ...previous, ...next, updates };
}

/** In-session retries of a malformed submit_result before the engine judges it. */
const MAX_SUBMIT_CORRECTIONS = 2;

const abortError = () => new DOMException('aborted', 'AbortError');

export class CopilotProvider implements Provider {
  /** 'local' on your model server: its recorded answers are never replayed as Copilot's. */
  get name(): 'copilot' | 'local' {
    return this.opts.localModel ? 'local' : 'copilot';
  }
  private readonly opts: CopilotProviderOptions;
  private client: ClientLike | undefined;
  private starting: Promise<ClientLike> | undefined;
  /** Set once the configured token is rejected; from then on the signed-in user is used. */
  private tokenRejected = false;

  constructor(opts: CopilotProviderOptions = {}) {
    this.opts = opts;
  }

  private ensureClient(): Promise<ClientLike> {
    if (this.client) return Promise.resolve(this.client);
    this.starting ??= (async () => {
      const local = (await this.local()) !== undefined;
      const home = this.opts.copilotHome;
      // A visitor's runs never use a token of the host's.
      const token = this.tokenRejected || local || home ? undefined : this.opts.gitHubToken;
      const auth = token ? { gitHubToken: token } : {};
      // What the steps' commands inherit: none of the host's credentials when sign-ins are off.
      const base =
        this.opts.signIns === false ? signInFreeEnv(process.env) : withoutTokenVars(process.env);
      const env = home ? { ...base, COPILOT_HOME: home } : base;
      const client =
        this.opts.clientFactory?.(auth) ??
        (new CopilotClient(
          token
            ? { ...auth, env: this.opts.signIns === false ? env : process.env }
            : // The CLI prefers token variables over a sign-in: hide them so the sign-in is used.
              // A local model needs no sign-in at all.
              { useLoggedInUser: !local, env },
        ) as unknown as ClientLike);
      await client.start();
      this.client = client;
      return client;
    })();
    return this.starting;
  }

  /** How to get Copilot working for whoever this run plays as. */
  private signInHelp(): string {
    if (this.opts.copilotHome) return VISITOR_SIGN_IN_HELP;
    return this.opts.signIns === false ? NO_SIGNINS_HELP : SIGN_IN_HELP;
  }

  private signInChecked = false;

  /** Who Copilot runs as here, or why it cannot run (no GitHub account signed in). */
  async authStatus(): Promise<{
    signedIn: boolean;
    login?: string;
    message: string;
    /** The token variable used instead of the signed-in account, when one is set. */
    tokenSource?: string;
  }> {
    const local = this.opts.localModel;
    if (local) {
      try {
        if (await this.local())
          return { signedIn: true, message: `local model server ${local.baseUrl}` };
      } catch (e) {
        return { signedIn: false, message: (e as Error).message };
      }
      // It did not answer: Copilot instead, as below.
    }
    // Sign-ins off means nobody's account: Copilot would run as whoever is signed in here.
    if (this.opts.signIns === false && !this.opts.copilotHome)
      return { signedIn: false, message: NO_SIGNINS_HELP };
    const client = await this.ensureClient();
    const source =
      this.opts.gitHubToken && !this.tokenRejected && this.opts.gitHubTokenSource
        ? { tokenSource: this.opts.gitHubTokenSource }
        : {};
    if (!client.getAuthStatus)
      return { signedIn: true, message: 'unknown (not reported)', ...source };
    const s = await client.getAuthStatus();
    return s.isAuthenticated
      ? {
          signedIn: true,
          ...(s.login ? { login: s.login } : {}),
          message: s.statusMessage ?? '',
          ...source,
        }
      : { signedIn: false, message: SIGN_IN_HELP, ...source };
  }

  private async runSession(run: SessionRun): Promise<SessionOutput> {
    if (run.signal.aborted) throw abortError();
    const onLocal = await this.local();
    if (this.fellBack) {
      run.onEvent({ type: 'info', text: this.fellBack });
      this.fellBack = undefined;
    }
    if (!this.signInChecked) {
      let status = await this.authStatus().catch(() => undefined);
      // A configured token that is not accepted: try the account signed in on this machine.
      if (status && !status.signedIn && this.opts.gitHubToken && !this.tokenRejected) {
        this.tokenRejected = true;
        run.onEvent({
          type: 'info',
          text: `the token in ${this.opts.gitHubTokenSource ?? 'your settings'} is not signed in to Copilot; using the GitHub account signed in on this machine instead`,
        });
        await this.dropClient();
        status = await this.authStatus().catch(() => undefined);
      }
      if (status && !status.signedIn) throw new SetupError(this.signInHelp());
      this.signInChecked = status !== undefined;
    }
    const client = await this.ensureClient();
    if (run.signal.aborted) throw abortError();
    const toolCalls: ToolCallRecord[] = [];
    const local = onLocal ? this.opts.localModel : undefined;
    const config: SessionConfig = {
      ...(run.model ? { model: run.model } : {}),
      ...(run.effort && !local && run.profile?.session.effort !== 'none'
        ? { reasoningEffort: run.effort }
        : {}),
      ...(local
        ? {
            provider: {
              type: 'openai' as const,
              baseUrl: local.baseUrl,
              ...(local.apiKey ? { apiKey: local.apiKey } : {}),
            },
          }
        : {}),
      ...((run.cwd ?? this.opts.workingDirectory)
        ? { workingDirectory: run.cwd ?? this.opts.workingDirectory }
        : {}),
      tools: [...run.tools],
      ...(run.onlyCustomTools
        ? {
            availableTools: run.tools.reduce((set, t) => set.addCustom(t.name), new ToolSet()),
            // The SDK's own system prompt (~4k tokens) is about workspace tools this
            // session cannot use; a short one says what it can do.
            systemMessage: {
              mode: 'replace',
              content: run.system ? `${ISOLATED_SYSTEM}\n\n${run.system}` : ISOLATED_SYSTEM,
            },
          }
        : {
            excludedTools:
              (run.profile?.session.tools ?? (local || this.opts.leanTools ? 'lean' : 'sdk')) ===
              'lean'
                ? [...LOCAL_EXCLUDED_TOOLS]
                : ['task'],
            ...(run.profile?.prompt.system === 'symphony-only'
              ? {
                  systemMessage: {
                    mode: 'replace',
                    content: [STEP_ONLY_SYSTEM, run.system].filter(Boolean).join('\n\n'),
                  },
                }
              : run.system
                ? { systemMessage: { mode: 'append', content: run.system } }
                : {}),
          }),
      ...(run.mcpServers && Object.keys(run.mcpServers).length > 0
        ? { mcpServers: { ...run.mcpServers } }
        : {}),
      skipCustomInstructions: true,
      ...(this.opts.toolOutputBytes
        ? { largeOutput: { enabled: true, maxSizeBytes: this.opts.toolOutputBytes } }
        : {}),
      onPermissionRequest: (request) => {
        const decision = decidePermission(
          run.role,
          request as Parameters<typeof decidePermission>[1],
          { scratchDir: run.scratchDir },
        );
        run.onEvent({
          type: 'permission',
          kind: request.kind,
          allowed: decision.allowed,
          detail: decision.reason,
        });
        if (!decision.allowed) toolCalls.push({ name: request.kind, denied: decision.reason });
        return decision.allowed
          ? { kind: 'approve-once' }
          : { kind: 'reject', feedback: decision.reason };
      },
    };
    let session: SessionLike;
    try {
      session = await client.createSession(config);
    } catch (e) {
      const msg = (e as Error).message;
      if (!/auth/i.test(msg)) throw e;
      if (this.opts.gitHubToken && !this.tokenRejected) {
        // The configured token is bad: fall back to the signed-in GitHub user (VS Code / Copilot CLI / gh login).
        this.tokenRejected = true;
        run.onEvent({
          type: 'info',
          text: 'Configured token was rejected; falling back to your signed-in GitHub user.',
        });
        await this.dropClient();
        if (run.complexity === undefined) return this.runSession(run);
        // The new account may offer different models: resolve the tier again.
        const tier = await this.modelFor(run.complexity);
        if (tier.note) run.onEvent({ type: 'info', text: tier.note });
        const { model: _m, effort: _e, ...rest } = run;
        return this.runSession({
          ...rest,
          ...(tier.model ? { model: tier.model } : {}),
          ...(tier.effort ? { effort: tier.effort } : {}),
        });
      }
      throw new Error(
        `${msg}. ${
          this.tokenRejected
            ? 'Both the configured token and your signed-in GitHub user were rejected: sign in with VS Code, the Copilot CLI or `gh auth login`, or fix GITHUB_TOKEN / TOKEN in .env.'
            : 'Sign in with VS Code, the Copilot CLI or `gh auth login`, or set GITHUB_TOKEN in .env.'
        }`,
        { cause: e },
      );
    }
    let output = '';
    let model: string | undefined;
    let failure: string | undefined;
    const usage = {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0,
      cacheWriteTokens: 0,
      apiMs: 0,
      firstTokenMs: 0,
      premiumRequests: 0,
      nanoAiu: 0,
      compactions: 0,
    };
    const names = new Map<string, string>();
    const calls: CallUsage[] = [];
    let context: ContextSplit | undefined;
    let ended = false;
    let settle!: () => void;
    const idle = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const off = session.on((event) => {
      const d = (event.data ?? {}) as Record<string, unknown>;
      switch (event.type) {
        case 'assistant.message_delta':
          run.onEvent({ type: 'delta', text: String(d.deltaContent ?? '') });
          break;
        case 'assistant.reasoning_delta':
          run.onEvent({ type: 'reasoning', text: String(d.deltaContent ?? '') });
          break;
        case 'assistant.message':
          if (typeof d.content === 'string' && d.content) {
            output += (output ? '\n' : '') + d.content;
            run.onEvent({ type: 'message', text: d.content });
          }
          if (typeof d.model === 'string') model = d.model;
          break;
        case 'tool.execution_start': {
          const id = String(d.toolCallId ?? '');
          const name = String(d.toolName ?? 'tool');
          names.set(id, name);
          toolCalls.push({ name, args: d.arguments });
          run.onEvent({ type: 'tool-start', id, name, args: d.arguments });
          break;
        }
        case 'tool.execution_complete': {
          const id = String(d.toolCallId ?? '');
          run.onEvent({
            type: 'tool-end',
            id,
            name: names.get(id) ?? 'tool',
            ok: d.success === true,
          });
          break;
        }
        case 'assistant.usage': {
          const n = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : 0);
          usage.calls += 1;
          usage.inputTokens += n('inputTokens');
          usage.outputTokens += n('outputTokens');
          usage.cacheReadTokens += n('cacheReadTokens');
          usage.reasoningTokens += n('reasoningTokens');
          usage.cacheWriteTokens += n('cacheWriteTokens');
          usage.apiMs += n('duration');
          usage.firstTokenMs += n('timeToFirstTokenMs');
          usage.premiumRequests += n('cost');
          // What Copilot billed this call: against its cached tokens, how caching is charged.
          const aiu =
            Number((d.copilotUsage as { totalNanoAiu?: unknown } | undefined)?.totalNanoAiu ?? 0) ||
            0;
          usage.nanoAiu += aiu;
          calls.push(
            Object.assign(
              {
                inputTokens: n('inputTokens'),
                outputTokens: n('outputTokens'),
                cacheReadTokens: n('cacheReadTokens'),
              },
              n('cacheWriteTokens') ? { cacheWriteTokens: n('cacheWriteTokens') } : {},
              n('duration') ? { ms: n('duration') } : {},
              aiu ? { nanoAiu: aiu } : {},
              // The SDK runs a call's tools before it reports the call's usage.
              submitsOf(run.takeSubmits?.()),
            ),
          );
          if (!ended && run.endAfterResult?.()) {
            ended = true;
            run.onEvent({
              type: 'info',
              text: 'answer recorded: ending the session at the result, without a closing call',
            });
            void session.abort().catch(() => {});
            settle();
          }
          break;
        }
        case 'assistant.turn_end':
          if (!ended && run.endAfterTurn?.()) {
            ended = true;
            run.onEvent({
              type: 'info',
              text: 'answer recorded: ending the session without a closing call',
            });
            void session.abort().catch(() => {});
            settle();
          }
          break;
        case 'session.usage_info': {
          // The first split only: what the session started with (later ones grow with the talk).
          if (context) break;
          const n = (k: string) => (typeof d[k] === 'number' ? { [k]: d[k] as number } : {});
          context = Object.assign(
            {},
            n('systemTokens'),
            n('toolDefinitionsTokens'),
            n('conversationTokens'),
            n('tokenLimit'),
          );
          break;
        }
        case 'session.compaction_complete':
          usage.compactions += 1;
          run.onEvent({ type: 'info', text: 'the conversation was compacted to fit the context' });
          break;
        case 'session.error':
          // Ending the session on purpose (endOnSubmit) is not a failure.
          if (ended) break;
          failure = String(d.message ?? 'session error');
          run.onEvent({ type: 'info', text: `error: ${failure}` });
          settle();
          break;
        case 'session.idle':
          settle();
          break;
      }
    });
    const onAbort = () => {
      void session.abort().catch(() => {});
      settle();
    };
    run.signal.addEventListener('abort', onAbort, { once: true });
    if (run.signal.aborted) {
      // Stop arrived while the session was being created: never send the prompt.
      off();
      run.signal.removeEventListener('abort', onAbort);
      await session.disconnect().catch(() => {});
      throw abortError();
    }
    // The driver times steps (and may let a human keep one going); this is only a backstop.
    const timeoutMs = this.opts.timeoutMs;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            failure = `timed out after ${timeoutMs} ms`;
            void session.abort().catch(() => {});
            settle();
          }, timeoutMs);
    try {
      await session.send({ prompt: run.prompt });
      await idle;
    } finally {
      clearTimeout(timer);
      run.signal.removeEventListener('abort', onAbort);
      off();
      await session.disconnect().catch(() => {});
    }
    if (run.signal.aborted) {
      // Stopped at the time limit: what the AI already submitted still counts.
      if (run.signal.reason !== KEEP_ANSWER) throw abortError();
      failure = 'stopped at the time limit; what it had submitted is kept';
      run.onEvent({ type: 'info', text: failure });
    }
    if (failure && !output) output = `[${failure}]`;
    // Without a GitHub account the CLI answers with an error message, not a model reply.
    if (toolCalls.length === 0 && NOT_SIGNED_IN.test(output)) throw new SetupError(SIGN_IN_HELP);
    if (toolCalls.length === 0 && REFUSED.test(output)) return this.refused(run, output);
    if (toolCalls.length === 0 && QUOTA.test(output)) throw new SetupError(quotaHelp(output));
    // Stopped by a rate limit before it did anything: nothing is lost by starting again later.
    const waits = run.rateLimitWaits ?? 0;
    const delays = this.opts.rateLimitDelaysMs ?? DEFAULT_RATE_LIMIT_DELAYS;
    if (toolCalls.length === 0 && failure && RATE_LIMITED.test(output) && waits < delays.length) {
      const ms = Math.min(retryAfterMs(output) ?? delays[waits]!, 120_000);
      run.onEvent({
        type: 'info',
        text: `rate limited (${failure}); trying again in ${Math.round(ms / 1000)}s (${waits + 1}/${delays.length})`,
      });
      await new Promise<void>((done, fail) => {
        const stop = () => {
          clearTimeout(t);
          fail(abortError());
        };
        const t = setTimeout(() => {
          run.signal.removeEventListener('abort', stop);
          done();
        }, ms);
        if (run.signal.aborted) stop();
        else run.signal.addEventListener('abort', stop, { once: true });
      });
      return this.runSession({ ...run, rateLimitWaits: waits + 1 });
    }
    return {
      output,
      toolCalls,
      ...(waits ? { rateLimitWaits: waits } : {}),
      ...(model ? { model } : {}),
      ...(usage.calls ? { usage: withoutZeros(usage), calls } : {}),
      ...(context ? { context } : {}),
    };
  }

  /** Resolve the model and reasoning effort for a tier, checked against the models available. */
  async modelFor(
    complexity: Complexity,
  ): Promise<{ model?: string; effort?: ReasoningEffort; note?: string }> {
    {
      const onLocal = await this.local();
      if (onLocal) return { model: onLocal.model };
    }
    const available = await this.availableModels();
    const forced = this.opts.model;
    if (forced && (!available || available.has(forced))) return { model: forced };
    // A forced model this account cannot use would fail every call: fall back to the tiers.
    const skipped = forced ? `model '${forced}' (MODEL) is not available to you; ` : '';
    const tier = { ...DEFAULT_TIERS, ...this.opts.tiers }[complexity];
    if (available && !available.has(tier.model)) {
      return {
        note: `${skipped}tier ${complexity} model '${tier.model}' is not available to you; using the default model`,
      };
    }
    const efforts = available?.get(tier.model);
    const effort =
      tier.effort && (!efforts || efforts.includes(tier.effort)) ? tier.effort : undefined;
    return {
      model: tier.model,
      ...(effort ? { effort } : {}),
      ...(skipped ? { note: `${skipped}using tier ${complexity} '${tier.model}'` } : {}),
    };
  }

  /** The model and effort this step will ask for: replay reuses only answers recorded with them. */
  async requested(pause: AgentPause): Promise<string> {
    const tier = await this.tierFor(pause);
    return modelSettings(tier.model, tier.effort);
  }

  /** The one model profile for a step played on `model`: named outright, else matched, else the default for where it runs. */
  private async profileOf(model: string | undefined): Promise<ResolvedProfile> {
    const onLocal = await this.local();
    return profileFor(
      {
        model: model ?? onLocal?.model ?? '',
        local: onLocal !== undefined,
        ...(this.opts.modelProfile ? { forced: this.opts.modelProfile } : {}),
      },
      this.opts.profiles,
    );
  }

  /** The step's model: its own when nodeModels names one (and it is available), else the tier's. */
  private async tierFor(
    pause: AgentPause,
  ): Promise<{ model?: string; effort?: ReasoningEffort; note?: string }> {
    // One model serves every step: tiers, step overrides and efforts are Copilot's.
    {
      const onLocal = await this.local();
      if (onLocal) return { model: onLocal.model };
    }
    const spec = this.opts.nodeModels?.[pause.nodeId];
    const t = spec ? await this.ownModel(pause, spec) : await this.tierModel(pause);
    // An effort named for the step is played as named; any other is capped by its maxEffort.
    const named = spec ? splitModelEffort(spec) : undefined;
    return named?.effort && t.model === named.model ? t : this.capped(pause, t);
  }

  private tierModel(pause: AgentPause) {
    return pause.otherModel ? this.otherFamily(pause.complexity) : this.modelFor(pause.complexity);
  }

  /** The effort lowered to the step's maxEffort, when the model offers that effort. */
  private async capped(
    pause: AgentPause,
    t: { model?: string; effort?: ReasoningEffort; note?: string },
  ): Promise<{ model?: string; effort?: ReasoningEffort; note?: string }> {
    const cap = pause.maxEffort;
    if (!cap || this.opts.effortCaps === false || !t.effort) return t;
    if (EFFORTS.indexOf(t.effort) <= EFFORTS.indexOf(cap)) return t;
    const efforts = t.model ? (await this.availableModels())?.get(t.model) : undefined;
    if (efforts && !efforts.includes(cap)) return t;
    const note = `${pause.nodeId}: effort ${cap}, not ${t.effort} (maxEffort)`;
    return { ...t, effort: cap, note: t.note ? `${t.note}; ${note}` : note };
  }

  private async ownModel(
    pause: AgentPause,
    spec: string,
  ): Promise<{ model?: string; effort?: ReasoningEffort; note?: string }> {
    const own = splitModelEffort(spec);
    const available = await this.availableModels();
    const tier = await this.modelFor(pause.complexity);
    if (!available || available.has(own.model)) {
      const want = own.effort ?? tier.effort;
      const efforts = available?.get(own.model);
      const effort = want && (!efforts || efforts.includes(want)) ? want : undefined;
      return {
        model: own.model,
        ...(effort ? { effort } : {}),
        note: `${pause.nodeId} on ${own.model}${effort ? ` (${effort})` : ''} (nodeModels)${want && !effort ? `; ${own.model} has no '${want}' effort, so its default is used` : ''}`,
      };
    }
    return {
      ...tier,
      note: `model '${own.model}' for ${pause.nodeId} (nodeModels) is not available to you; using ${tier.model ?? 'the default model'}`,
    };
  }

  /** The alternate model when it is available and from another family than the tier's. */
  private async otherFamily(
    complexity: Complexity,
  ): Promise<{ model?: string; effort?: ReasoningEffort; note?: string }> {
    const base = await this.modelFor(complexity);
    const want = this.opts.alternateModel ?? DEFAULT_ALTERNATE;
    const available = await this.availableModels();
    if (!base.model || family(base.model) === family(want) || (available && !available.has(want))) {
      return {
        ...base,
        note: `no model from another family is available (${want}); using ${base.model ?? 'the default model'}`,
      };
    }
    const efforts = available?.get(want);
    return {
      model: want,
      ...(base.effort && (!efforts || efforts.includes(base.effort))
        ? { effort: base.effort }
        : {}),
      note: `second opinion on ${want}, another model family than ${base.model}`,
    };
  }

  /** Citations in the step's `cites` field that the workspace does not back up. */
  private async citationErrors(
    pause: AgentPause,
    updates: Readonly<Record<string, unknown>>,
  ): Promise<string[]> {
    const workspace = this.opts.workingDirectory;
    if (!workspace) return [];
    const fields = [...(pause.cites ? [pause.cites] : []), ...(pause.citesAlso ?? [])];
    const errors = await Promise.all(
      fields.map(async (field) => {
        const cited = updates[field];
        if (!Array.isArray(cited)) return [];
        const r = await checkCitations(
          workspace,
          cited.filter((c): c is string => typeof c === 'string'),
        );
        return r.invalid.map(
          (i) =>
            `${field}: "${i.finding.slice(0, 120)}" — ${i.reason}. Fix the path, line or quote from the file, or remove it.`,
        );
      }),
    );
    return errors.flat();
  }

  /** Up to two other models, from the nearest tiers, for when a content filter blocks one. */
  private async otherModels(
    complexity: Complexity,
    current: string | undefined,
  ): Promise<{ model: string; effort?: ReasoningEffort }[]> {
    const available = await this.availableModels();
    const table = { ...DEFAULT_TIERS, ...this.opts.tiers };
    const seen = new Set([current]);
    const out: { model: string; effort?: ReasoningEffort }[] = [];
    for (const d of [-1, 1, -2, 2, -3, 3]) {
      const t = complexity + d;
      if (t < 1 || t > 4 || out.length >= 2) continue;
      const { model, effort } = table[t as Complexity];
      if (seen.has(model) || (available && !available.has(model))) continue;
      seen.add(model);
      const efforts = available?.get(model);
      out.push({ model, ...(effort && (!efforts || efforts.includes(effort)) ? { effort } : {}) });
    }
    return out;
  }

  private models: Promise<Map<string, readonly string[]> | undefined> | undefined;
  private localState: Promise<{ readonly model: string } | undefined> | undefined;
  /** Set once a run fell back to Copilot, so it is said once. */
  private fellBack: string | undefined;

  /**
   * The local model server, checked once: its model when it answers (configured, else the first
   * it lists). When it does not, Copilot (fallback, sign-ins allowed), else a setup error at once,
   * rather than a session retrying a server that is not there.
   */
  private local(): Promise<{ readonly model: string } | undefined> {
    const local = this.opts.localModel;
    if (!local) return Promise.resolve(undefined);
    this.localState ??= (async () => {
      const why = await fetch(`${local.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: local.apiKey ? { Authorization: `Bearer ${local.apiKey}` } : {},
        signal: AbortSignal.timeout(local.probeMs ?? 5000),
      }).then(
        async (res) => {
          const list = res.ok ? ((await res.json()) as { data?: { id?: string }[] }) : undefined;
          const listed = list?.data?.find((m) => typeof m.id === 'string')?.id;
          const model = local.model ?? listed;
          if (res.ok && model) return { model };
          return res.ok ? 'lists no model (set SYMPHONY_MODEL_ID)' : `answered ${res.status}`;
        },
        (e: Error) => `did not answer (${e.name === 'TimeoutError' ? 'timed out' : e.message})`,
      );
      if (typeof why !== 'string') return why;
      if (local.fallback && (this.opts.signIns !== false || this.opts.copilotHome)) {
        this.fellBack = `The model server at ${local.baseUrl} ${why}: using GitHub Copilot for this run.`;
        return undefined;
      }
      throw new SetupError(`The model server at ${local.baseUrl} ${why}.`);
    })();
    this.localState.catch(() => {
      this.localState = undefined;
    });
    return this.localState;
  }

  private availableModels(): Promise<Map<string, readonly string[]> | undefined> {
    this.models ??= (async () => {
      try {
        const client = (await this.ensureClient()) as ClientLike & {
          listModels?: () => Promise<unknown[]>;
        };
        if (!client.listModels) return undefined;
        const list = (await client.listModels()) as {
          id: string;
          supportedReasoningEfforts?: string[];
        }[];
        return new Map(list.map((m) => [m.id, m.supportedReasoningEfforts ?? []]));
      } catch {
        return undefined;
      }
    })();
    return this.models;
  }

  async runAgent(req: AgentRequest): Promise<AgentResponse> {
    const { pause } = req;
    const integrating = req.integrate !== undefined;
    const isolated = pause.isolated || integrating;
    const useMcp = pause.capabilities.includes('mcp') && !isolated;
    const mcpServers = useMcp ? (this.opts.mcpServers ?? {}) : {};
    const startedAt = this.opts.clock?.();
    const tier = await this.tierFor(pause);
    const { profile, tag } = await this.profileOf(tier.model);
    // A profile that asks for brief directives gets the step's brief where its author wrote one.
    const step =
      profile.prompt.directive === 'brief' && pause.brief
        ? { ...pause, directive: pause.brief }
        : pause;
    const prompt = integrating
      ? buildIntegrationPrompt(step, req.integrate!)
      : buildAgentPrompt(step, {
          mcpServers: Object.keys(mcpServers),
          ...(req.scratchDir ? { scratchDir: req.scratchDir } : {}),
          ...(req.files ? { files: req.files } : {}),
        });
    const headerInSystem = profile.prompt.headerInSystem ?? this.opts.headerInSystem;
    const deltaRepair = profile.session.deltaRepair ?? this.opts.deltaRepair;
    const endOnSubmit = profile.session.endOnSubmit ?? this.opts.endOnSubmit;
    const endAtResult = endOnSubmit === true && profile.session.endAt === 'result';
    const shaped = withNotes(prompt, notesFor(profile, pause.role));
    const budget = profile.prompt.maxChars;
    // Over the model's budget: reported, never cut (cutting would drop the step's rules).
    if (budget !== undefined && shaped.length > budget)
      req.onEvent({
        type: 'info',
        text: `${pause.nodeId}: prompt of ${shaped.length} characters, over ${tag}'s ${budget}${pause.brief ? '' : ': the step has no brief'}`,
      });
    const [system, body] = headerInSystem ? splitHeader(shaped) : [undefined, shaped];
    if (tier.note) req.onEvent({ type: 'info', text: tier.note });
    req.onEvent({
      type: 'info',
      text: `${integrating ? 'integrating takes' : req.take ? `take ${req.take}` : 'playing'} · tier ${pause.complexity} · ${tier.model ?? 'default model'}${tier.effort ? ` (${tier.effort})` : ''} · profile ${tag}`,
    });
    // The last VALID answer wins (the AI may revise on purpose); an invalid one never
    // replaces it, even from a parallel call, and is kept only so the engine can say why.
    let valid: unknown;
    let invalid: unknown;
    const submitted = () => valid ?? invalid;
    let corrections = 0;
    let emptyingConfirmed = false;
    let outcomes: SubmitOutcome[] = [];
    const note = (o: SubmitOutcome) => {
      outcomes.push(o);
      return o;
    };
    const tool = defineTool(SUBMIT_TOOL, {
      description: `Submit the result of step '${pause.label}'. Call exactly once when done.`,
      // With delta repair a correction sends only what changes: the schema must not refuse it
      // (the handler checks the merged result against every field).
      parameters: resultJsonSchema(pause.outputSchema, pause.choices, {
        partialUpdates: deltaRepair === true,
      }),
      skipPermission: true,
      handler: async (raw: unknown) => {
        // Delta repair: after a rejection, the fields sent replace those of the rejected answer.
        const writable = pause.outputSchema.map((f) => f.name);
        const repaired = withoutAnnotations(normalizeSubmission(raw), writable);
        const args =
          deltaRepair && invalid !== undefined ? mergeSubmission(invalid, repaired) : repaired;
        // Catch a malformed answer while the AI still has its context, instead of
        // a fresh attempt that redoes all the reading. The engine re-checks anyway.
        const checked = checkAgentResult(args, pause.outputSchema, pause.choices);
        const errors = checked.ok
          ? [
              ...(await this.citationErrors(pause, checked.value.updates)),
              // The step's own checks too ("at least 3 hypotheses"), on the state it would produce.
              ...checkErrors(acceptance(pause.checks ?? [], req.state, checked.value)),
            ]
          : checked.errors;
        if (errors.length === 0) {
          // Last valid wins, except that an empty answer never replaces one with content:
          // a skeptic's 8 real defects were lost to an empty second call that way.
          if (valid !== undefined && hasContent(valid) && !hasContent(args)) {
            note('kept');
            req.onEvent({
              type: 'info',
              text: 'kept the earlier answer: the later valid one was empty and would have discarded its content',
            });
            return 'Not recorded: this result is empty, and your earlier result with content is kept. If that earlier result was wrong, submit the corrected content instead. Your step is complete: stop now.';
          }
          // A correction that empties what the rejected answer found loses it (a skeptic's
          // 7 failure modes went that way): ask once whether that is meant.
          const emptied =
            valid === undefined && invalid !== undefined && !emptyingConfirmed
              ? emptiedFields(invalid, args)
              : [];
          if (emptied.length > 0) {
            emptyingConfirmed = true;
            note('kept');
            req.onEvent({
              type: 'info',
              text: `not recorded yet: the correction empties ${emptied.join(', ')}, which the rejected answer had filled; asked to confirm`,
            });
            return [
              `Not recorded: this result empties ${emptied.join(', ')}, which your rejected result had filled. That content would be lost.`,
              deltaRepair
                ? `To keep it, call ${SUBMIT_TOOL} again with only the verdict (and any field you really change); fields you leave out keep the rejected result's values.`
                : `To keep it, call ${SUBMIT_TOOL} again with those fields as you had them, and the verdict.`,
              'If they really should be empty, send this same result again.',
            ].join('\n');
          }
          valid = args;
          note('recorded');
          return 'Result recorded. Your step is complete: stop now.';
        }
        invalid = args;
        if (corrections >= MAX_SUBMIT_CORRECTIONS) {
          note(valid === undefined ? 'recorded' : 'kept');
          return valid === undefined
            ? 'Result recorded. Your step is complete: stop now.'
            : 'Not recorded: your earlier valid result is kept. Your step is complete: stop now.';
        }
        note('rejected');
        corrections += 1;
        req.onEvent({
          type: 'info',
          text: `submit_result rejected (${corrections}/${MAX_SUBMIT_CORRECTIONS}), asking for a corrected call: ${errors.join('; ')}`,
        });
        return [
          'REJECTED: the result was not recorded.',
          ...errors.map((e) => `- ${e}`),
          deltaRepair
            ? `Call ${SUBMIT_TOOL} again now with only the updates you change (each field you send replaces the rejected one whole; the others are kept) and a verdict. Do not redo your research.`
            : `Call ${SUBMIT_TOOL} again now with the complete corrected result ({ updates, verdict${pause.choices ? ', next' : ''} }). Do not redo your research.`,
        ].join('\n');
      },
    });
    const tools = [
      tool,
      ...(pause.capabilities.includes('web') && !integrating
        ? [this.webSearchTool(req.signal)]
        : []),
    ];
    const play = (m: { model?: string; effort?: ReasoningEffort }) =>
      this.runSession({
        prompt: body,
        ...(system ? { system } : {}),
        role: pause.role,
        tools,
        mcpServers,
        onlyCustomTools: isolated,
        ...(req.cwd ? { cwd: req.cwd } : {}),
        ...(req.scratchDir ? { scratchDir: req.scratchDir } : {}),
        ...(m.model ? { model: m.model } : {}),
        ...(m.effort ? { effort: m.effort } : {}),
        complexity: pause.complexity,
        signal: req.signal,
        onEvent: req.onEvent,
        takeSubmits: () => {
          const taken = outcomes;
          outcomes = [];
          return taken;
        },
        ...(endOnSubmit && !endAtResult ? { endAfterTurn: () => valid !== undefined } : {}),
        ...(endAtResult ? { endAfterResult: () => valid !== undefined } : {}),
        profile,
      });
    let out = await play(tier);
    let played: { model?: string; effort?: ReasoningEffort } = tier;
    let usage = out.usage;
    const calls = [...(out.calls ?? [])];
    const blockedOn: string[] = [];
    // A content filter blocks the same prompt on the same model every time, so the
    // engine's retries cannot help: let another model (the nearest tiers') answer.
    if (submitted() === undefined && isProviderBlock(out.output)) {
      for (const alt of await this.otherModels(pause.complexity, tier.model)) {
        blockedOn.push(out.model ?? played.model ?? 'default model');
        // Those calls answered nothing: say so, so their time is not counted as the answer's.
        calls.splice(
          calls.length - (out.calls?.length ?? 0),
          out.calls?.length ?? 0,
          ...(out.calls ?? []).map((c) => Object.assign({}, c, { blocked: true as const })),
        );
        req.onEvent({
          type: 'info',
          text: `${blockedOn.at(-1)} blocked the response (content filtering); trying ${alt.model}`,
        });
        out = await play(alt);
        played = alt;
        usage = usage && out.usage ? addUsage(usage, out.usage) : (out.usage ?? usage);
        calls.push(...(out.calls ?? []));
        if (submitted() !== undefined || !isProviderBlock(out.output)) break;
      }
    }
    const model = out.model ?? played.model;
    return {
      result: submitted() ?? extractJson(out.output),
      transcript: {
        provider: this.name,
        ...(model ? { model } : {}),
        profile: tag,
        ...(profile.source ? { profileSource: profile.source } : {}),
        prompt: shaped,
        output: out.output,
        toolCalls: out.toolCalls,
        ...(usage ? { usage } : {}),
        ...(calls.length ? { calls } : {}),
        ...(out.context ? { context: out.context } : {}),
        ...(startedAt ? { startedAt, completedAt: this.opts.clock!() } : {}),
        musician: {
          tier: pause.complexity,
          ...(tier.model ? { requestedModel: tier.model } : {}),
          ...(tier.effort ? { effort: tier.effort } : {}),
          ...(blockedOn.length ? { blockedOn } : {}),
          ...(blockedOn.length && played.effort !== tier.effort
            ? { answeredEffort: played.effort ?? 'default' }
            : {}),
          ...(out.rateLimitWaits ? { rateLimitWaits: out.rateLimitWaits } : {}),
          account: this.usingSignedInUser ? 'signed-in user' : 'token',
          ...(SDK ? { sdk: SDK } : {}),
          sampling: SAMPLING_NOTE,
        },
      },
    };
  }

  async draft(req: DraftRequest): Promise<AgentResponse> {
    const prompt = [
      req.instructions,
      '',
      '## Request',
      req.request,
      ...(req.priorDraft
        ? ['', '## Previous draft', '```json', JSON.stringify(req.priorDraft, null, 2), '```']
        : []),
      ...(req.feedback?.length
        ? ['', '## Problems to fix', ...req.feedback.map((f) => `- ${f}`)]
        : []),
      '',
      `Call the \`${DRAFT_TOOL}\` tool once with { pattern: <the JSON object> }.`,
    ].join('\n');
    let submitted: unknown;
    const tool = defineTool(DRAFT_TOOL, {
      description: 'Submit the drafted workflow pattern as JSON.',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'object', description: 'The pattern JSON object' } },
        required: ['pattern'],
      },
      skipPermission: true,
      handler: (args: unknown) => {
        submitted = (args as { pattern?: unknown } | undefined)?.pattern;
        return 'Draft recorded. Stop now.';
      },
    });
    const out = await this.runSession({
      prompt,
      role: 'assessor',
      tools: [tool],
      onlyCustomTools: true,
      signal: req.signal,
      onEvent: req.onEvent,
    });
    return {
      result: submitted ?? extractJson(out.output),
      transcript: {
        provider: this.name,
        prompt,
        output: out.output,
        toolCalls: out.toolCalls,
        ...(out.usage ? { usage: out.usage } : {}),
      },
    };
  }

  private webSearchTool(signal: AbortSignal): ReturnType<typeof defineTool> {
    const search =
      this.opts.webSearch ?? ((q: string, s: AbortSignal) => webSearch(q, { signal: s }));
    return defineTool(WEB_SEARCH_TOOL, {
      description:
        'Search the public web. Returns titles, URLs and snippets; read pages with web_fetch.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search terms' } },
        required: ['query'],
      },
      skipPermission: true,
      handler: async (args: unknown) => {
        const query = String((args as { query?: unknown } | undefined)?.query ?? '').trim();
        if (!query) return 'query is required';
        try {
          const results = await search(query, signal);
          return results.length
            ? results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n')
            : 'No results.';
        } catch (e) {
          return `web_search failed: ${(e as Error).message}`;
        }
      },
    });
  }

  /**
   * Copilot refused the credential. A configured token is dropped once for the
   * signed-in account (the step runs again); if that is refused too, stop and say why.
   */
  private async refused(run: SessionRun, output: string): Promise<SessionOutput> {
    if (this.opts.gitHubToken && !this.tokenRejected) {
      this.tokenRejected = true;
      this.signInChecked = false;
      run.onEvent({
        type: 'info',
        text: `Copilot refused the token in ${this.opts.gitHubTokenSource ?? 'your settings'} ("${output.slice(0, 120)}"); using the GitHub account signed in on this machine instead. Remove that token, or replace it with a fine-grained one with the "Copilot Requests" permission.`,
      });
      await this.dropClient();
      return this.runSession(run);
    }
    const login = await this.authStatus().then(
      (s) => s.login,
      () => undefined,
    );
    throw new SetupError(refusedHelp(login));
  }

  private async dropClient(): Promise<void> {
    const client = this.client;
    this.models = undefined;
    this.client = undefined;
    this.starting = undefined;
    await client?.stop().catch(() => {});
  }

  /** True once the configured token was rejected and the signed-in user is in use. */
  get usingSignedInUser(): boolean {
    return this.tokenRejected || !this.opts.gitHubToken;
  }

  async dispose(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.starting = undefined;
    await client?.stop().catch(() => {});
  }
}
