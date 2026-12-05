/**
 * Core types. Everything here is plain JSON-serializable data except
 * `Pattern.demo`, which holds scripted responses for the offline provider
 * and is dropped by the compiler.
 *
 *   Pattern (TypeScript, reusable)
 *     -> compileScore(pattern, { goal, context })
 *   ExecutableScore (read-only plan, content-hashed id)
 *     -> createEngine(score) / advance(state, resolution)   (pure)
 *   Performance (what happened: steps, events, AI transcripts)
 */

export type Role = 'assessor' | 'executor';
/** Task difficulty; picks the model tier (1 fast/cheap .. 4 strongest) and the debate depth. */
export type Complexity = 1 | 2 | 3 | 4;
/** 0 classical .. 4 free jazz. See core/jazz.ts. */
export type Improvisation = 0 | 1 | 2 | 3 | 4;
/** Extra sources an agent node may use beyond the workspace: web search/fetch and MCP servers. */
export type Capability = 'web' | 'mcp';
export const CAPABILITIES: readonly Capability[] = ['web', 'mcp'];

/** A rule an agent answer must satisfy, evaluated on state merged with the answer's updates. */
export interface AcceptanceCheck {
  readonly expr: string;
  /** Told to the agent when the check fails. */
  readonly message: string;
}
export type FieldType = 'string' | 'number' | 'boolean' | 'string[]' | 'number[]' | 'object';

/** What a run knows about the PR it plays on (ToolContext.pr). */
export type PrInfo =
  | {
      readonly number: number;
      /** The target branch's commit the PR merges into: `git diff <base> HEAD` is the PR. */
      readonly base: string;
      readonly head: string;
      /** `git diff --name-status <base> HEAD`, one line per changed file. */
      readonly files: readonly string[];
    }
  | { readonly number: number; readonly error: string };

/** A model's reasoning effort, lowest first. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh'];

export const FIELD_TYPES: readonly FieldType[] = [
  'string',
  'number',
  'boolean',
  'string[]',
  'number[]',
  'object',
];

export interface StateField {
  readonly name: string;
  readonly type: FieldType;
  readonly description?: string;
  /** Initial value; defaults to the zero value of `type`. */
  readonly initial?: unknown;
  /**
   * number fields: the least value an input or a tailoring may give it. A step that cannot
   * work below it (investigate's maxExperiments: 0 would ask for experiments and allow none)
   * declares it, so such a run is refused at compile instead of stuck at the step.
   */
  readonly min?: number;
  /** number fields: the most it may be given (agentsCap: more than 6 at once does nothing). */
  readonly max?: number;
}

// ── Nodes ──────────────────────────────────────────────────────────

interface NodeBase {
  readonly id: string;
  readonly label: string;
  /** Hard cap on how many times this node may be entered in one run. */
  readonly maxVisits?: number;
  /**
   * A number expression on the state (e.g. 'maxAnalyses + 2') that raises maxVisits
   * when a counter you can set is larger, so raising the counter cannot hit the cap.
   */
  readonly visitsFrom?: string;
}

/** Entry point. Pure routing. */
export interface StartNode extends NodeBase {
  readonly kind: 'start';
}

