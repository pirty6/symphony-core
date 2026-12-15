/**
 * Scope: what to benchmark when the thing to optimize is a whole workflow (a game session,
 * a request through a codebase and the services it calls). Top-down, like detection: map the
 * whole first, measure it once if it can be played, then benchmark the slice that is the most
 * probable path, under its heaviest realistic load, made only of code you control. What you
 * do not control (external APIs, services) is replaced by recordings you provide: the AI
 * never calls them. At the end the whole workflow is played again, to confirm the gain the
 * slice measured carries over to it.
 */
import { PRIVILEGED_COMMAND } from '../../core/bench.js';
import type { ScoreEdge, ScoreNode, StateField } from '../../core/types.js';
import type { Fragment } from './debate.js';

/** How a dependency is written in `dependencies`: who controls it, and how the benchmark replaces it. */
const DEPENDENCY = ' — (CONTROLLED|EXTERNAL) — ';

/** Where the whole workflow runs: like the benchmark (same machine, build, isolation), for longer. */
const WHOLE_RUN = {
  host: 'benchHost',
  reserveCore: 'benchReserveCore',
  build: 'buildCommand',
  timeoutMs: 'wholeTimeoutMs',
} as const;

export const SCOPE_STATE: readonly StateField[] = [
  {
    name: 'workflow',
    type: 'string',
    description: 'The whole path end to end: entry point, steps, where each runs',
  },
  {
    name: 'dependencies',
    type: 'string[]',
    description:
      'Each one "name — CONTROLLED|EXTERNAL — how the benchmark replaces or keeps it" (EXTERNAL: you cannot change it: APIs, services, drivers)',
  },
  {
    name: 'mappedEvidence',
    type: 'string[]',
    description:
      'Evidence in the workspace of which path is most used (logs, telemetry, traces, analytics), cited',
  },
  {
    name: 'usageEvidence',
    type: 'string',
    description:
      'What you know of the most probable path (e.g. "players spend most of their time in the middle of the map"), or where its data is',
  },
  {
    name: 'recordings',
    type: 'string[]',
    description:
      'Recorded responses of the external dependencies (files in the workspace) the benchmark replays instead of calling them; you provide them',
  },
  {
    name: 'wholeCommand',
    type: 'string',
    description:
      'Command that plays the whole workflow end to end (empty: it cannot be played, e.g. hours long); the engine runs it only once you approve',
  },
  {
    name: 'wholeProfileCommands',
    type: 'string[]',
    description: 'Coarse profiler commands over the whole workflow: where its time goes, by phase',
  },
  {
    name: 'wholeRuns',
    type: 'number',
    initial: 1,
    min: 1,
    description: 'Runs of the whole workflow',
  },
  {
    name: 'wholeTimeoutMs',
    type: 'number',
    initial: 1_800_000,
    min: 1000,
    description: 'Longest one run of the whole workflow may take',
  },
  { name: 'wholePassed', type: 'boolean' },
  { name: 'wholeBeforeMs', type: 'number', description: 'The whole workflow before any change' },
  { name: 'wholeAfterMs', type: 'number', description: 'The whole workflow after the changes' },
  { name: 'wholeOutput', type: 'string', description: 'The last whole run, by the engine' },
  { name: 'wholeProfile', type: 'string', description: 'Where the whole workflow spends its time' },
  {
    name: 'slice',
    type: 'string',
    description: 'The part of the workflow the benchmark plays, and why that part',
  },
  {
    name: 'sliceShare',
    type: 'number',
    initial: 100,
    description:
      'Share (0-100) of the whole workflow the slice takes; 100 when the whole could not be measured',
  },
  {
    name: 'pathEvidence',
    type: 'string[]',
    description:
      'Why the slice is the most probable path: cited mappedEvidence, usageEvidence or wholeProfile numbers',
  },
];

export interface ScopeConfig {
  /** Where the scope hands on: the benchmark step, which plays the slice. */
  readonly next: string;
  /** Where the run ends when the person rejects the scope. */
  readonly rejected: string;
}

