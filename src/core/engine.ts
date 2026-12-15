/**
 * The engine: a pure reducer over an ExecutableScore.
 *
 *   createEngine(score)                 -> { state, events }
 *   advance(score, state, resolution)   -> { state, events }
 *
 * No I/O, no clocks, no randomness: timestamps arrive on resolutions and
 * pause ids are content hashes. Deterministic nodes (start, condition,
 * compute, end) run inside the engine; it pauses only where outside input
 * is needed (agent = AI, approval = human).
 *
 * Guards enforced here:
 *   - pauseId / kind must match the open pause (stale or duplicate input is rejected)
 *   - every agent response is shape-validated before it touches state
 *   - a move (moveType, targetSite, stateHash) is never repeated
 *   - per-node maxVisits and per-score maxSteps bound every loop
 */
import { chunkItem, isUrl, itemOf } from './items.js';
import { ENGINE_VERSION, RUN_SCHEMA_VERSION } from './migrate.js';
import { evalExpr, evaluateGuard, parseExpr, type Expr } from './expr.js';
import { freezeJson, hashOf } from './hash.js';
import { solosActive, takesFor } from './jazz.js';
import { codeStandardFor } from './standards.js';
import { checkAgentResult, checkValue, validateUpdates, type Checked } from './schema.js';
import { MAX_AGENTS } from './types.js';
import type {
  AcceptanceCheck,
  AgentNode,
  AgentPause,
  Complexity,
  AgentResolution,
  AheadAnswer,
  NodeResult,
  ToolPause,
  Recovery,
  RecoveryResolution,
  StuckPause,
  ToolResolution,
  AiTranscript,
  ApprovalResolution,
  EngineEvent,
  ExecutableScore,
  MoveVerdict,
  Pause,
  Performance,
  PerformanceOutcome,
  PerformedStep,
  Resolution,
  ScoreEdge,
  ScoreNode,
  StateChange,
  StateField,
} from './types.js';

export const DEFAULT_RETRIES = 1;

export interface EngineState {
  readonly kind: 'running' | 'done' | 'failed';
  readonly scoreId: string;
  readonly cursor: string;
  readonly step: number;
  readonly state: Readonly<Record<string, unknown>>;
  /** Latest workspace fingerprint reported by the driver ('' if none). */
  readonly env: string;
  readonly visits: Readonly<Record<string, number>>;
  readonly seenMoves: readonly string[];
  readonly pause?: Pause;
  readonly attempts: readonly {
    readonly errors: readonly string[];
    readonly lowConfidence?: true;
    readonly transcript?: AiTranscript;
    /** The raw rejected answer, so replay can feed it back verbatim. */
    readonly result?: unknown;
    /** The answer played ahead (AgentNode.ahead), sent back at the step it was for. */
    readonly ahead?: true;
    readonly at?: string;
  }[];
  /** Answers played ahead, by the step they are for, until the run reaches it. */
  readonly held?: Readonly<Record<string, HeldAnswer>>;
  /** The answer played ahead at the current step, recorded with it when it completes. */
  readonly playedAhead?: AheadAnswer & { readonly nodeId: string };
  /** Human decisions at the current step since it got stuck. */
  readonly recoveries: readonly Recovery[];
  readonly lastVerdict?: MoveVerdict;
  /** Keys written by the node just completed; they travel on the next edge. */
  readonly lastWrites: readonly string[];
  readonly steps: readonly PerformedStep[];
  readonly events: readonly EngineEvent[];
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly outcome: PerformanceOutcome;
  readonly reason?: string;
}

/** An answer played ahead, kept for its step with the values of its `same` fields then. */
export interface HeldAnswer extends AheadAnswer {
  readonly step: number;
  readonly same: Readonly<Record<string, unknown>>;
}

export interface AdvanceResult {
  readonly state: EngineState;
  /** Events emitted by this call only (also appended to state.events). */
  readonly events: readonly EngineEvent[];
  /** Set when the resolution was refused without changing state. */
  readonly rejected?: string;
}

// ── helpers ────────────────────────────────────────────────────────

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
/**
 * One advance's working copy. Its lists are copied once when it starts and grown in place:
 * copying them at every event made a long run quadratic. The state given in stays as it was.
 */
type Ctx = Omit<Mutable<EngineState>, 'events' | 'steps' | 'seenMoves'> & {
  events: EngineEvent[];
  steps: PerformedStep[];
  seenMoves: string[];
  /** seenMoves as a set, to refuse a repeat without scanning the list. */
  seen: Set<string>;
  emitted: EngineEvent[];
  /** While the answer played ahead at that step is being resolved for its own step. */
  aheadFrom?: number;
};

function emit(ctx: Ctx, e: EngineEvent): void {
  ctx.emitted.push(e);
  ctx.events.push(e);
}

function nodeOf(score: ExecutableScore, id: string): ScoreNode {
  const n = score.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`node '${id}' not in score`);
  return n;
}

function fieldsOf(score: ExecutableScore, keys: readonly string[]): StateField[] {
  return keys.map((k) => score.state.find((f) => f.name === k)!).filter(Boolean);
}

function pick(
  state: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => k in state).map((k) => [k, state[k]]));
}

function diff(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): StateChange[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys
    .filter((k) => hashOf(before[k]) !== hashOf(after[k]))
    .map((k) => ({ key: k, before: before[k], after: after[k] }));
}

export function stateHashOf(state: Readonly<Record<string, unknown>>, env: string): string {
  return hashOf({ state, env });
}

export function moveKeyOf(node: ScoreNode, stateHash: string): string {
  const moveType = node.kind === 'agent' ? `agent:${node.role}` : node.kind;
  return hashOf({ moveType, targetSite: node.id, stateHash });
}

function guardScope(ctx: Ctx): Record<string, unknown> {
  return { ...ctx.state, verdict: ctx.lastVerdict ?? null };
}

function finish(ctx: Ctx, outcome: PerformanceOutcome, reason: string, at?: string): void {
  ctx.kind = 'done';
  ctx.pause = undefined;
  ctx.outcome = outcome;
  ctx.reason = reason;
  ctx.completedAt = at ?? ctx.completedAt;
  emit(ctx, { type: 'run-completed', outcome, reason });
}

function fail(ctx: Ctx, error: string, nodeId?: string, at?: string): void {
  ctx.kind = 'failed';
  ctx.pause = undefined;
  ctx.outcome = 'failed';
  ctx.reason = error;
  ctx.completedAt = at ?? ctx.completedAt;
  emit(ctx, nodeId ? { type: 'run-failed', error, nodeId } : { type: 'run-failed', error });
}