/** AI runs here and only here. */
export interface AgentNode extends NodeBase {
  readonly kind: 'agent';
  readonly role: Role;
  readonly directive: string;
  /**
   * The directive in a few words, written by the pattern's author, for models whose profile asks
   * for short prompts (directive: 'brief'). The directive stays the source of truth: a brief
   * must keep its rules.
   */
  readonly brief?: string;
  /** State keys shown to the agent. */
  readonly reads: readonly string[];
  /** State keys the agent must return when outcome is 'applied'. */
  readonly writes: readonly string[];
  /** Extra attempts after an invalid response. Default 1. */
  readonly retries?: number;
  /** Deterministic acceptance rules; an answer failing any is rejected and re-asked. */
  readonly checks?: readonly AcceptanceCheck[];
  readonly capabilities?: readonly Capability[];
  /**
   * Never replayed from recorded answers: what it reads can change outside the workspace (a PR
   * on GitHub), which the workspace fingerprint does not see.
   */
  readonly fresh?: boolean;
  /** Fixed model tier for this node; otherwise state.complexity, then the score's. */
  readonly complexity?: Complexity;
  /**
   * Tiers above (+) or below (-) the run's complexity for this step, clamped to 1-4:
   * bulk mechanical steps -1, steps that judge or write the conclusion +1.
   */
  readonly complexityShift?: number;
  /**
   * A positive shift never lifts the step above this tier; a run already at or above it keeps
   * its own (e.g. 3: a step one tier up, but on the top tier only when the run is).
   */
  readonly shiftUpTo?: Complexity;
  /**
   * A step the run can do without (e.g. the summary for people): out of attempts, the engine writes
   * `text` and the last errors to `field` (one it writes) and goes on, instead of stopping.
   */
  readonly skipWhenStuck?: { readonly field: string; readonly text: string };
  /** No workspace tools at all: the agent works only from its input. */
  readonly isolated?: boolean;
  /**
   * This step reviews code: it judges it against the code standard (Clean Code) too.
   * Executors with workspace tools are held to the standard without it.
   */
  readonly reviewsCode?: boolean;
  /**
   * A string[] field this step writes whose entries cite the workspace
   * ("path:line — fact `quote`"). The provider checks them while the AI still has
   * its context and sends wrong ones back; patterns also check them with a tool step.
   */
  readonly cites?: string;
  /** More string[] fields it writes that cite the workspace the same way (checked in-session too). */
  readonly citesAlso?: readonly string[];
  /**
   * An executor that runs in a throwaway copy of the workspace (a git worktree, discarded
   * after the step): it may add or change files to try something, e.g. a temporary test, and
   * nothing it does reaches your workspace.
   */
  readonly sandbox?: boolean;
  /**
   * A string[] field this step reads that lists workspace files (URLs are left to the
   * AI): the runtime reads each file whole and puts its text, with line numbers, in the
   * prompt. The AI reads everything it was given in one turn instead of paging through
   * it with tool calls, and cannot skip part of a file.
   */
  readonly preload?: string;
  /**
   * Fields (string[]) the ENGINE fills from the runtime's preload record, not the AI: the
   * files of `preload` it could not give whole (lines left out, unreadable) and why, by
   * position. Checks and later steps can then hold "read completely" to what was given.
   */
  readonly preloadReport?: {
    readonly paths: string;
    readonly reasons: string;
    /**
     * Optional: the files the manifest shows were given whole. Empty when there is no
     * manifest (no preload ran, or an old record): "read whole" is never assumed.
     */
    readonly whole?: string;
    /**
     * Optional, by position with `paths`: for an item cut short, the chunk with its remaining
     * lines ("path#chunk=from-to") to read next; "" for one that could not be read at all.
     */
    readonly rest?: string;
  };
  /**
   * Split the list in `over` into chunks of `per` items (a number, or a number
   * field) and play one AI call per chunk at the same time; the answers are
   * checked one by one and merged in chunk order, so the result does not depend
   * on which call finished first. Every field the step writes must be a list.
   */
  readonly fanOut?: {
    readonly over: string;
    readonly per: number | string;
    /**
     * A number field (e.g. set by the AI that planned the work): how many parts play at
     * once, clamped to 1..MAX_AGENTS. Without it the runtime's default applies.
     */
    readonly agents?: string;
    /**
     * Play the first part alone until the model starts answering, then the rest: their
     * prompts share its prefix, which the provider's cache then holds. Costs one part's
     * head start in time. A boolean field's name makes it a setting (a time-for-tokens trial).
     */
    readonly warm?: boolean | string;
  };
  /**
   * When the AI reports confidence below this (0-1), ask it once more, one tier
   * smarter, to re-check its weakest claims; that second answer is accepted.
   */
  readonly verifyBelow?: number;
  /** Play on a different model family than the tier's (an independent second opinion). */
  readonly otherModel?: boolean;
  /** Play a later agent step at the same time as this one (see AheadSpec). */
  readonly ahead?: AheadSpec;
  /**
   * The highest reasoning effort this step asks for, whatever its tier: the tier's model with
   * at most this effort (e.g. the maestro's tier-4 debate on 'high': 39% faster, the planted
   * concern still caught in trial 13).
   */
  readonly maxEffort?: Effort;
  /**
   * Solo point: from Swing (improvisation >= 2) the AI chooses which labelled
   * out edge to take. Below that the first edge (the written melody) is played.
   */
  readonly solo?: boolean;
}

