/**
 * Static validation of a pattern graph. Pure.
 * Issues carry nodeId / edgeId so the UI can highlight them on the canvas.
 */
import { unboundedLoops } from './loops.js';
import { ExprError, exprFields, parseExpr } from './expr.js';
import { checkFieldValue, isFieldType, isValidFieldName } from './schema.js';
import {
  type AheadSpec,
  CAPABILITIES,
  EFFORTS,
  type Pattern,
  type PatternGraph,
  type ScoreEdge,
  type ScoreNode,
} from './types.js';

export interface Issue {
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
}

export interface ValidationReport {
  readonly errors: Issue[];
  readonly warnings: Issue[];
}

const ID = /^[A-Za-z0-9_-]+$/;
const ROLES: ReadonlySet<string> = new Set(['assessor', 'executor']);
const CAPS: ReadonlySet<string> = new Set(CAPABILITIES);

function checkExpr(
  src: string,
  known: ReadonlySet<string>,
  where: Omit<Issue, 'message'>,
  what: string,
  errors: Issue[],
): void {
  try {
    const unknown = exprFields(parseExpr(src)).filter((f) => !known.has(f));
    if (unknown.length > 0) {
      errors.push({
        ...where,
        message: `${what} references unknown field(s): ${unknown.join(', ')}`,
      });
    }
  } catch (e) {
    const msg = e instanceof ExprError ? e.message : String(e);
    errors.push({ ...where, message: `${what} '${src}' is invalid: ${msg}` });
  }
}

/** AgentNode.ahead: another agent step, its guard, its input and the fields it depends on. */
function checkAhead(
  spec: AheadSpec,
  nodes: readonly ScoreNode[],
  at: Omit<Issue, 'message'>,
  fields: ReadonlySet<string>,
  guardFields: ReadonlySet<string>,
  errors: Issue[],
): void {
  const target = nodes.find((x) => x.id === spec.node);
  if (target?.kind !== 'agent' || target.id === at.nodeId) {
    errors.push({ ...at, message: `ahead.node '${spec.node}' must be another agent step` });
    return;
  }
  checkExpr(spec.when, guardFields, at, 'ahead.when', errors);
  for (const a of spec.input ?? []) {
    if (!fields.has(a.field))
      errors.push({ ...at, message: `ahead.input sets unknown field '${a.field}'` });
    checkExpr(a.expr, fields, at, `ahead.input '${a.field}'`, errors);
  }
  const unread = spec.same.filter((f) => !target.reads.includes(f));
  if (spec.same.length === 0 || unread.length > 0)
    errors.push({
      ...at,
      message: `ahead.same must list fields '${spec.node}' reads${unread.length ? ` (not: ${unread.join(', ')})` : ''}`,
    });
}