function recordStep(
  ctx: Ctx,
  node: ScoreNode,
  extra: Partial<PerformedStep>,
  hashBefore: string,
): void {
  const performed: PerformedStep = {
    step: ctx.step,
    nodeId: node.id,
    kind: node.kind,
    moveKey: moveKeyOf(node, hashBefore),
    stateHashBefore: hashBefore,
    stateHashAfter: stateHashOf(ctx.state, ctx.env),
    changes: [],
    ...(ctx.playedAhead ? { ahead: ctx.playedAhead } : {}),
    ...extra,
  };
  ctx.playedAhead = undefined;
  ctx.steps.push(performed);
}

/** Pick the outgoing edge; returns undefined (after failing ctx) when none applies. */
function chooseEdge(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  approved = true,
): ScoreEdge | undefined {
  const out = score.edges.filter((e) => e.from === node.id);
  if (node.kind === 'condition') {
    let result: boolean;
    try {
      result = evaluateGuard(node.expression, guardScope(ctx));
    } catch (e) {
      fail(ctx, `condition '${node.id}': ${(e as Error).message}`, node.id);
      return undefined;
    }
    emit(ctx, { type: 'guard-evaluated', nodeId: node.id, expression: node.expression, result });
    return out.find((e) => e.branch === (result ? 'then' : 'else'));
  }
  const candidates =
    node.kind === 'approval'
      ? out.filter((e) => (approved ? e.branch !== 'rejected' : e.branch === 'rejected'))
      : out;
  for (const e of candidates) {
    if (e.guard === undefined) return e;
    let result: boolean;
    try {
      result = evaluateGuard(e.guard, guardScope(ctx));
    } catch (err) {
      fail(ctx, `guard on edge '${e.id}': ${(err as Error).message}`, node.id);
      return undefined;
    }
    emit(ctx, {
      type: 'guard-evaluated',
      nodeId: node.id,
      edgeId: e.id,
      expression: e.guard,
      result,
    });
    if (result) return e;
  }
  return undefined;
}

function follow(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  approved = true,
  chosen?: string,
): boolean {
  const edge = chosen
    ? score.edges.find((e) => e.id === chosen && e.from === node.id)
    : chooseEdge(score, ctx, node, approved);
  if (ctx.kind !== 'running') return false;
  if (!edge) {
    if (node.kind === 'approval' && !approved) {
      finish(ctx, 'cancelled', `rejected at '${node.id}'`);
      return false;
    }
    fail(ctx, `no transition from '${node.id}': no guard matched and no default edge`, node.id);
    return false;
  }
  emit(ctx, {
    type: 'edge-taken',
    edgeId: edge.id,
    from: edge.from,
    to: edge.to,
    carried: ctx.lastWrites,
    values: pick(ctx.state, ctx.lastWrites),
  });
  ctx.cursor = edge.to;
  return true;
}

/** node.complexity, else a state field `complexity` (1-4), else the score's. */
export function complexityFor(
  score: ExecutableScore,
  state: Readonly<Record<string, unknown>>,
  node: {
    readonly complexity?: Complexity;
    readonly complexityShift?: number;
    readonly shiftUpTo?: Complexity;
  },
): Complexity {
  if (node.complexity) return node.complexity;
  const fromState = state.complexity;
  const run =
    fromState === 1 || fromState === 2 || fromState === 3 || fromState === 4
      ? fromState
      : (score.complexity ?? 2);
  const shifted = Math.min(4, Math.max(1, run + (node.complexityShift ?? 0)));
  const capped = node.shiftUpTo ? Math.max(run, Math.min(shifted, node.shiftUpTo)) : shifted;
  return Math.min(shifted, capped) as Complexity;
}

function choicesOf(score: ExecutableScore, node: ScoreNode) {
  const label = (id: string) => score.nodes.find((n) => n.id === id)?.label ?? id;
  return score.edges
    .filter((e) => e.from === node.id)
    .map((e) => ({ edgeId: e.id, label: e.label ?? label(e.to), to: e.to }));
}

/** fanOut: the input of each parallel call, when the list splits into more than one chunk. */
function partsOf(
  node: AgentNode,
  state: Readonly<Record<string, unknown>>,
): { parts?: Readonly<Record<string, unknown>>[] } {
  if (!node.fanOut) return {};
  const list = state[node.fanOut.over];
  const per = typeof node.fanOut.per === 'number' ? node.fanOut.per : state[node.fanOut.per];
  if (!Array.isArray(list) || typeof per !== 'number' || per < 1) return {};
  const { over } = node.fanOut;
  // What the parts share first, the part's own slice last: the prompts share a longer
  // prefix, which the provider's prompt cache reuses.
  const shared = Object.entries(pick(state, node.reads)).filter(([k]) => k !== over);
  const parts: Readonly<Record<string, unknown>>[] = [];
  for (let i = 0; i < list.length; i += per) {
    parts.push(Object.fromEntries([...shared, [over, list.slice(i, i + per)]]));
  }
  const agents = node.fanOut.agents ? state[node.fanOut.agents] : undefined;
  const parallel =
    typeof agents === 'number' && Number.isFinite(agents)
      ? Math.min(MAX_AGENTS, Math.max(1, Math.round(agents)))
      : undefined;
  if (parts.length < 2) return {};
  return Object.assign(
    { parts },
    parallel ? { parallel } : {},
    (typeof node.fanOut.warm === 'string' ? state[node.fanOut.warm] === true : node.fanOut.warm)
      ? { warmFirst: true }
      : {},
  );
}

/** One part's answer, checked as if it were the whole step (shape, then the step's checks). */
function checkPart(
  raw: unknown,
  pause: AgentPause,
  i: number,
  state: Readonly<Record<string, unknown>>,
): Checked<NodeResult> {
  const c = checkAgentResult(raw, pause.outputSchema);
  if (!c.ok || !pause.checks?.length) return c;
  return acceptance(pause.checks, { ...state, ...pause.parts![i] }, c.value);
}

/**
 * Parts that passed at an earlier attempt of this step, so a retry plays only the rest.
 * Derived from the recorded attempts (replay gets the same). When every part passed,
 * the merged answer itself was rejected, so nothing is kept.
 */
function partsDoneOf(
  parts: readonly Readonly<Record<string, unknown>>[],
  pause: AgentPause,
  attempts: Ctx['attempts'],
  state: Readonly<Record<string, unknown>>,
): (NodeResult | null)[] | undefined {
  const done: (NodeResult | null)[] = parts.map(() => null);
  for (const a of attempts) {
    const got = (a.result as { parts?: unknown } | null | undefined)?.parts;
    if (!Array.isArray(got) || got.length !== parts.length) continue;
    got.forEach((p, i) => {
      if (p === undefined || p === null) return;
      const c = checkPart(p, { ...pause, parts }, i, state);
      if (c.ok) done[i] = c.value;
    });
  }
  const kept = done.filter(Boolean).length;
  return kept > 0 && kept < parts.length ? done : undefined;
}