/** Map the workflow, the person's go, the whole measured once (when it can be), the slice. */
export function scopePhase(cfg: ScopeConfig): Fragment {
  const nodes: ScoreNode[] = [
    {
      id: 'mapWorkflow',
      kind: 'agent',
      role: 'assessor',
      label: 'Map the workflow',
      directive: `Read the code (you run nothing) and map the workflow \`target\` names, end to end, from the big picture down. In \`workflow\`, its entry point and steps and where each runs. In \`dependencies\`, every dependency it reaches, one per entry as "name${DEPENDENCY.replace('(CONTROLLED|EXTERNAL)', 'CONTROLLED or EXTERNAL')}how the benchmark replaces or keeps it": EXTERNAL is what this code cannot change (an external API, a service, a driver); a benchmark replays recorded responses for each EXTERNAL call (the person provides them), so it is repeatable and measures only code you control. In \`mappedEvidence\`, cite what the workspace says about which path is used most (logs, telemetry, traces, analytics config) as "path:line — what it shows"; leave it empty if there is none, and the person is asked. If the whole workflow can be played from a command in a reasonable time, write it in \`wholeCommand\` (the engine runs it only after the person approves, with its own time limit) and coarse profiler commands over it in \`wholeProfileCommands\` (where the time goes by phase, including time waiting on EXTERNAL dependencies), using the run's own rights; otherwise leave both empty and say why in \`workflow\`.`,
      reads: ['target', 'hint', 'usageEvidence', 'recordings'],
      writes: [
        'workflow',
        'dependencies',
        'mappedEvidence',
        'wholeCommand',
        'wholeProfileCommands',
      ],
      retries: 2,
      complexityShift: 1,
      checks: [
        { expr: 'len(workflow) > 0', message: 'Map the workflow end to end.' },
        {
          expr: `len(positions(dependencies, "${DEPENDENCY}")) == len(dependencies)`,
          message:
            'Write each dependency as "name — CONTROLLED or EXTERNAL — how the benchmark replaces or keeps it".',
        },
        {
          expr: `len(positions(wholeProfileCommands, "${PRIVILEGED_COMMAND}")) == 0`,
          message: "Profilers run with the run's own rights: no sudo, ssh or the like.",
        },
      ],
    },
    {
      id: 'approveScope',
      kind: 'approval',
      label: 'Approve scope',
      message:
        'This is the workflow and what it depends on. Approve to let the engine play the whole workflow once (if a command is given) and choose the slice to benchmark. Say what you know of the most probable path in usageEvidence, above all when there is no evidence in the workspace; list in recordings the recorded responses that stand in for each EXTERNAL dependency.',
      writes: ['usageEvidence', 'recordings'],
      shows: ['workflow', 'dependencies', 'mappedEvidence', 'wholeCommand', 'wholeProfileCommands'],
    },
    {
      id: 'hasWhole',
      kind: 'condition',
      label: 'Whole playable?',
      expression: '!empty(wholeCommand)',
    },
    {
      id: 'measureWhole',
      kind: 'tool',
      label: 'Play the whole workflow',
      tool: 'bench.run',
      args: { warmup: 0 },
      inputs: { command: 'wholeCommand', runs: 'wholeRuns', ...WHOLE_RUN },
      output: { passed: 'wholePassed', value: 'wholeBeforeMs', output: 'wholeOutput' },
    },
    {
      id: 'profileWhole',
      kind: 'tool',
      label: 'Profile the whole workflow',
      tool: 'bench.profile',
      inputs: { commands: 'wholeProfileCommands', ...WHOLE_RUN },
      output: { output: 'wholeProfile' },
    },
    {
      id: 'chooseSlice',
      kind: 'agent',
      role: 'assessor',
      label: 'Choose the slice',
      directive:
        'Choose the part of `workflow` to benchmark: the most probable path, under its heaviest realistic load, made of code you control. A benchmark of the whole thing is rarely quick or repeatable (a game played into every corner takes hours); a slice is, when it is where the time goes in the situation people are actually in. Weigh how probable each path is (`usageEvidence` from the person first, then `mappedEvidence`) against how much of the cost it holds (`wholeProfile`, when the whole was played). Write the slice in `slice` with why, its share of the whole workflow in `sliceShare` (0-100, from `wholeProfile`; 100 when the whole was not played) and in `pathEvidence` the evidence behind it, each entry citing usageEvidence, a mappedEvidence entry or wholeProfile numbers. If most of the time is spent waiting on EXTERNAL dependencies, say so in `slice`: the fix is then on this side of them (cache, batch, overlap the calls), so the slice includes how this code calls them.',
      reads: [
        'target',
        'hint',
        'workflow',
        'dependencies',
        'mappedEvidence',
        'usageEvidence',
        'recordings',
        'wholeOutput',
        'wholeProfile',
      ],
      writes: ['slice', 'sliceShare', 'pathEvidence'],
      retries: 2,
      checks: [
        { expr: 'len(slice) > 0', message: 'Say which slice to benchmark and why.' },
        {
          expr: 'sliceShare > 0 && sliceShare <= 100',
          message: 'sliceShare is the share of the whole workflow, above 0 and up to 100.',
        },
        {
          expr: 'len(pathEvidence) > 0',
          message: 'Give the evidence that this is the most probable path.',
        },
      ],
    },
  ];
  const edges: ScoreEdge[] = [
    { id: 'map-approve', from: 'mapWorkflow', to: 'approveScope' },
    { id: 'approveScope-whole', from: 'approveScope', to: 'hasWhole', branch: 'approved' },
    { id: 'approveScope-rejected', from: 'approveScope', to: cfg.rejected, branch: 'rejected' },
    { id: 'hasWhole-measure', from: 'hasWhole', to: 'measureWhole', branch: 'then' },
    {
      id: 'hasWhole-slice',
      from: 'hasWhole',
      to: 'chooseSlice',
      branch: 'else',
      label: 'cannot be played whole',
    },
    { id: 'measureWhole-profile', from: 'measureWhole', to: 'profileWhole' },
    { id: 'profileWhole-slice', from: 'profileWhole', to: 'chooseSlice' },
    { id: 'slice-next', from: 'chooseSlice', to: cfg.next },
  ];
  return {
    state: SCOPE_STATE,
    nodes,
    edges,
    entry: 'mapWorkflow',
    exit: 'chooseSlice',
    group: {
      id: 'scopePhase',
      label: 'Scope',
      description:
        'The whole workflow first, then the slice to benchmark: the most probable path, code you control',
      nodes: [
        'mapWorkflow',
        'approveScope',
        'hasWhole',
        'measureWhole',
        'profileWhole',
        'chooseSlice',
      ],
    },
  };
}