/** Deterministic state update: field <- expression, evaluated in order. */
/**
 * A later agent step whose first answer is played at the same time as this step's, from the
 * state as it is now. The engine holds that answer and gives it to the step when the run
 * reaches it, provided the fields in `same` still hold what they held now; otherwise the step
 * plays as usual. Both answers are recorded, so a replay reproduces the run exactly.
 */
export interface AheadSpec {
  /** The agent step to play ahead. */
  readonly node: string;
  /** Play it ahead only when this holds (a guard on the state). */
  readonly when: string;
  /** Fields set for its pause only, as the steps before it would set them (e.g. its batch). */
  readonly input?: readonly { readonly field: string; readonly expr: string }[];
  /** Fields it reads whose values must be unchanged when the run reaches it. */
  readonly same: readonly string[];
}

export interface ComputeNode extends NodeBase {
  readonly kind: 'compute';
  readonly assign: readonly { readonly field: string; readonly expr: string }[];
}

/** Branch on a guard expression. Outgoing edges use branch 'then' / 'else'. */
export interface ConditionNode extends NodeBase {
  readonly kind: 'condition';
  readonly expression: string;
}

/** Human-in-the-loop gate. Edges may use branch 'approved' / 'rejected'. */
export interface ApprovalNode extends NodeBase {
  readonly kind: 'approval';
  readonly message: string;
  /** State keys the human provides when approving (may be empty). */
  readonly writes: readonly string[];
  /** State keys to show the human before they decide. */
  readonly shows?: readonly string[];
  /**
   * What a run with nobody to ask (auto-approve, the offline demo) answers here when
   * its script does not say: approve (default), or reject for a gate that must not be
   * passed without a person (e.g. accepting a change the review blocked).
   */
  readonly unattended?: 'approve' | 'reject';
}

/**
 * Deterministic I/O performed by the runtime, not by AI (e.g. list every file in the repo).
 * The result is recorded, so replay never re-runs the tool.
 */
export interface ToolNode extends NodeBase {
  readonly kind: 'tool';
  /** Registered tool name, e.g. 'repo.files'. */
  readonly tool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  /** Tool argument name -> state field whose current value is passed. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Tool output key -> state field it is written to. */
  readonly output: Readonly<Record<string, string>>;
}

export interface EndNode extends NodeBase {
  readonly kind: 'end';
  readonly outcome?: 'success' | 'failed' | 'partial';
}

export type ScoreNode =
  | StartNode
  | AgentNode
  | ComputeNode
  | ConditionNode
  | ApprovalNode
  | ToolNode
  | EndNode;
export type NodeKind = ScoreNode['kind'];

export type Branch = 'then' | 'else' | 'approved' | 'rejected';

export interface ScoreEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** Guard expression; edges are tried in declared order, first match wins. */
  readonly guard?: string;
  readonly branch?: Branch;
  readonly label?: string;
}

// ── Pattern (authoring) ────────────────────────────────────────────

export interface NodeResult {
  readonly updates: Readonly<Record<string, unknown>>;
  readonly verdict: MoveVerdict;
  /** Edge id chosen at a solo point. */
  readonly next?: string;
}

/** Offline scripted response for an agent node: (state, visit index) -> result. */
export type DemoResponder = (state: Readonly<Record<string, unknown>>, visit: number) => NodeResult;