/**
 * fanOut answers: check each part, then merge them in part order (lists are
 * concatenated). A result without `parts` (a replayed, merged one) is checked as one.
 */
function checkParts(
  raw: unknown,
  pause: AgentPause,
  transcript: AiTranscript | undefined,
  state: Readonly<Record<string, unknown>>,
): Checked<NodeResult> | undefined {
  const given = (raw as { parts?: unknown } | null | undefined)?.parts;
  if (!pause.parts || !Array.isArray(given)) return undefined;
  // A part kept from an earlier attempt need not be sent again.
  const parts = given.map((p, i) => p ?? pause.partsDone?.[i] ?? undefined);
  if (parts.length !== pause.parts.length) {
    return {
      ok: false,
      errors: [`expected ${pause.parts.length} part results, got ${parts.length}`],
    };
  }
  const errors: string[] = [];
  const values: NodeResult[] = [];
  parts.forEach((p, i) => {
    // Each part answers its own slice: the step's checks hold for it alone, so an empty part
    // cannot pass beside a full one (a gap nobody researched). Kept parts passed already.
    const kept = given[i] == null && pause.partsDone?.[i] != null;
    const c: Checked<NodeResult> =
      p === undefined
        ? { ok: false, errors: [noResult(transcript?.parts?.[i])] }
        : kept
          ? checkAgentResult(p, pause.outputSchema)
          : checkPart(p, pause, i, state);
    if (c.ok) values.push(c.value);
    else errors.push(...c.errors.map((e) => `part ${i + 1} of ${parts.length}: ${e}`));
  });
  if (errors.length > 0) return { ok: false, errors };
  const updates: Record<string, unknown> = {};
  for (const f of pause.outputSchema) {
    const lists = values.map((v) => v.updates[f.name]).filter(Array.isArray);
    if (lists.length > 0) updates[f.name] = lists.flat();
  }
  const outcomes = values.map((v) => v.verdict.outcome);
  return {
    ok: true,
    value: {
      updates,
      verdict: {
        outcome: outcomes.every((o) => o === 'applied')
          ? 'applied'
          : outcomes.includes('failed')
            ? 'failed'
            : 'skipped',
        confidence: Math.min(...values.map((v) => v.verdict.confidence)),
        shouldTerminate: values.some((v) => v.verdict.shouldTerminate),
        reason: values.map((v) => v.verdict.reason).join(' | '),
      },
    },
  };
}

/** One tier smarter for the re-check after a low-confidence answer. */
const escalate = (c: Complexity, up: boolean): Complexity =>
  up ? (Math.min(4, c + 1) as Complexity) : c;

function makePause(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  attempt: number,
  feedback?: string[],
): Pause {
  const hashBefore = stateHashOf(ctx.state, ctx.env);
  const moveKey = moveKeyOf(node, hashBefore);
  const pauseId = hashOf({ scoreId: score.id, step: ctx.step, nodeId: node.id, attempt }).slice(
    0,
    16,
  );
  if (node.kind === 'agent') {
    const pause: AgentPause = {
      kind: 'agent',
      pauseId,
      step: ctx.step,
      nodeId: node.id,
      role: node.role,
      label: node.label,
      directive: node.directive,
      ...(node.brief ? { brief: node.brief } : {}),
      goal: score.goal,
      context: score.context,
      input: pick(ctx.state, node.reads),
      outputSchema: fieldsOf(score, node.writes),
      capabilities: node.capabilities ?? [],
      ...(node.fresh ? { fresh: true } : {}),
      complexity: escalate(
        ctx.recoveries.findLast((r) => r.action === 'retry' && r.complexity)?.complexity ??
          complexityFor(score, ctx.state, node),
        ctx.attempts.some((a) => a.lowConfidence),
      ),
      improvisation: score.improvisation,
      isolated: node.isolated === true,
      ...(codeStandardFor(node) ? { codeStandard: codeStandardFor(node) } : {}),
      ...(node.cites ? { cites: node.cites } : {}),
      ...(node.citesAlso?.length ? { citesAlso: node.citesAlso } : {}),
      ...(node.sandbox ? { sandbox: true } : {}),
      ...(node.checks?.length ? { checks: node.checks } : {}),
      ...(node.otherModel ? { otherModel: true } : {}),
      ...(node.maxEffort ? { maxEffort: node.maxEffort } : {}),
      ...(node.preload ? { preload: node.preload } : {}),
      ...partsOf(node, ctx.state),
      // Parallel parts already multiply the calls: a fanned-out step plays one take.
      takes: node.fanOut ? 1 : takesFor(score.improvisation, node.role),
      ...(node.solo && solosActive(score.improvisation) ? { choices: choicesOf(score, node) } : {}),
      attempt,
      // Each human retry grants a fresh budget; attempts keep counting so pause ids never repeat.
      maxAttempts:
        (1 + (node.retries ?? DEFAULT_RETRIES)) *
        (1 + ctx.recoveries.filter((r) => r.action === 'retry').length),
      ...(feedback ? { feedback } : {}),
      moveKey,
    };
    const done =
      pause.parts && ctx.attempts.length > 0
        ? partsDoneOf(pause.parts, pause, ctx.attempts, ctx.state)
        : undefined;
    const ahead = attempt === 1 ? aheadPause(score, ctx, node) : undefined;
    return { ...pause, ...(done ? { partsDone: done } : {}), ...(ahead ? { ahead } : {}) };
  }
  if (node.kind === 'tool') {
    return {
      kind: 'tool',
      pauseId,
      step: ctx.step,
      nodeId: node.id,
      label: node.label,
      tool: node.tool,
      args: {
        ...node.args,
        ...Object.fromEntries(
          Object.entries(node.inputs ?? {}).map(([arg, f]) => [arg, ctx.state[f]]),
        ),
      },
      output: node.output,
      outputSchema: fieldsOf(score, Object.values(node.output)),
      moveKey,
    };
  }
  if (node.kind !== 'approval') throw new Error(`cannot pause at ${node.kind}`);
  return {
    kind: 'approval',
    pauseId,
    step: ctx.step,
    nodeId: node.id,
    label: node.label,
    message: node.message,
    state: ctx.state,
    shows: node.shows ?? [],
    outputSchema: fieldsOf(score, node.writes),
    ...(feedback ? { feedback } : {}),
    ...(node.unattended ? { unattended: node.unattended } : {}),
    moveKey,
  };
}