function checkOutEdges(
  node: ScoreNode,
  out: readonly ScoreEdge[],
  errors: Issue[],
  warnings: Issue[],
): void {
  const at = { nodeId: node.id };
  if (node.kind === 'end') {
    if (out.length > 0) errors.push({ ...at, message: 'end node cannot have outgoing edges' });
    return;
  }
  if (out.length === 0) {
    errors.push({ ...at, message: `${node.kind} node '${node.id}' has no outgoing edge` });
    return;
  }
  if (node.kind === 'agent' && node.solo) {
    if (out.length < 2)
      errors.push({ ...at, message: 'a solo node needs at least two outgoing routes' });
    for (const e of out) {
      if (e.guard || e.branch)
        errors.push({ edgeId: e.id, message: 'solo routes cannot have guards or branches' });
      if (!e.label?.trim())
        errors.push({ edgeId: e.id, message: 'solo routes need a label the AI can choose by' });
    }
    return;
  }
  if (node.kind === 'condition') {
    const branches = out.map((e) => e.branch).toSorted();
    if (out.length !== 2 || branches[0] !== 'else' || branches[1] !== 'then') {
      errors.push({
        ...at,
        message: "condition node needs exactly one 'then' and one 'else' edge",
      });
    }
    for (const e of out) {
      if (e.guard) errors.push({ edgeId: e.id, message: 'condition edges use branch, not guard' });
    }
    return;
  }
  for (const e of out) {
    if (e.branch === 'then' || e.branch === 'else') {
      errors.push({
        edgeId: e.id,
        message: `branch '${e.branch}' is only valid on condition nodes`,
      });
    }
    if ((e.branch === 'approved' || e.branch === 'rejected') && node.kind !== 'approval') {
      errors.push({
        edgeId: e.id,
        message: `branch '${e.branch}' is only valid on approval nodes`,
      });
    }
  }
  const groups =
    node.kind === 'approval'
      ? [out.filter((e) => e.branch !== 'rejected'), out.filter((e) => e.branch === 'rejected')]
      : [out];
  groups.forEach((group, gi) => {
    const defaults = group.filter((e) => !e.guard);
    if (defaults.length > 1) {
      errors.push({ ...at, message: 'at most one unguarded (default) edge per branch' });
    }
    const firstDefault = group.findIndex((e) => !e.guard);
    if (firstDefault !== -1 && firstDefault < group.length - 1) {
      errors.push({
        ...at,
        message: 'the unguarded (default) edge must be declared last; edges are tried in order',
      });
    }
    if (group.length > 0 && defaults.length === 0) {
      warnings.push({
        ...at,
        message: 'no default edge: the run fails if no guard matches',
      });
    }
    if (node.kind === 'approval' && gi === 0 && group.length === 0) {
      errors.push({ ...at, message: 'approval node needs an edge for the approved path' });
    }
  });
}