export interface DemoScript {
  readonly agents?: Readonly<Record<string, DemoResponder>>;
  /** Values the scripted human gives at approval nodes, per visit. */
  /** Raw tool output per tool node (keyed by tool output keys), for offline runs. */
  readonly tools?: Readonly<
    Record<string, (state: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>>
  >;
  readonly approvals?: Readonly<
    Record<string, (state: Readonly<Record<string, unknown>>, visit: number) => ApprovalAnswer>
  >;
  readonly goal?: string;
  readonly context?: Readonly<Record<string, unknown>>;
}

export interface ApprovalAnswer {
  readonly approved: boolean;
  readonly updates?: Readonly<Record<string, unknown>>;
}

/**
 * A phase: a named group of steps shown as one collapsible node on the canvas
 * ("List evidence", "Deep read"). Purely structural; the engine ignores it.
 */
export interface ScoreGroup {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly nodes: readonly string[];
}

export interface PatternGraph {
  readonly state: readonly StateField[];
  readonly nodes: readonly ScoreNode[];
  readonly edges: readonly ScoreEdge[];
  readonly start: string;
  /** Global step budget. Default 100. */
  readonly maxSteps?: number;
  /** Default model tier for agent nodes. */
  readonly complexity?: Complexity;
  /** Default improvisation level. */
  readonly improvisation?: Improvisation;
  /** Phases: named groups of nodes, collapsed into one node on the canvas. */
  readonly groups?: readonly ScoreGroup[];
  /** State keys the run delivers (shown as its result), e.g. ['answer', 'openQuestions']. */
  readonly result?: readonly string[];
}

export interface Pattern extends PatternGraph {
  readonly name: string;
  readonly description: string;
  readonly verbTriggers?: readonly string[];
  /** State keys the caller must provide through `context` at compile time. */
  readonly requiredContext: readonly string[];
  /**
   * The required input that states the run's goal (e.g. investigate's `question`).
   * When set, the goal is that input's value and no separate goal is asked for.
   */
  readonly goalFrom?: string;
  /**
   * A string input that may name a pull request (a link or "PR 123"): the runtime checks the
   * PR's merge out in a worktree and the run plays there, on the PR's own code (review).
   */
  readonly checkout?: string;
  readonly demo?: DemoScript;
}

// ── ExecutableScore (plan) ─────────────────────────────────────────

export interface ExecutableScore extends PatternGraph {
  readonly schemaVersion: 2;
  /** hash(everything except id + generatedAt). */
  readonly id: string;
  readonly pattern: string;
  readonly description: string;
  readonly goal: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly initialState: Readonly<Record<string, unknown>>;
  readonly maxSteps: number;
  readonly complexity: Complexity;
  readonly improvisation: Improvisation;
  readonly generatedAt: string;
}

// ── Verdicts and transcripts ───────────────────────────────────────

export type VerdictOutcome = 'applied' | 'failed' | 'skipped';

export interface MoveVerdict {
  readonly outcome: VerdictOutcome;
  readonly confidence: number;
  readonly shouldTerminate: boolean;
  readonly reason: string;
}

export interface ToolCallRecord {
  readonly name: string;
  readonly args?: unknown;
  readonly ok?: boolean;
  readonly denied?: string;
}

/** Everything the AI saw and said for one attempt, for audit and replay. */
export interface AiTranscript {
  readonly provider: string;
  readonly model?: string;
  /** The model profile the step was delivered with, e.g. "qwen3" or "qwen3:brief" for a trial. */
  readonly profile?: string;
  /** Where that profile came from when loaded from data, e.g. "symphony-model-profiles@abc1234". */
  readonly profileSource?: string;
  readonly prompt: string;
  readonly output: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly startedAt?: string;
  readonly completedAt?: string;
  /** Independent takes that an integrator merged into this answer (jazz). */
  readonly takes?: readonly AiTranscript[];
  /** fanOut: one transcript per part, in part order. */
  readonly parts?: readonly AiTranscript[];
  /** Set when the answer was replayed from a recorded performance (classical). */
  readonly fromRepertoire?: string;
  /** Who played: enough to tell whether two answers came from the same musician. */
  readonly musician?: Musician;
  /** Tokens the provider reported for this answer (all model calls of the session). */
  readonly usage?: TokenUsage;
  /**
   * Each model call of the session, in order: what it read, from the cache and anew. The
   * first call's cache read says whether a shared prompt prefix was reused at all.
   */
  readonly calls?: readonly CallUsage[];
  /** The context at the session's start, as the provider split it (tokens). */
  readonly context?: ContextSplit;
  /** Files the engine read whole into the prompt (AgentNode.preload): which, how much, what failed. */
  readonly preloaded?: readonly PreloadRecord[];
  /** The step's time limit (ms), when it was stopped there before it submitted. */
  readonly timeLimitMs?: number;
}

export interface CallUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number;
  /** How long the call took (ms). */
  readonly ms?: number;
  /** What Copilot billed for this call, in nano AI units. */
  readonly nanoAiu?: number;
  /** submit_result calls this model call made, and what became of each. */
  readonly submits?: readonly SubmitOutcome[];
  /** Made on a model that blocked the response (content filtering); another one answered. */
  readonly blocked?: true;
}