/**
 * The later step to play at the same time as this one (AgentNode.ahead), paused from the state
 * as it is now with its `input` fields set; undefined when its guard does not hold, its answer is
 * already held, or its input cannot be computed.
 */
function aheadPause(score: ExecutableScore, ctx: Ctx, node: AgentNode): AgentPause | undefined {
  const spec = node.ahead;
  if (!spec || ctx.held?.[spec.node]) return undefined;
  try {
    if (!evaluateGuard(spec.when, guardScope(ctx))) return undefined;
    const state: Record<string, unknown> = { ...ctx.state };
    for (const a of spec.input ?? [])
      state[a.field] = freezeJson(evalExpr(parseExpr(a.expr), state));
    const target = nodeOf(score, spec.node);
    const pause = makePause(score, { ...ctx, state, attempts: [], recoveries: [] }, target, 1);
    if (pause.kind !== 'agent') return undefined;
    const { ahead: _nested, ...plain } = pause;
    return plain;
  } catch {
    return undefined;
  }
}

/** Keep the answer played ahead for its step, and record it with this one. */
function holdAhead(ctx: Ctx, node: ScoreNode, pause: AgentPause, res: AgentResolution): void {
  if (!pause.ahead || !res.ahead || node.kind !== 'agent' || !node.ahead) return;
  const answer = freezeJson(structuredClone(res.ahead)) as AheadAnswer;
  const { nodeId } = pause.ahead;
  ctx.held = {
    ...ctx.held,
    [nodeId]: { ...answer, step: ctx.step, same: pick(pause.ahead.input, node.ahead.same) },
  };
  ctx.playedAhead = { nodeId, ...answer };
}

/**
 * The answer held for this step, taken out of the hold: for the step to use when the fields it
 * depended on are unchanged, else dropped (and said so).
 */
function takeHeld(ctx: Ctx, node: ScoreNode, pause: AgentPause): HeldAnswer | undefined {
  const held = ctx.held?.[node.id];
  if (!held) return undefined;
  const { [node.id]: _taken, ...rest } = ctx.held!;
  ctx.held = rest;
  const changed = Object.keys(held.same).filter(
    (k) => hashOf(held.same[k]) !== hashOf(pause.input[k]),
  );
  if (changed.length === 0) return held;
  emit(ctx, { type: 'ahead-dropped', nodeId: node.id, changed });
  return undefined;
}

/** maxVisits, raised by visitsFrom when a counter on the state is larger. */
function visitCap(node: ScoreNode, state: Readonly<Record<string, unknown>>): number | undefined {
  if (!node.visitsFrom) return node.maxVisits;
  let from: unknown;
  try {
    from = evalExpr(parseExpr(node.visitsFrom), state);
  } catch {
    from = undefined;
  }
  return typeof from === 'number' && Number.isFinite(from)
    ? Math.max(node.maxVisits ?? 0, Math.ceil(from))
    : node.maxVisits;
}

/** Run deterministic nodes until a pause or a terminal state. */
function drive(score: ExecutableScore, ctx: Ctx): void {
  while (ctx.kind === 'running') {
    const node = nodeOf(score, ctx.cursor);
    // A limit ends the run partial, keeping its state, instead of throwing the work away.
    if (ctx.step >= score.maxSteps) {
      finish(
        ctx,
        'partial',
        `stopped at the step limit (maxSteps ${score.maxSteps}) at '${node.id}'; the work so far is kept`,
      );
      return;
    }
    const visits = (ctx.visits[node.id] ?? 0) + 1;
    const cap = visitCap(node, ctx.state);
    if (cap !== undefined && visits > cap) {
      finish(
        ctx,
        'partial',
        `stopped at a limit: '${node.id}' reached maxVisits (${cap}); the work so far is kept`,
      );
      return;
    }
    const hashBefore = stateHashOf(ctx.state, ctx.env);
    const moveKey = moveKeyOf(node, hashBefore);
    if (ctx.seen.has(moveKey)) {
      fail(
        ctx,
        `repeat move refused: '${node.id}' (${node.kind}) with an identical state would loop forever`,
        node.id,
      );
      return;
    }
    ctx.seenMoves.push(moveKey);
    ctx.seen.add(moveKey);
    ctx.visits = { ...ctx.visits, [node.id]: visits };
    ctx.step += 1;
    emit(ctx, {
      type: 'node-entered',
      step: ctx.step,
      nodeId: node.id,
      kind: node.kind,
      stateHash: hashBefore,
      moveKey,
    });

    switch (node.kind) {
      case 'start':
      case 'condition':
        ctx.lastWrites = node.kind === 'start' ? Object.keys(ctx.state) : [];
        recordStep(ctx, node, {}, hashBefore);
        if (!follow(score, ctx, node)) return;
        break;
      case 'compute': {
        const before = ctx.state;
        const next: Record<string, unknown> = { ...ctx.state };
        for (const a of node.assign) {
          let value: unknown;
          try {
            value = evalExpr(parseExpr(a.expr), next);
          } catch (e) {
            fail(ctx, `compute '${node.id}' ${a.field}: ${(e as Error).message}`, node.id);
            return;
          }
          const field = score.state.find((f) => f.name === a.field)!;
          const err = checkValue(field.type, value);
          if (err) {
            fail(ctx, `compute '${node.id}' ${a.field}: ${err}`, node.id);
            return;
          }
          next[a.field] = freezeJson(value);
        }
        ctx.state = next;
        const changes = diff(before, next);
        ctx.lastWrites = node.assign.map((a) => a.field);
        recordStep(ctx, node, { changes }, hashBefore);
        emit(ctx, {
          type: 'node-completed',
          step: ctx.step,
          nodeId: node.id,
          changes,
          stateHash: stateHashOf(ctx.state, ctx.env),
        });
        if (!follow(score, ctx, node)) return;
        break;
      }
      case 'end':
        recordStep(ctx, node, {}, hashBefore);
        finish(ctx, node.outcome ?? 'success', `reached end '${node.id}'`);
        return;
      case 'agent':
      case 'approval':
      case 'tool': {
        ctx.attempts = [];
        const pause = makePause(score, ctx, node, 1);
        ctx.pause = pause;
        const held = pause.kind === 'agent' ? takeHeld(ctx, node, pause) : undefined;
        if (held && pause.kind === 'agent') {
          // Its answer was played ahead: checked and applied now, as if it had just come.
          ctx.aheadFrom = held.step;
          resolveAgent(score, ctx, node, pause, {
            kind: 'agent',
            pauseId: pause.pauseId,
            result: held.result,
            ...(held.at ? { at: held.at } : {}),
          });
          return;
        }
        emit(ctx, { type: 'paused', pause });
        return;
      }
    }
  }
}