export function validateGraph(g: PatternGraph): ValidationReport {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];

  const fieldNames = new Set<string>();
  for (const f of g.state) {
    if (!isValidFieldName(f.name)) errors.push({ message: `invalid state field name '${f.name}'` });
    if (fieldNames.has(f.name)) errors.push({ message: `duplicate state field '${f.name}'` });
    fieldNames.add(f.name);
    if (!isFieldType(f.type)) {
      errors.push({ message: `state field '${f.name}' has invalid type '${String(f.type)}'` });
    } else if (f.initial !== undefined) {
      const err = checkFieldValue(f, f.initial);
      if (err) errors.push({ message: `state field '${f.name}' initial value: ${err}` });
    }
    for (const bound of ['min', 'max'] as const)
      if (f[bound] !== undefined && (f.type !== 'number' || !Number.isFinite(f[bound])))
        errors.push({
          message: `state field '${f.name}': ${bound} is for number fields, as a number`,
        });
    if (f.min !== undefined && f.max !== undefined && f.min > f.max)
      errors.push({ message: `state field '${f.name}': min is above max` });
  }
  const guardFields = new Set([...fieldNames, 'verdict']);

  const nodes = new Map<string, ScoreNode>();
  for (const n of g.nodes) {
    const at = { nodeId: n.id };
    if (!ID.test(n.id)) errors.push({ ...at, message: `invalid node id '${n.id}'` });
    if (nodes.has(n.id)) errors.push({ ...at, message: `duplicate node id '${n.id}'` });
    nodes.set(n.id, n);
    if (n.visitsFrom !== undefined) {
      checkExpr(n.visitsFrom, new Set(g.state.map((f) => f.name)), at, 'visitsFrom', errors);
      if (n.maxVisits === undefined)
        errors.push({ ...at, message: 'visitsFrom raises maxVisits: set maxVisits as the floor' });
    }
    if (n.maxVisits !== undefined && (!Number.isInteger(n.maxVisits) || n.maxVisits < 1)) {
      errors.push({ ...at, message: 'maxVisits must be a positive integer' });
    }
    const unknownField = (keys: readonly string[], what: string) => {
      for (const k of keys) {
        if (!fieldNames.has(k))
          errors.push({ ...at, message: `${what} unknown state field '${k}'` });
      }
    };
    switch (n.kind) {
      case 'agent':
        if (!ROLES.has(n.role)) errors.push({ ...at, message: `invalid role '${n.role}'` });
        if (!n.directive?.trim()) errors.push({ ...at, message: 'agent node needs a directive' });
        // A model sent the brief would get no instructions at all.
        if (n.brief !== undefined && !n.brief.trim())
          errors.push({ ...at, message: 'a brief must say what the step does, or be left out' });
        unknownField(n.reads, 'reads');
        unknownField(n.writes, 'writes');
        if (n.retries !== undefined && (!Number.isInteger(n.retries) || n.retries < 0)) {
          errors.push({ ...at, message: 'retries must be a non-negative integer' });
        }
        for (const c of n.checks ?? []) {
          if (!c.message?.trim())
            errors.push({ ...at, message: `check '${c.expr}' needs a message` });
          checkExpr(c.expr, guardFields, at, 'check', errors);
        }
        if (
          n.complexityShift !== undefined &&
          (!Number.isInteger(n.complexityShift) || Math.abs(n.complexityShift) > 3)
        ) {
          errors.push({ ...at, message: 'complexityShift must be a whole number from -3 to 3' });
        }
        if (n.shiftUpTo !== undefined && ![1, 2, 3, 4].includes(n.shiftUpTo))
          errors.push({ ...at, message: 'shiftUpTo must be a tier from 1 to 4' });
        if (n.skipWhenStuck) {
          const f = g.state.find((s) => s.name === n.skipWhenStuck!.field);
          if (!n.writes.includes(n.skipWhenStuck.field) || f?.type !== 'string')
            errors.push({
              ...at,
              message: 'skipWhenStuck.field must be a string field the step writes',
            });
        }
        if (n.maxEffort !== undefined && !EFFORTS.includes(n.maxEffort))
          errors.push({ ...at, message: `maxEffort must be one of ${EFFORTS.join(', ')}` });
        if (n.sandbox && n.role !== 'executor')
          errors.push({ ...at, message: 'sandbox is for executors (an assessor changes nothing)' });
        for (const f of n.citesAlso ?? [])
          if (!n.writes.includes(f))
            errors.push({ ...at, message: `citesAlso '${f}' must be one of the fields it writes` });
        if (n.cites !== undefined && !n.writes.includes(n.cites)) {
          errors.push({ ...at, message: `cites '${n.cites}' must be one of the fields it writes` });
        }
        if (n.complexity !== undefined && ![1, 2, 3, 4].includes(n.complexity)) {
          errors.push({ ...at, message: 'complexity must be 1, 2, 3 or 4' });
        }
        if (n.verifyBelow !== undefined && !(n.verifyBelow > 0 && n.verifyBelow <= 1)) {
          errors.push({ ...at, message: 'verifyBelow must be a confidence above 0 and at most 1' });
        }
        if (
          n.preload !== undefined &&
          (!n.reads.includes(n.preload) ||
            g.state.find((f) => f.name === n.preload)?.type !== 'string[]')
        )
          errors.push({
            ...at,
            message: `preload '${n.preload}' must be a string[] field it reads`,
          });
        if (n.preloadReport) {
          const { paths, reasons, whole, rest } = n.preloadReport;
          for (const field of [
            paths,
            reasons,
            ...(whole ? [whole] : []),
            ...(rest ? [rest] : []),
          ]) {
            if (g.state.find((f) => f.name === field)?.type !== 'string[]')
              errors.push({ ...at, message: `preloadReport '${field}' must be a string[] field` });
            if (n.writes.includes(field))
              errors.push({
                ...at,
                message: `preloadReport '${field}' is filled by the engine: the AI may not write it`,
              });
          }
          if (n.preload === undefined)
            errors.push({ ...at, message: 'preloadReport needs a preload field to report on' });
        }
        if (n.fanOut) {
          const typeOf = (name: string) => g.state.find((f) => f.name === name)?.type;
          const isList = (name: string) => String(typeOf(name) ?? '').endsWith('[]');
          const { over, per, agents, warm } = n.fanOut;
          if (agents !== undefined && typeOf(agents) !== 'number')
            errors.push({ ...at, message: `fanOut.agents '${agents}' must be a number field` });
          if (typeof warm === 'string' && typeOf(warm) !== 'boolean')
            errors.push({ ...at, message: `fanOut.warm '${warm}' must be a boolean field` });
          if (!n.reads.includes(over) || !isList(over))
            errors.push({ ...at, message: `fanOut.over '${over}' must be a list field it reads` });
          if (
            typeof per === 'number' ? !Number.isInteger(per) || per < 1 : typeOf(per) !== 'number'
          )
            errors.push({
              ...at,
              message: 'fanOut.per must be a positive whole number or a number field',
            });
          for (const w of n.writes.filter((x) => !isList(x)))
            errors.push({
              ...at,
              message: `fanOut steps merge lists: '${w}' must be a list field`,
            });
          if (n.solo) errors.push({ ...at, message: 'a fanOut step cannot be a solo' });
        }
        if (n.solo && n.role !== 'assessor') {
          errors.push({
            ...at,
            message: 'solo points must be assessors (they choose; executors act)',
          });
        }
        for (const cap of n.capabilities ?? []) {
          if (!CAPS.has(cap)) errors.push({ ...at, message: `unknown capability '${cap}'` });
        }
        if (n.ahead) checkAhead(n.ahead, g.nodes, at, fieldNames, guardFields, errors);
        break;
      case 'compute':
        if (n.assign.length === 0)
          errors.push({ ...at, message: 'compute node needs assignments' });
        for (const a of n.assign) {
          unknownField([a.field], 'assigns');
          checkExpr(a.expr, fieldNames, at, `assignment to '${a.field}'`, errors);
        }
        break;
      case 'condition':
        checkExpr(n.expression, guardFields, at, 'condition', errors);
        break;
      case 'approval':
        unknownField(n.writes, 'writes');
        break;
      case 'tool':
        if (!n.tool?.trim()) errors.push({ ...at, message: 'tool node needs a tool name' });
        if (!n.output || Object.keys(n.output).length === 0) {
          errors.push({ ...at, message: 'tool node needs an output mapping' });
        } else {
          unknownField(Object.values(n.output), 'output writes');
        }
        unknownField(Object.values(n.inputs ?? {}), 'inputs');
        break;
      case 'start':
      case 'end':
        break;
      default:
        errors.push({ ...at, message: `unknown node kind '${(n as { kind: string }).kind}'` });
    }
  }

  const starts = g.nodes.filter((n) => n.kind === 'start');
  if (starts.length !== 1)
    errors.push({ message: `need exactly one start node, found ${starts.length}` });
  if (!nodes.has(g.start) || nodes.get(g.start)?.kind !== 'start') {
    errors.push({ message: `start '${g.start}' must reference the start node` });
  }
  if (g.maxSteps !== undefined && (!Number.isInteger(g.maxSteps) || g.maxSteps < 1)) {
    errors.push({ message: 'maxSteps must be a positive integer' });
  }
  const grouped = new Set<string>();
  const groupIds = new Set<string>();
  for (const grp of g.groups ?? []) {
    if (!ID.test(grp.id)) errors.push({ message: `invalid phase id '${grp.id}'` });
    if (groupIds.has(grp.id) || nodes.has(grp.id)) {
      errors.push({ message: `phase id '${grp.id}' clashes with another phase or node` });
    }
    groupIds.add(grp.id);
    if (!grp.label?.trim()) errors.push({ message: `phase '${grp.id}' needs a label` });
    if (grp.nodes.length === 0) errors.push({ message: `phase '${grp.id}' has no steps` });
    for (const id of grp.nodes) {
      const n = nodes.get(id);
      if (!n) errors.push({ message: `phase '${grp.id}' lists unknown node '${id}'` });
      else if (n.kind === 'start')
        errors.push({ nodeId: id, message: 'the start node cannot be inside a phase' });
      if (grouped.has(id))
        errors.push({ nodeId: id, message: `node '${id}' is in more than one phase` });
      grouped.add(id);
    }
  }
  for (const n of g.nodes) {
    if (n.kind === 'approval') {
      for (const k of n.shows ?? []) {
        if (!fieldNames.has(k))
          errors.push({ nodeId: n.id, message: `shows unknown state field '${k}'` });
      }
    }
  }
  if (g.complexity !== undefined && ![1, 2, 3, 4].includes(g.complexity)) {
    errors.push({ message: 'complexity must be 1, 2, 3 or 4' });
  }
  if (g.improvisation !== undefined && ![0, 1, 2, 3, 4].includes(g.improvisation)) {
    errors.push({ message: 'improvisation must be 0..4' });
  }

  const edgeIds = new Set<string>();
  const outgoing = new Map<string, ScoreEdge[]>();
  for (const e of g.edges) {
    const at = { edgeId: e.id };
    if (edgeIds.has(e.id)) errors.push({ ...at, message: `duplicate edge id '${e.id}'` });
    edgeIds.add(e.id);
    if (!nodes.has(e.from)) errors.push({ ...at, message: `edge from unknown node '${e.from}'` });
    if (!nodes.has(e.to)) errors.push({ ...at, message: `edge to unknown node '${e.to}'` });
    if (nodes.get(e.to)?.kind === 'start')
      errors.push({ ...at, message: 'edges cannot enter the start node' });
    if (e.guard !== undefined) checkExpr(e.guard, guardFields, at, 'guard', errors);
    outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e]);
  }
  for (const n of g.nodes) checkOutEdges(n, outgoing.get(n.id) ?? [], errors, warnings);

  // Reachability: forward from start, backward from ends.
  const reach = new Set<string>();
  const stack = nodes.has(g.start) ? [g.start] : [];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (reach.has(id)) continue;
    reach.add(id);
    for (const e of outgoing.get(id) ?? []) stack.push(e.to);
  }
  for (const n of g.nodes) {
    if (!reach.has(n.id))
      errors.push({ nodeId: n.id, message: `node '${n.id}' is unreachable from start` });
  }
  const ends = g.nodes.filter((n) => n.kind === 'end').map((n) => n.id);
  if (!ends.some((id) => reach.has(id)))
    errors.push({ message: 'no end node is reachable from start' });

  const canFinish = new Set<string>(ends);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of g.edges) {
      if (canFinish.has(e.to) && !canFinish.has(e.from)) {
        canFinish.add(e.from);
        grew = true;
      }
    }
  }
  for (const id of reach) {
    if (!canFinish.has(id))
      warnings.push({ nodeId: id, message: `no path from '${id}' to an end node` });
  }
  for (const loop of unboundedLoops(g))
    warnings.push({
      nodeId: loop[0]!,
      message: `loop ${loop.join(' → ')} has no bound: give a node in it maxVisits (or visitsFrom), or guard it with a counter it increments against a max* field (only maxSteps stops it now)`,
    });

  return { errors, warnings };
}

export function validatePattern(p: Pattern): ValidationReport {
  const report = validateGraph(p);
  const errors = [...report.errors];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(p.name)) {
    errors.push({ message: `pattern name '${p.name}' must be kebab-case` });
  }
  if (!p.description?.trim()) errors.push({ message: 'pattern needs a description' });
  const fields = new Set(p.state.map((f) => f.name));
  for (const k of p.requiredContext) {
    if (!fields.has(k)) errors.push({ message: `requiredContext '${k}' is not a state field` });
  }
  for (const k of p.result ?? []) {
    if (!fields.has(k)) errors.push({ message: `result '${k}' is not a state field` });
  }
  if (p.goalFrom !== undefined) {
    const field = p.state.find((f) => f.name === p.goalFrom);
    if (!p.requiredContext.includes(p.goalFrom) || field?.type !== 'string') {
      errors.push({ message: `goalFrom '${p.goalFrom}' must be a required string input` });
    }
  }
  if (p.checkout !== undefined && p.state.find((f) => f.name === p.checkout)?.type !== 'string')
    errors.push({ message: `checkout '${p.checkout}' must be a string state field` });
  return { errors, warnings: report.warnings };
}