/** recorded: the step's answer now; rejected: sent back for a correction; kept: refused, an earlier answer stays. */
export type SubmitOutcome = 'recorded' | 'rejected' | 'kept';

export interface ContextSplit {
  readonly systemTokens?: number;
  readonly toolDefinitionsTokens?: number;
  readonly conversationTokens?: number;
  readonly tokenLimit?: number;
}

export interface PreloadRecord {
  readonly path: string;
  /** The item as it was listed (a chunk: "path#chunk=from-to"); absent in older records. */
  readonly item?: string;
  /** A chunk: the lines it asked for. */
  readonly range?: readonly [number, number];
  readonly lines: number;
  /** Lines left out for size: [from, to]. */
  readonly omitted?: readonly [number, number];
  /** What cut it: the file is longer than one prompt allows, or the call's budget ran out. */
  readonly cut?: 'file' | 'call';
  /** Why it is not in the prompt (missing, binary, outside the workspace, the read failed). */
  readonly error?: string;
}

export interface TokenUsage {
  /** Model calls made. */
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly reasoningTokens: number;
  /** Tokens written to the provider's prompt cache. */
  readonly cacheWriteTokens?: number;
  /** Time the provider spent on the calls (ms). */
  readonly apiMs?: number;
  /** Time to first token summed over the calls (ms); divide by calls for the average. */
  readonly firstTokenMs?: number;
  /** Billing multiplier units the provider reported (experimental in the SDK). */
  readonly premiumRequests?: number;
  /** Copilot's own cost, in nano AI units. */
  readonly nanoAiu?: number;
  /** Times the provider compacted the conversation to fit its context window. */
  readonly compactions?: number;
}

export interface Musician {
  /** Complexity tier the step asked for. */
  readonly tier: Complexity;
  /** Model the tier (or MODEL) resolved to; the provider's default when absent. */
  readonly requestedModel?: string;
  /** The effort asked for with requestedModel (the pair replay looks answers up by). */
  readonly effort?: string;
  /** Account the provider used, e.g. 'token' or 'signed-in user'. */
  readonly account?: string;
  /** Provider SDK and version, e.g. '@github/copilot-sdk@1.0.6'. */
  readonly sdk?: string;
  /** Sampling settings, or why they are not recorded. */
  readonly sampling: string;
  /** Models whose content filter blocked this answer before another model gave it. */
  readonly blockedOn?: readonly string[];
  /** After a block: the effort sent with the model that answered ('default' when none was). */
  readonly answeredEffort?: string;
  /** Times a rate limit (HTTP 429) stopped the session before it began, and it waited to retry. */
  readonly rateLimitWaits?: number;
}

// ── Engine: pauses and resolutions ─────────────────────────────────

/** Most parallel AI calls (sub-agents) one step may run at once. */
export const MAX_AGENTS = 6;

/** How a step meets the code standard: it writes code, or it reviews code. */
export type CodeStandardMode = 'write' | 'review';