function toCtx(st: EngineState): Ctx {
  return {
    ...st,
    events: [...st.events],
    steps: [...st.steps],
    seenMoves: [...st.seenMoves],
    seen: new Set(st.seenMoves),
    emitted: [],
  };
}

function fromCtx(ctx: Ctx, rejected?: string): AdvanceResult {
  const { emitted, seen: _seen, aheadFrom: _aheadFrom, ...state } = ctx;
  return rejected ? { state, events: emitted, rejected } : { state, events: emitted };
}

// ── public API ─────────────────────────────────────────────────────

export function createEngine(
  score: ExecutableScore,
  opts: { readonly startedAt?: string } = {},
): AdvanceResult {
  const ctx: Ctx = {
    kind: 'running',
    scoreId: score.id,
    cursor: score.start,
    step: 0,
    state: freezeJson(structuredClone(score.initialState)) as Record<string, unknown>,
    env: '',
    visits: {},
    seenMoves: [],
    attempts: [],
    recoveries: [],
    lastWrites: [],
    steps: [],
    events: [],
    startedAt: opts.startedAt ?? '',
    outcome: 'in-progress',
    seen: new Set(),
    emitted: [],
  };
  emit(ctx, {
    type: 'run-started',
    scoreId: score.id,
    state: ctx.state as Record<string, unknown>,
  });
  drive(score, ctx);
  return fromCtx(ctx);
}

export function advance(score: ExecutableScore, st: EngineState, res: Resolution): AdvanceResult {
  const ctx = toCtx(st);
  if (st.scoreId !== score.id) return fromCtx(ctx, 'resolution for a different score');
  if (st.kind !== 'running' || !st.pause) return fromCtx(ctx, `engine is ${st.kind}, not waiting`);
  if (res.pauseId !== st.pause.pauseId) {
    return fromCtx(ctx, `stale or unknown pauseId '${res.pauseId}' (open: '${st.pause.pauseId}')`);
  }
  if (res.kind === 'cancel') {
    finish(ctx, 'cancelled', res.reason || 'cancelled', res.at);
    return fromCtx(ctx);
  }
  const expected = st.pause.kind === 'stuck' ? 'recovery' : st.pause.kind;
  if (res.kind !== expected) {
    return fromCtx(ctx, `resolution kind '${res.kind}' does not match pause '${st.pause.kind}'`);
  }
  const node = nodeOf(score, st.pause.nodeId);
  if (res.kind === 'recovery') resolveRecovery(score, ctx, node, st.pause as StuckPause, res);
  else if (res.kind === 'agent')
    resolveAgent(score, ctx, node, st.pause as Extract<Pause, { kind: 'agent' }>, res);
  else if (res.kind === 'tool')
    resolveTool(score, ctx, node, st.pause as Extract<Pause, { kind: 'tool' }>, res);
  else resolveApproval(score, ctx, node, res);
  return fromCtx(ctx);
}

/** Map a tool's raw output (tool keys) to state updates (state fields) through `output`. */
export function mapToolOutput(
  output: Readonly<Record<string, string>>,
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(output).map(([key, field]) => [field, raw[key]]));
}

function resolveTool(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  pause: ToolPause,
  res: ToolResolution,
): void {
  const hashBefore = stateHashOf(ctx.state, ctx.env);
  const updates = res.updates ?? {};
  const errors = res.error ? [res.error] : validateUpdates(updates, pause.outputSchema, true);
  if (errors.length > 0) {
    recordStep(
      ctx,
      node,
      {
        attempts: [{ errors, result: res.updates, ...(res.at ? { at: res.at } : {}) }],
        ...(res.at ? { at: res.at } : {}),
      },
      hashBefore,
    );
    fail(ctx, `tool '${pause.tool}' at '${node.id}' failed: ${errors.join('; ')}`, node.id, res.at);
    return;
  }
  const before = ctx.state;
  ctx.state = { ...before, ...freezeJson(structuredClone(updates)) };
  const changes = diff(before, ctx.state);
  ctx.lastWrites = Object.keys(updates);
  ctx.pause = undefined;
  recordStep(ctx, node, { changes, updates, ...(res.at ? { at: res.at } : {}) }, hashBefore);
  emit(ctx, {
    type: 'node-completed',
    step: ctx.step,
    nodeId: node.id,
    changes,
    stateHash: stateHashOf(ctx.state, ctx.env),
  });
  ctx.completedAt = res.at ?? ctx.completedAt;
  if (follow(score, ctx, node)) drive(score, ctx);
}

/** Entries a failed subset(a, b) in the check let through that b does not have: named, so they can be fixed. */
function notInSubset(expr: string, scope: Readonly<Record<string, unknown>>): string {
  const out: string[] = [];
  const walk = (e: Expr): void => {
    if (e.t === 'call' && e.fn === 'subset' && e.args.length === 2) {
      const [a, b] = e.args.map((x) => evalExpr(x, scope));
      if (Array.isArray(a) && Array.isArray(b)) {
        const allowed = new Set(b.map((x) => JSON.stringify(x)));
        out.push(...a.filter((x) => !allowed.has(JSON.stringify(x))).map(String));
      }
    }
    if (e.t === 'call') e.args.forEach(walk);
    else if (e.t === 'bin') [e.l, e.r].forEach(walk);
    else if (e.t === 'not') walk(e.e);
    else if (e.t === 'list') e.items.forEach(walk);
  };
  try {
    walk(parseExpr(expr));
  } catch {
    return '';
  }
  const shown = [...new Set(out)];
  if (shown.length === 0) return '';
  const head = shown.slice(0, 8).map((x) => JSON.stringify(x));
  return ` Not allowed: ${head.join(', ')}${shown.length > 8 ? ` and ${shown.length - 8} more` : ''}.`;
}

const isZero = (e: Expr) => e.t === 'lit' && e.v === 0;
const cut200 = (x: string) => (x.length > 200 ? `${x.slice(0, 200)}…` : x);

/** What a failed "len(x) == 0" check found in x, named (at most 3, each cut), so it can be fixed. */
function foundEntries(expr: string, scope: Readonly<Record<string, unknown>>): string {
  const out: string[] = [];
  const walk = (e: Expr): void => {
    if (e.t === 'bin') {
      if (e.op === '==') {
        const len = isZero(e.r) ? e.l : isZero(e.l) ? e.r : undefined;
        if (len?.t === 'call' && len.fn === 'len' && len.args[0]) {
          const v = evalExpr(len.args[0], scope);
          if (Array.isArray(v))
            out.push(...v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))));
        }
      }
      [e.l, e.r].forEach(walk);
    } else if (e.t === 'call') e.args.forEach(walk);
    else if (e.t === 'not') walk(e.e);
  };
  try {
    walk(parseExpr(expr));
  } catch {
    return '';
  }
  if (out.length === 0) return '';
  return ` Found: ${out
    .slice(0, 3)
    .map((x) => JSON.stringify(cut200(x)))
    .join(', ')}${out.length > 3 ? ` and ${out.length - 3} more` : ''}.`;
}