export interface WholeCheckConfig {
  /** Where to go when the whole workflow got faster too, or could not be played. */
  readonly next: string;
  /** Where the run ends when the slice got faster but the whole workflow did not. */
  readonly notCarried: string;
}

/** After the review: play the whole workflow again; the slice's gain must show in it. */
export function wholeCheckPhase(cfg: WholeCheckConfig): Fragment {
  const nodes: ScoreNode[] = [
    {
      id: 'wholeDue',
      kind: 'condition',
      label: 'Whole played before?',
      expression: 'wholePassed',
    },
    {
      id: 'verifyWhole',
      kind: 'tool',
      label: 'Play the whole workflow again',
      tool: 'bench.run',
      args: { warmup: 0 },
      inputs: { command: 'wholeCommand', runs: 'wholeRuns', ...WHOLE_RUN },
      output: { passed: 'wholePassed', value: 'wholeAfterMs', output: 'wholeOutput' },
    },
    {
      id: 'recordWhole',
      kind: 'compute',
      label: 'Record the whole',
      assign: [
        {
          field: 'history',
          expr: 'append(history, "whole workflow · " + text(wholeBeforeMs) + " -> " + if(wholePassed, text(wholeAfterMs) + " ms", "failed: " + wholeOutput))',
        },
      ],
    },
    {
      id: 'carriedOver',
      kind: 'condition',
      label: 'Faster as a whole?',
      expression: 'wholePassed && wholeAfterMs < wholeBeforeMs',
    },
  ];
  const edges: ScoreEdge[] = [
    { id: 'wholeDue-verify', from: 'wholeDue', to: 'verifyWhole', branch: 'then' },
    {
      id: 'wholeDue-next',
      from: 'wholeDue',
      to: cfg.next,
      branch: 'else',
      label: 'whole not playable',
    },
    { id: 'verify-record', from: 'verifyWhole', to: 'recordWhole' },
    { id: 'record-carried', from: 'recordWhole', to: 'carriedOver' },
    { id: 'carried-next', from: 'carriedOver', to: cfg.next, branch: 'then' },
    {
      id: 'carried-not',
      from: 'carriedOver',
      to: cfg.notCarried,
      branch: 'else',
      label: 'the slice got faster, the whole did not',
    },
  ];
  return {
    state: SCOPE_STATE,
    nodes,
    edges,
    entry: 'wholeDue',
    group: {
      id: 'wholeCheckPhase',
      label: 'Whole workflow',
      description: 'The gain the slice measured must show in the whole workflow',
      nodes: ['wholeDue', 'verifyWhole', 'recordWhole', 'carriedOver'],
    },
  };
}