export interface AgentPause {
  readonly kind: 'agent';
  readonly pauseId: string;
  readonly step: number;
  readonly nodeId: string;
  readonly role: Role;
  readonly label: string;
  readonly directive: string;
  /** The step's brief, when it has one (AgentNode.brief). */
  readonly brief?: string;
  readonly goal: string;
  readonly context: Readonly<Record<string, unknown>>;
  /** Snapshot of `reads` keys. */
  readonly input: Readonly<Record<string, unknown>>;
  readonly outputSchema: readonly StateField[];
  readonly capabilities: readonly Capability[];
  /** The node's `fresh`: never replayed. */
  readonly fresh?: boolean;
  readonly complexity: Complexity;
  readonly improvisation: Improvisation;
  readonly isolated: boolean;
  /** The code standard this step writes to or reviews against (see core/standards). */
  readonly codeStandard?: CodeStandardMode;
  /** Field of `updates` whose entries cite the workspace (AgentNode.cites). */
  readonly cites?: string;
  /** AgentNode.citesAlso: more fields checked the same way. */
  readonly citesAlso?: readonly string[];
  /** AgentNode.sandbox: the step runs in a throwaway copy of the workspace. */
  readonly sandbox?: boolean;
  /** AgentNode.otherModel: a different model family than the tier's. */
  readonly otherModel?: boolean;
  /** AgentNode.maxEffort: the tier's effort, capped at this. */
  readonly maxEffort?: Effort;
  /** The step's acceptance checks, so a provider can apply them while the AI still has its context. */
  readonly checks?: readonly AcceptanceCheck[];
  /**
   * fanOut: the input of each parallel call (the chunk replaces the list). The
   * answer is { parts: [one result per part] }, or an already merged result (replay).
   */
  readonly parts?: readonly Readonly<Record<string, unknown>>[];
  /**
   * fanOut: parts already answered and accepted at an earlier attempt of this step,
   * by part index (null = still to play). Only the others are played again.
   */
  readonly partsDone?: readonly (NodeResult | null)[];
  /** fanOut: how many parts may play at once (fanOut.agents), 1..MAX_AGENTS. */
  readonly parallel?: number;
  /** fanOut.warm: start the first part alone until the model answers, then the rest. */
  readonly warmFirst?: boolean;
  /** AgentNode.preload: the input field listing files the runtime reads into the prompt. */
  readonly preload?: string;
  /** AgentNode.ahead: the later step to play at the same time as this one. */
  readonly ahead?: AgentPause;
  /** Independent takes to play before integrating (1 = a single take). */
  readonly takes: number;
  /** Present at an active solo point: the routes the AI may choose from. */
  readonly choices?: readonly {
    readonly edgeId: string;
    readonly label: string;
    readonly to: string;
  }[];
  readonly attempt: number;
  readonly maxAttempts: number;
  /** Validation errors from the previous attempt, if any. */
  readonly feedback?: readonly string[];
  readonly moveKey: string;
}

export interface ApprovalPause {
  readonly kind: 'approval';
  readonly pauseId: string;
  readonly step: number;
  readonly nodeId: string;
  readonly label: string;
  readonly message: string;
  readonly state: Readonly<Record<string, unknown>>;
  readonly shows: readonly string[];
  readonly outputSchema: readonly StateField[];
  readonly feedback?: readonly string[];
  /** ApprovalNode.unattended. */
  readonly unattended?: 'approve' | 'reject';
  readonly moveKey: string;
}

export interface ToolPause {
  readonly kind: 'tool';
  readonly pauseId: string;
  readonly step: number;
  readonly nodeId: string;
  readonly label: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly output: Readonly<Record<string, string>>;
  readonly outputSchema: readonly StateField[];
  readonly feedback?: readonly string[];
  readonly moveKey: string;
}

/**
 * An AI step used up its attempts. Instead of failing the run, the engine waits
 * for a human: retry it (with a hint, a smarter model) or stop the run.
 */
export interface StuckPause {
  readonly kind: 'stuck';
  readonly pauseId: string;
  readonly step: number;
  readonly nodeId: string;
  readonly label: string;
  /** Why the last attempt was rejected. */
  readonly feedback: readonly string[];
  /** Attempts made so far at this step. */
  readonly attempts: number;
  /** Complexity tier the step was played at. */
  readonly complexity: Complexity;
  readonly moveKey: string;
}