/**
 * The allowed spelling of a path the AI wrote another way: backslashes, a leading "./", quotes or
 * backticks around it, a ":line" after it, or the workspace's absolute path before it. Undefined
 * when no such spelling is allowed (a folder, a file that is not there): that is still an error.
 */
export function canonicalEntry(entry: string, allowed: ReadonlySet<string>): string | undefined {
  let t = entry
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, '')
    .replaceAll('\\', '/');
  while (t.startsWith('./')) t = t.slice(2);
  if (allowed.has(t)) return t;
  const noLine = t.replace(/:[0-9]+(-[0-9]+)?$/, '');
  if (allowed.has(noLine)) return noLine;
  if (/^(\/|[A-Za-z]:\/)/.test(noLine))
    for (let i = noLine.indexOf('/'); i >= 0; i = noLine.indexOf('/', i + 1))
      if (allowed.has(noLine.slice(i + 1))) return noLine.slice(i + 1);
  return undefined;
}

/**
 * For each check subset(field, list) on a field the answer writes, its entries in the list's
 * spelling where one matches (canonicalEntry). Deterministic, so a replay does the same.
 */
function canonicalUpdates(
  checks: readonly AcceptanceCheck[],
  scope: Readonly<Record<string, unknown>>,
  updates: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  let out = updates;
  const walk = (e: Expr): void => {
    if (e.t === 'call') {
      const [a, b] = e.args;
      if (e.fn === 'subset' && a?.t === 'path' && a.parts.length === 1 && b) {
        const field = String(a.parts[0]);
        const list = out[field];
        const allowed = evalExpr(b, { ...scope, ...out });
        if (Array.isArray(list) && Array.isArray(allowed)) {
          const set = new Set(allowed.filter((x): x is string => typeof x === 'string'));
          const fixed = list.map((x) =>
            typeof x === 'string' && !set.has(x) ? (canonicalEntry(x, set) ?? x) : x,
          );
          if (fixed.some((x, i) => x !== list[i])) out = { ...out, [field]: fixed };
        }
      }
      e.args.forEach(walk);
    } else if (e.t === 'bin') [e.l, e.r].forEach(walk);
    else if (e.t === 'not') walk(e.e);
    else if (e.t === 'list') e.items.forEach(walk);
  };
  for (const c of checks) {
    try {
      walk(parseExpr(c.expr));
    } catch {
      // A check that does not parse or evaluate is reported by the check itself.
    }
  }
  return out;
}

/**
 * A step's own checks on its answer, evaluated against the state it would produce. Paths the
 * answer spells another way than the list a subset() check holds them to are written in its
 * spelling first (canonicalUpdates): the accepted value carries them.
 */