/** A human's decision at a stuck step. */
export interface Recovery {
  readonly action: 'retry' | 'stop';
  /** Added to the AI's feedback on retry. */
  readonly hint?: string;
  /** Play the retry at this tier (e.g. a smarter model). */
  readonly complexity?: Complexity;
  readonly by?: string;
  readonly at?: string;
}

export type Pause = AgentPause | ApprovalPause | ToolPause | StuckPause;

export interface AgentResolution {
  readonly kind: 'agent';
  readonly pauseId: string;
  /** Unvalidated: the engine checks shape before using it. */
  readonly result: unknown;
  readonly transcript?: AiTranscript;
  /** Workspace fingerprint after the node ran (e.g. git HEAD + diff hash). */
  readonly envHash?: string;
  readonly at?: string;
  /** The answer to the pause's `ahead` step, played at the same time (unvalidated). */
  readonly ahead?: AheadAnswer;
}

/** An answer to a step played ahead of time, and when it came. */
export interface AheadAnswer {
  readonly result: unknown;
  readonly transcript?: AiTranscript;
  readonly at?: string;
}

export interface ApprovalResolution {
  readonly kind: 'approval';
  readonly pauseId: string;
  readonly approved: boolean;
  readonly updates?: Readonly<Record<string, unknown>>;
  readonly by?: string;
  readonly at?: string;
  /** When the run began to wait for this answer, and when a client first fetched it (MCP). */
  readonly askedAt?: string;
  readonly shownAt?: string;
}

export interface CancelResolution {
  readonly kind: 'cancel';
  readonly pauseId: string;
  readonly reason: string;
  readonly at?: string;
}

export interface ToolResolution {
  readonly kind: 'tool';
  readonly pauseId: string;
  /** State updates (already mapped through the node's `output`). Ignored when `error` is set. */
  readonly updates?: Readonly<Record<string, unknown>>;
  readonly error?: string;
  readonly at?: string;
}

export interface RecoveryResolution extends Recovery {
  readonly kind: 'recovery';
  readonly pauseId: string;
}

export type Resolution =
  | AgentResolution
  | ApprovalResolution
  | ToolResolution
  | RecoveryResolution
  | CancelResolution;

// ── Events (returned by the engine, never side effects) ────────────

export interface StateChange {
  readonly key: string;
  readonly before: unknown;
  readonly after: unknown;
}

export type EngineEvent =
  | {
      readonly type: 'run-started';
      readonly scoreId: string;
      readonly state: Record<string, unknown>;
    }
  | {
      readonly type: 'node-entered';
      readonly step: number;
      readonly nodeId: string;
      readonly kind: NodeKind;
      readonly stateHash: string;
      readonly moveKey: string;
    }
  | {
      readonly type: 'guard-evaluated';
      readonly nodeId: string;
      readonly edgeId?: string;
      readonly expression: string;
      readonly result: boolean;
    }
  | {
      readonly type: 'edge-taken';
      readonly edgeId: string;
      readonly from: string;
      readonly to: string;
      /** State keys written by the node just left (the data travelling on this edge). */
      readonly carried: readonly string[];
      readonly values: Readonly<Record<string, unknown>>;
    }
  | { readonly type: 'paused'; readonly pause: Pause }
  | {
      readonly type: 'recovered';
      readonly step: number;
      readonly nodeId: string;
      readonly recovery: Recovery;
    }
  | {
      readonly type: 'response-rejected';
      readonly nodeId: string;
      readonly attempt: number;
      readonly errors: readonly string[];
    }
  | {
      readonly type: 'node-completed';
      readonly step: number;
      readonly nodeId: string;
      readonly changes: readonly StateChange[];
      readonly verdict?: MoveVerdict;
      readonly stateHash: string;
    }
  | {
      readonly type: 'run-completed';
      readonly outcome: PerformanceOutcome;
      readonly reason: string;
    }
  | { readonly type: 'run-failed'; readonly error: string; readonly nodeId?: string }
  | {
      /** An answer played ahead was not used: the fields it depended on changed since. */
      readonly type: 'ahead-dropped';
      readonly nodeId: string;
      readonly changed: readonly string[];
    };

// ── Performance (record) ───────────────────────────────────────────

export type PerformanceOutcome = 'success' | 'partial' | 'failed' | 'cancelled' | 'in-progress';

export interface PerformedStep {
  readonly step: number;
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly moveKey: string;
  readonly stateHashBefore: string;
  readonly stateHashAfter: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly changes: readonly StateChange[];
  /** Accepted updates exactly as returned (agent) or provided (approval); used for replay. */
  readonly updates?: Readonly<Record<string, unknown>>;
  readonly envHash?: string;
  /** Edge chosen by the AI at a solo point. */
  readonly next?: string;
  readonly verdict?: MoveVerdict;
  readonly attempts?: readonly {
    readonly errors: readonly string[];
    readonly transcript?: AiTranscript;
    /** The raw rejected answer, so replay can feed it back verbatim. */
    readonly result?: unknown;
    /** Valid, but sent back once because the AI's confidence was below verifyBelow. */
    readonly lowConfidence?: true;
    /** The answer played ahead (its transcript is on that step's `ahead`), sent back here. */
    readonly ahead?: true;
    readonly at?: string;
  }[];
  readonly transcript?: AiTranscript;
  /** The answer played ahead, at this step, for a later step (AgentNode.ahead). */
  readonly ahead?: AheadAnswer & { readonly nodeId: string };
  /** This step took the answer played ahead at that step (its transcript is recorded there). */
  readonly aheadFrom?: number;
  readonly approval?: {
    readonly approved: boolean;
    readonly by?: string;
    /** asked → shown → at: the wait before anyone saw the question, then the decision. */
    readonly askedAt?: string;
    readonly shownAt?: string;
  };
  /** Human decisions when the step got stuck (retry with hint or model, or stop). */
  readonly recoveries?: readonly Recovery[];
  readonly at?: string;
}

export interface Performance {
  readonly schemaVersion: 3;
  /** Engine version that played it (ENGINE_VERSION). */
  readonly engine: string;
  /** Who played the AI steps ('scripted' = the offline demo). Absent in older runs. */
  readonly provider?: string;
  /** Set when this performance continued another one from a checkpoint. */
  readonly basedOn?: {
    readonly kind: 'resumed' | 'forked';
    /** Saved run file it continued. */
    readonly from: string;
    /** Steps up to here were replayed from that run; later ones were played live. */
    readonly throughStep: number;
  };
  readonly scoreId: string;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly outcome: PerformanceOutcome;
  readonly reason?: string;
  readonly finalState: Readonly<Record<string, unknown>>;
  readonly steps: readonly PerformedStep[];
  /** Full ordered event log; enough to replay the run visually. */
  readonly events: readonly EngineEvent[];
  /**
   * A run saved mid-step (stuck, stopped or interrupted): the rejected attempts of the
   * step it was on, with what the AI said. For audit; replay does not use them.
   */
  readonly pending?: {
    readonly nodeId: string;
    readonly step: number;
    readonly attempts: NonNullable<PerformedStep['attempts']>;
  };
  /** Where a run's file edits went when it played in its own worktree (runtime/worktree.ts). */
  readonly edits?: EditsResult;
  /**
   * Set when retention compacted an old run: the AI's prompt and output text are gone,
   * and events, changes and inputs are rebuilt by replay when it is loaded (compact.ts).
   */
  readonly compacted?: true;
}

export interface EditsResult {
  /** applied: now in your workspace; patch: saved for you to apply; unchanged: no edits. */
  readonly kind: 'applied' | 'patch' | 'unchanged';
  readonly files: readonly string[];
  /** The saved patch (git apply <patch>), when not applied. */
  readonly patch?: string;
  readonly reason?: string;
}

/** Score + Performance persisted together: the audit artifact. */
export interface SavedRun {
  readonly schemaVersion: 3;
  readonly score: ExecutableScore;
  readonly performance: Performance;
}