export function acceptance(
  checks: readonly AcceptanceCheck[],
  state: Readonly<Record<string, unknown>>,
  answer: NodeResult,
): Checked<NodeResult> {
  const updates = canonicalUpdates(checks, state, answer.updates);
  const value = updates === answer.updates ? answer : { ...answer, updates };
  const scope = { ...state, ...value.updates, verdict: value.verdict };
  const errors: string[] = [];
  for (const c of checks) {
    try {
      if (!evaluateGuard(c.expr, scope))
        errors.push(
          `${c.message} (check failed: ${c.expr})${notInSubset(c.expr, scope)}${foundEntries(c.expr, scope)}`,
        );
    } catch (e) {
      errors.push(`${c.message} (check '${c.expr}' errored: ${(e as Error).message})`);
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

function resolveRecovery(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  pause: StuckPause,
  res: RecoveryResolution,
): void {
  const { kind: _k, pauseId: _p, ...decision } = res;
  ctx.recoveries = [...ctx.recoveries, decision];
  emit(ctx, { type: 'recovered', step: ctx.step, nodeId: node.id, recovery: decision });
  if (res.action === 'stop') {
    const hashBefore = stateHashOf(ctx.state, ctx.env);
    const input = node.kind === 'agent' ? pick(ctx.state, node.reads) : {};
    recordStep(
      ctx,
      node,
      { input, attempts: ctx.attempts, recoveries: ctx.recoveries, at: res.at },
      hashBefore,
    );
    // Stopped at a step that could not answer: the work so far is kept, the run is partial.
    finish(
      ctx,
      'partial',
      `'${node.id}' gave no valid response after ${ctx.attempts.length} attempt(s), and the run was stopped there; the work so far is kept: ${pause.feedback.join('; ')}`,
      res.at,
    );
    return;
  }
  const feedback = [
    ...pause.feedback,
    ...(res.hint?.trim()
      ? [`A human looked at your previous answers and says: ${res.hint.trim()}`]
      : []),
  ];
  const next = makePause(score, ctx, node, ctx.attempts.length + 1, feedback);
  ctx.pause = next;
  emit(ctx, { type: 'paused', pause: next });
}

/**
 * Why an AI step gave no result at all, from what it said: a "result must be an
 * object" error would hide that the provider blocked the answer or the AI stopped.
 */
export function isProviderBlock(output: string): boolean {
  return /content filter|blocked by|content management policy|responsible ai/i.test(output);
}

export function noResult(transcript: AiTranscript | undefined): string {
  const said = transcript?.output.trim() ?? '';
  if (transcript?.timeLimitMs !== undefined) {
    const ms = transcript.timeLimitMs;
    const limit = ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
    const last = said ? ` It last said: "${said.slice(-300)}"` : '';
    return `no result: stopped at the ${limit} step time limit before it called submit_result: the work did not fit in one step. Retry with a hint that narrows it, or raise the limit (SYMPHONY_STEP_TIMEOUT_S, in seconds).${last}`;
  }
  if (isProviderBlock(said)) {
    return `no result: the AI provider blocked the response ("${said.slice(0, 200)}"). The same model usually blocks the same prompt again: retry at another tier (a different model), or with a hint.`;
  }
  return said
    ? `no result: the AI ended without calling submit_result. It last said: "${said.slice(-300)}"`
    : 'no result: the AI ended without calling submit_result and wrote nothing (it may have hit a limit or timed out).';
}

/** A valid answer the step asks to re-check once, because the AI was not confident. */
function lowConfidence(
  node: ScoreNode,
  ctx: Ctx,
  pause: AgentPause,
  value: NodeResult,
): string | undefined {
  if (node.kind !== 'agent' || node.verifyBelow === undefined) return undefined;
  const c = value.verdict.confidence;
  if (c >= node.verifyBelow || ctx.attempts.some((a) => a.lowConfidence)) return undefined;
  if (pause.attempt >= pause.maxAttempts) return undefined;
  return `You reported confidence ${c}, below ${node.verifyBelow} for this step. Re-check the claims you were least sure of against the evidence, fix or drop what does not hold, and answer again.`;
}

/**
 * AgentNode.preloadReport, checked item by item against what the step was given to read
 * (its `preload` list): an item the runtime's record shows was given whole is read; one cut
 * short gets a chunk with its remaining lines (`rest`); one it could not read, or one the
 * record does not mention at all, counts as not read (fails closed: no record, no read).
 * URLs are the step's own to fetch. Replay reads the recorded transcript, so this is as
 * deterministic as the answer itself.
 */
function preloadReportOf(
  node: ScoreNode,
  transcript: AiTranscript | undefined,
  pause: AgentPause,
  attempts: Ctx['attempts'],
): Record<string, string[]> {
  if (node.kind !== 'agent' || !node.preloadReport || !node.preload) return {};
  const input = pause.input;
  // A part kept from an earlier attempt was not played again: its record is that attempt's.
  const kept = (pause.partsDone ?? []).flatMap((done, i) => {
    if (!done) return [];
    const from = attempts.findLast(
      (a) =>
        (a.result as { parts?: unknown[] } | null | undefined)?.parts?.[i] != null &&
        a.transcript?.parts?.[i]?.preloaded,
    );
    return from?.transcript?.parts?.[i]?.preloaded ?? [];
  });
  const records = [
    ...[transcript, ...(transcript?.parts ?? [])].flatMap((t) => t?.preloaded ?? []),
    ...kept,
  ];
  const listed = input[node.preload];
  const expected = [
    ...new Set(
      (Array.isArray(listed) ? listed : [])
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '' && !isUrl(x))
        .map((x) => x.trim()),
    ),
  ];
  const paths: string[] = [];
  const reasons: string[] = [];
  const rest: string[] = [];
  const whole: string[] = [];
  for (const item of expected) {
    const { path, from } = itemOf(item);
    // Older records name only the file: they match an item that is not a chunk.
    const r =
      records.find((x) => x.item === item) ??
      records.find((x) => x.item === undefined && from === undefined && x.path === path);
    const missed = (why: string, next = '') => {
      paths.push(item);
      reasons.push(why);
      rest.push(next);
    };
    if (!r) missed("not in the engine's record of what it gave the step: counted as not read");
    else if (r.error) missed(`the engine could not read it (${r.error})`);
    // Nothing of it fit: no chunk (it would be the item again, and never end), reported instead.
    else if (r.omitted && r.omitted[0] <= (from ?? 1))
      missed(`lines ${r.omitted[0]}-${r.omitted[1]}: none of it fit in the prompt`);
    else if (r.omitted)
      missed(
        r.cut === 'file'
          ? `longer than one prompt can hold: lines ${r.omitted[0]}-${r.omitted[1]} are read next, as a range`
          : `lines ${r.omitted[0]}-${r.omitted[1]} left out of the prompt for the call's size: read next, as a range`,
        chunkItem(path, r.omitted[0], r.omitted[1]),
      );
    else if (r.lines > 0) whole.push(item);
    else missed('empty: nothing was given');
  }
  return Object.assign(
    { [node.preloadReport.paths]: paths, [node.preloadReport.reasons]: reasons },
    node.preloadReport.whole ? { [node.preloadReport.whole]: whole } : {},
    node.preloadReport.rest ? { [node.preloadReport.rest]: rest } : {},
  );
}

function resolveAgent(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  pause: Extract<Pause, { kind: 'agent' }>,
  res: AgentResolution,
): void {
  const aheadFrom = ctx.aheadFrom;
  ctx.aheadFrom = undefined;
  holdAhead(ctx, node, pause, res);
  const routed: ReturnType<typeof checkAgentResult> =
    checkParts(res.result, pause, res.transcript, ctx.state) ??
    (res.result === undefined
      ? { ok: false, errors: [noResult(res.transcript)] }
      : checkAgentResult(res.result, pause.outputSchema, pause.choices));
  // What the runtime could not put in the prompt is the engine's to say, from its record.
  const reported: typeof routed = routed.ok
    ? {
        ok: true,
        value: {
          ...routed.value,
          updates: {
            ...routed.value.updates,
            ...preloadReportOf(node, res.transcript, pause, ctx.attempts),
          },
        },
      }
    : routed;
  const accepted =
    reported.ok && node.kind === 'agent' && node.checks?.length
      ? acceptance(node.checks, ctx.state, reported.value)
      : reported;
  const doubt = accepted.ok ? lowConfidence(node, ctx, pause, accepted.value) : undefined;
  const checked: typeof accepted = doubt ? { ok: false, errors: [doubt] } : accepted;
  const hashBefore = stateHashOf(ctx.state, ctx.env);
  if (!checked.ok) {
    ctx.attempts = [
      ...ctx.attempts,
      {
        errors: checked.errors,
        ...(doubt ? { lowConfidence: true as const } : {}),
        result: res.result,
        ...(aheadFrom !== undefined ? { ahead: true as const } : {}),
        ...(res.transcript ? { transcript: res.transcript } : {}),
        ...(res.at ? { at: res.at } : {}),
      },
    ];
    emit(ctx, {
      type: 'response-rejected',
      nodeId: node.id,
      attempt: pause.attempt,
      errors: checked.errors,
    });
    if (pause.attempt >= pause.maxAttempts && node.kind === 'agent' && node.skipWhenStuck) {
      skipStuck(score, ctx, node, node.skipWhenStuck, checked.errors, res.at);
      return;
    }
    if (pause.attempt >= pause.maxAttempts) {
      // Out of attempts: ask a human instead of failing (a run without one answers 'stop').
      const stuck: StuckPause = {
        kind: 'stuck',
        pauseId: hashOf({
          scoreId: score.id,
          step: ctx.step,
          nodeId: node.id,
          stuck: ctx.recoveries.length,
        }).slice(0, 16),
        step: ctx.step,
        nodeId: node.id,
        label: node.label,
        feedback: checked.errors,
        attempts: ctx.attempts.length,
        complexity: pause.complexity,
        moveKey: pause.moveKey,
      };
      ctx.pause = stuck;
      emit(ctx, { type: 'paused', pause: stuck });
      return;
    }
    const next = makePause(score, ctx, node, pause.attempt + 1, checked.errors);
    ctx.pause = next;
    emit(ctx, { type: 'paused', pause: next });
    return;
  }
  const { updates, verdict } = checked.value;
  const next = pause.choices ? checked.value.next : undefined;
  const before = ctx.state;
  ctx.state = { ...before, ...freezeJson(structuredClone(updates)) };
  if (res.envHash !== undefined) ctx.env = res.envHash;
  const changes = diff(before, ctx.state);
  ctx.lastVerdict = verdict;
  ctx.lastWrites = Object.keys(updates);
  ctx.pause = undefined;
  recordStep(
    ctx,
    node,
    {
      input: pause.input,
      changes,
      updates,
      ...(res.envHash !== undefined ? { envHash: res.envHash } : {}),
      ...(next ? { next } : {}),
      verdict,
      ...(ctx.attempts.length > 0 ? { attempts: ctx.attempts } : {}),
      ...(ctx.recoveries.length > 0 ? { recoveries: ctx.recoveries } : {}),
      ...(res.transcript ? { transcript: res.transcript } : {}),
      ...(aheadFrom !== undefined ? { aheadFrom } : {}),
      ...(res.at ? { at: res.at } : {}),
    },
    hashBefore,
  );
  ctx.attempts = [];
  ctx.recoveries = [];
  emit(ctx, {
    type: 'node-completed',
    step: ctx.step,
    nodeId: node.id,
    changes,
    verdict,
    stateHash: stateHashOf(ctx.state, ctx.env),
  });
  // Only a step that failed ends the run early. One that did its work, or had nothing to do,
  // goes on: an answer it already has (a false premise included) still goes through the steps
  // and checks ahead, and the pattern has its own ends for "nothing to do".
  if (verdict.shouldTerminate && verdict.outcome === 'failed') {
    finish(ctx, 'failed', `'${node.id}' terminated: ${verdict.reason}`, res.at);
    return;
  }
  ctx.completedAt = res.at ?? ctx.completedAt;
  if (follow(score, ctx, node, true, next)) drive(score, ctx);
}

/** Out of attempts at a step the run can do without: say so in its field, record it failed, go on. */
function skipStuck(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  skip: { readonly field: string; readonly text: string },
  errors: readonly string[],
  at: string | undefined,
): void {
  const pause = ctx.pause as AgentPause;
  const hashBefore = stateHashOf(ctx.state, ctx.env);
  const updates = { [skip.field]: `${skip.text} (${errors.join('; ')})` };
  const verdict = {
    outcome: 'failed' as const,
    confidence: 0,
    shouldTerminate: false,
    reason: `no valid response after ${ctx.attempts.length} attempt(s); the run goes on without it`,
  };
  const before = ctx.state;
  ctx.state = { ...before, ...updates };
  const changes = diff(before, ctx.state);
  ctx.lastVerdict = verdict;
  ctx.lastWrites = Object.keys(updates);
  ctx.pause = undefined;
  recordStep(
    ctx,
    node,
    {
      input: pause.input,
      changes,
      updates,
      verdict,
      attempts: ctx.attempts,
      ...(at ? { at } : {}),
    },
    hashBefore,
  );
  ctx.attempts = [];
  ctx.recoveries = [];
  emit(ctx, {
    type: 'node-completed',
    step: ctx.step,
    nodeId: node.id,
    changes,
    verdict,
    stateHash: stateHashOf(ctx.state, ctx.env),
  });
  ctx.completedAt = at ?? ctx.completedAt;
  if (follow(score, ctx, node, true, undefined)) drive(score, ctx);
}

function resolveApproval(
  score: ExecutableScore,
  ctx: Ctx,
  node: ScoreNode,
  res: ApprovalResolution,
): void {
  const pause = ctx.pause as Extract<Pause, { kind: 'approval' }>;
  const updates = res.approved ? (res.updates ?? {}) : {};
  if (res.approved) {
    const errors = validateUpdates(updates, pause.outputSchema, true);
    if (errors.length > 0) {
      emit(ctx, {
        type: 'response-rejected',
        nodeId: node.id,
        attempt: ctx.attempts.length + 1,
        errors,
      });
      ctx.attempts = [
        ...ctx.attempts,
        { errors, result: updates, ...(res.at ? { at: res.at } : {}) },
      ];
      const next = makePause(score, ctx, node, ctx.attempts.length + 1, errors);
      ctx.pause = next;
      emit(ctx, { type: 'paused', pause: next });
      return;
    }
  }
  const hashBefore = stateHashOf(ctx.state, ctx.env);
  const before = ctx.state;
  ctx.state = { ...before, ...freezeJson(structuredClone(updates)) };
  const changes = diff(before, ctx.state);
  ctx.lastWrites = Object.keys(updates);
  ctx.lastVerdict = {
    outcome: res.approved ? 'applied' : 'skipped',
    confidence: 1,
    shouldTerminate: false,
    reason: res.approved ? 'approved by human' : 'rejected by human',
  };
  ctx.pause = undefined;
  const attempts = ctx.attempts;
  ctx.attempts = [];
  recordStep(
    ctx,
    node,
    {
      changes,
      updates,
      ...(attempts.length > 0 ? { attempts } : {}),
      approval: {
        approved: res.approved,
        ...(res.by ? { by: res.by } : {}),
        ...(res.askedAt ? { askedAt: res.askedAt } : {}),
        ...(res.shownAt ? { shownAt: res.shownAt } : {}),
      },
      ...(res.at ? { at: res.at } : {}),
    },
    hashBefore,
  );
  emit(ctx, {
    type: 'node-completed',
    step: ctx.step,
    nodeId: node.id,
    changes,
    stateHash: stateHashOf(ctx.state, ctx.env),
  });
  ctx.completedAt = res.at ?? ctx.completedAt;
  if (follow(score, ctx, node, res.approved)) drive(score, ctx);
}

export function toPerformance(st: EngineState): Performance {
  return {
    schemaVersion: RUN_SCHEMA_VERSION,
    engine: ENGINE_VERSION,
    scoreId: st.scoreId,
    startedAt: st.startedAt,
    ...(st.kind !== 'running' && st.completedAt ? { completedAt: st.completedAt } : {}),
    outcome: st.kind === 'running' ? 'in-progress' : st.outcome,
    ...(st.reason ? { reason: st.reason } : {}),
    finalState: st.state,
    steps: st.steps,
    events: st.events,
    ...(st.kind === 'running' && st.pause && st.attempts.length > 0
      ? { pending: { nodeId: st.pause.nodeId, step: st.pause.step, attempts: st.attempts } }
      : // Stopped while a step was being retried: what it answered is kept too.
        st.outcome === 'cancelled' && st.attempts.length > 0
        ? { pending: { nodeId: st.cursor, step: st.step, attempts: st.attempts } }
        : {}),
  };
}
