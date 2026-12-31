import { PRIVILEGED_COMMAND } from '../core/bench.js';
import type { Pattern } from '../core/types.js';
import { withState } from './phases/debate.js';
import { editVerifyPhase } from './phases/editVerify.js';
import { DEMO_LENSES } from './phases/lenses.js';
import { PR_REVIEW_ENTRY, prReviewPhase } from './phases/prReview.js';
import { scopePhase, wholeCheckPhase } from './phases/scope.js';

const v = (reason: string, confidence = 0.9) => ({
  outcome: 'applied' as const,
  confidence,
  shouldTerminate: false,
  reason,
});

const LEVELS = '["SYSTEM", "ALGORITHMIC", "MICRO"]';

/** The engine's own measurement: better than where the round started by at least minGain. */
const FASTER =
  'if(lowerIsBetter, value <= startValue * (1 - minGain), value >= startValue * (1 + minGain))';

/**
 * Memory and storage are traded for speed like accuracy is (a cache, a lookup table): the
 * engine measures both and holds them to the person's limit, against the run's baseline so
 * rounds cannot add up past it. 0 is no limit; an unmeasured footprint (0 KB) is not held.
 */
const WITHIN_FOOTPRINT =
  '(maxMemoryGrowth == 0 || ((baselineMemoryKb == 0 || peakMemoryKb <= baselineMemoryKb * (1 + maxMemoryGrowth)) && (baselineStorageKb == 0 || storageKb <= baselineStorageKb * (1 + maxMemoryGrowth))))';

/** The engine's own measurement: better than where the round started by at least minGain, within the footprint limit. */
const IMPROVED = `benchPassed && ${FASTER} && ${WITHIN_FOOTPRINT}`;

/** Each round's footprint in the history, when the engine could measure it. */
const FOOTPRINT_HISTORY =
  'if(peakMemoryKb > 0, " · peak memory " + text(startMemoryKb) + " -> " + text(peakMemoryKb) + " KB", "") + if(len(buildArtifacts) > 0, " · on disk " + text(startStorageKb) + " -> " + text(storageKb) + " KB", "")';

/**
 * Steps of its resolution a cost must span when the benchmark is set up: a 100× gain then
 * still shows as 10 steps, instead of reading as 0.
 */
const RESPONSIVE_STEPS = 1000;

/** A cost printed as less than its last digit: it is somewhere below it, not 0. */
const BELOW_RESOLUTION = 'lowerIsBetter && value < benchResolution';

const TARGET_MET =
  'targetValue == 0 || if(lowerIsBetter, value <= targetValue, value >= targetValue)';

/**
 * The number decides every change, so it must be the one the target is about. A metric
 * that was given is kept; otherwise the benchmark step chooses it and says why.
 */
const CHOOSE_METRIC =
  'If `givenMetric` is set, measure exactly that and name it. Otherwise choose the metric that best measures `target`: the cost the person actually feels in that situation (frame time for a frame-rate drop, p95 or p99 latency for slow requests, items per second for a batch job, peak memory for memory pressure, time to first screen for a slow start). Prefer a worst-case statistic (p95, p99, max) when spikes are the problem and the median when steady cost is, and a quantity that falls in proportion to the work removed (frame time in ms rather than fps). Wall-clock time of the whole command (leave `metric` empty: the engine times it) is right only when that duration is the problem (a build, a CLI command); say so in `metricReason`. Set `lowerIsBetter` to match (false for throughput). Print the metric with enough digits that a result 1000 times better still shows as a number other than 0 (e.g. printf %.6g, or a smaller unit such as ns); a benchmark that cannot see the change is no longer responsive.';

/**
 * A debug build runs slower, and slower in other places, than the one that ships: the
 * benchmark and the profile use the shipped configuration.
 */
const CHOOSE_BUILD =
  'If `givenBuild` is set, build exactly that way. Otherwise find out whether the code under test is built before it runs (a compiler, a bundler or a release flag: Makefile, CMake, Cargo, go build, dotnet -c Release, a production bundle, NODE_ENV=production) or runs from source with no build step, and how it is built when it ships. Benchmark that configuration, optimizations on (e.g. -O2, --release, -c Release): never a debug build unless a debug build is what ships, since it runs slower and slows down in other places. List in `buildArtifacts` what the build produces and any cache or file the program writes to disk (paths in the workspace): the engine measures their size, as memory is a cost too. Write `buildCommand`: the command that builds it that way (e.g. "make", "cc -O2 -o bench/fib bench/fib.c fib.c"), empty only when the code runs from source; and `buildReason`: why that is how it ships, or why there is no build. The engine runs `buildCommand` itself before every measurement, on the machine that measures, which may be another one (`benchHost`) with a copy of the source files and none of their build output: `benchCommand` runs what `buildCommand` produced and never builds. Put build output where git ignores it (add it to .gitignore).';

/** Profile and plan run once per round, and again for each rediagnosis. */
const ROUND_VISITS = { maxVisits: 10, visitsFrom: 'maxRounds + maxDiagnoses + 2' } as const;
/** The benchmark plays after every tested edit. */
const EDIT_VISITS = { maxVisits: 20, visitsFrom: 'maxEdits + 2' } as const;

/**
 * The diff since the run began also holds the benchmark the run wrote and the person
 * approved: seen as part of the edit, a reviewer asked for it to be undone (the fibonacci
 * trial), and the edit then broke the measure.
 */
const LOCKED_BENCHMARK =
  '`benchFiles` are the benchmark: written before the edit, approved by the person and locked by the engine, which checked that the edit left them as approved. They are in the diff only because the run wrote them; they are not part of the change under review. Never ask to change, restore or remove them: a problem you see in them is a NIT for a later run, never BLOCKING.';

const edit = editVerifyPhase({
  applyDirective:
    'Optimize as `plan` says, at the `level` it was planned for, without changing behaviour beyond the approved `accuracyCost`, `memoryCost` and `tradeoffs`: every entry of `invariants` must still hold and tests are not weakened. Keep the code flexible and maintainable. Never edit, restore or remove `benchFiles`, even when a review comment asks: the benchmark is the measure and the engine keeps it as approved. If `failureReason` says the benchmark did not improve, the change does not remove the cost: undo it and try another way.',
  applyReads: [
    'target',
    'files',
    'plan',
    'level',
    'hotspots',
    'accuracyCost',
    'memoryCost',
    'tradeoffs',
    'invariants',
    'benchFiles',
    'history',
    'reviewComments',
  ],
  triageReads: ['target', 'level', 'plan', 'invariants'],
  success: 'checkBench',
  reviewedExit: 'acceptAnyway',
  giveUp: 'gaveUp',
  rediagnose: { node: 'planProfile', gaps: 'detectGaps' },
});
const scope = scopePhase({ next: 'designBench', rejected: 'scopeRejected' });
const whole = wholeCheckPhase({ next: 'reachedTarget', notCarried: 'notInWhole' });
const prReview = prReviewPhase({
  subject: 'target',
  against: ['plan', 'accuracyCost', 'memoryCost', 'tradeoffs', 'invariants'],
  edit: 'apply',
  approved: whole.entry,
  stopped: 'reviewStopped',
  reviewNote: ` The change is an optimization: \`history\` holds what the engine measured each round. A loss of accuracy beyond the approved \`accuracyCost\`, memory or storage beyond \`memoryCost\` (the history has the peak memory and on-disk size the engine measured), behaviour beyond \`tradeoffs\`, or code made hard to change for a small gain, is BLOCKING. ${LOCKED_BENCHMARK}`,
  reviewReads: ['history', 'accuracyCost', 'memoryCost', 'tradeoffs', 'benchFiles'],
});

/**
 * Optimize (after Garney and Preisz, Video Game Optimization): benchmark, detect, solve,
 * check, repeat. The engine plays the benchmark and judges every change by its numbers;
 * detection works top-down (system, then algorithmic, then micro) and the solution stays
 * at the level the problem was found. Tests are the oracle for behaviour, as in refactor.
 */
export const optimize: Pattern = {
  name: 'optimize',
  description:
    'Make something measurably faster: a benchmark the engine plays, top-down detection (system, algorithmic, micro), a solution at the same level, re-measured each round until the target is met.',
  verbTriggers: [
    'optimize',
    'optimise',
    'speed up',
    'faster',
    'slow',
    'performance',
    'latency',
    'throughput',
    'bottleneck',
  ],
  requiredContext: ['target'],
  goalFrom: 'target',
  result: [
    'history',
    'slice',
    'sliceShare',
    'wholeBeforeMs',
    'wholeAfterMs',
    'baselineValue',
    'value',
    'targetMet',
    'level',
    'hotspots',
    'accuracyCost',
    'memoryCost',
    'tradeoffs',
    'reviewDecision',
    'reviewComments',
    'changedFiles',
    'failureKind',
    'failureReason',
  ],
  maxSteps: 400,
  state: withState(
    [
      {
        name: 'target',
        type: 'string',
        description:
          'What is slow, in which real situation (e.g. "the explosion scene drops to 20 fps")',
      },
      {
        name: 'hint',
        type: 'string',
        description:
          'Optional constraints, above all the accuracy the results need (exact math, or visual only)',
      },
      {
        name: 'benchCommand',
        type: 'string',
        description: 'Command that plays the benchmark (empty: one is written)',
      },
      {
        name: 'metric',
        type: 'string',
        description:
          'Regular expression for the number the benchmark prints, first group (empty: the benchmark step picks the metric that best measures the target)',
      },
      {
        name: 'buildCommand',
        type: 'string',
        description:
          'Command that builds the code the way it ships, run by the engine before every measurement on the machine that measures (empty: the benchmark step finds out whether there is a build)',
      },
      {
        name: 'buildReason',
        type: 'string',
        description: 'Why that is how the code ships, or why it has no build',
      },
      {
        name: 'givenBuild',
        type: 'string',
        description: 'The build you gave, if any: the benchmark step keeps it as it is',
      },
      {
        name: 'givenMetric',
        type: 'string',
        description: 'The metric you gave, if any: the benchmark step keeps it as it is',
      },
      {
        name: 'metricName',
        type: 'string',
        description: 'What the number is: quantity, statistic and unit (e.g. "p95 frame time, ms")',
      },
      {
        name: 'metricReason',
        type: 'string',
        description: 'Why that number best measures the target',
      },
      {
        name: 'lowerIsBetter',
        type: 'boolean',
        initial: true,
        description: 'False for throughput such as fps or ops/s',
      },
      {
        name: 'targetValue',
        type: 'number',
        description: 'Where the metric needs to be (0: one round that improves it)',
      },
      {
        name: 'scenario',
        type: 'string',
        description: 'The real, worst-case situation the benchmark plays, and why it is the one',
      },
      {
        name: 'benchFiles',
        type: 'string[]',
        description: 'Files the benchmark is made of: locked while optimizing',
      },
      { name: 'benchRuns', type: 'number', initial: 5, min: 3, description: 'Measured runs' },
      {
        name: 'benchHost',
        type: 'string',
        description:
          "Another machine to play the benchmark on, away from this one's load: ssh:<host> (e.g. a machine on your network) or codespace:<name>. Empty: here. Your code is copied to it",
      },
      {
        name: 'benchReserveCore',
        type: 'boolean',
        description:
          "With benchHost: while each run plays, move the host's other work off the benchmark's core and turn CPU boost off (needs passwordless sudo there; restored after every run)",
      },
      {
        name: 'benchTimeoutMs',
        type: 'number',
        initial: 120_000,
        min: 1000,
        description: 'Longest one benchmark run may take: a good one takes a minute or less',
      },
      {
        name: 'maxSpread',
        type: 'number',
        initial: 0.1,
        description:
          'Most the middle half of the runs may differ, as a share of the median: a consistent benchmark',
      },
      {
        name: 'minGain',
        type: 'number',
        initial: 0.05,
        description: 'Least share a change must improve the metric by to count',
      },
      {
        name: 'buildArtifacts',
        type: 'string[]',
        description:
          'What the build produces and caches the program writes to disk: their size is measured',
      },
      {
        name: 'maxMemoryGrowth',
        type: 'number',
        description:
          'Most the peak memory or the on-disk size may grow over the baseline, as a share (0.1 = +10%); 0: no limit',
      },
      { name: 'baselineMemoryKb', type: 'number', description: 'Peak memory before any change' },
      { name: 'startMemoryKb', type: 'number', description: 'Peak memory when this round started' },
      { name: 'peakMemoryKb', type: 'number', description: 'Peak memory after the last change' },
      { name: 'baselineStorageKb', type: 'number', description: 'On-disk size before any change' },
      {
        name: 'startStorageKb',
        type: 'number',
        description: 'On-disk size when this round started',
      },
      { name: 'storageKb', type: 'number', description: 'On-disk size after the last change' },
      {
        name: 'accuracyCost',
        type: 'string',
        description: 'What the change costs in accuracy, or "none: " and why',
      },
      {
        name: 'memoryCost',
        type: 'string',
        description:
          'What the change costs in memory or storage (RAM, caches, disk), or "none: " and why',
      },
      { name: 'benchPassed', type: 'boolean' },
      { name: 'benchOutput', type: 'string', description: 'The last benchmark, run by the engine' },
      { name: 'benchValues', type: 'number[]' },
      { name: 'benchSpread', type: 'number' },
      { name: 'benchHash', type: 'string', description: 'The benchmark files when approved' },
      {
        name: 'benchKept',
        type: 'string[]',
        description: 'The approved benchmark files, kept by the engine to put back',
      },
      {
        name: 'benchRestored',
        type: 'string[]',
        description: 'Benchmark files an edit changed and the engine put back',
      },
      { name: 'benchCheckHash', type: 'string' },
      {
        name: 'benchProblem',
        type: 'string',
        description: 'Why the last benchmark design was not usable',
      },
      { name: 'benchDesigns', type: 'number' },
      { name: 'maxBenchDesigns', type: 'number', initial: 2, min: 1 },
      { name: 'baselineValue', type: 'number', description: 'The metric before any change' },
      { name: 'startValue', type: 'number', description: 'The metric when this round started' },
      { name: 'value', type: 'number', description: 'The metric after the last change' },
      { name: 'targetMet', type: 'boolean' },
      {
        name: 'benchResolution',
        type: 'number',
        description: 'The last digit the metric is printed to: a smaller change cannot show',
      },
      {
        name: 'profileTools',
        type: 'string',
        description: 'The profilers on the benchmark machine, and whether perf is open there',
      },
      {
        name: 'profileCommands',
        type: 'string[]',
        description: 'Profiler commands the engine runs where the benchmark is measured',
      },
      {
        name: 'profileOutput',
        type: 'string',
        description: 'What those commands printed, run by the engine',
      },
      {
        name: 'profile',
        type: 'string',
        description: 'Commands run and where the time goes, at each level',
      },
      { name: 'level', type: 'string', description: 'SYSTEM | ALGORITHMIC | MICRO' },
      {
        name: 'ruledOut',
        type: 'string[]',
        description: 'Each higher level ruled out, with the numbers that rule it out',
      },
      {
        name: 'hotspots',
        type: 'string[]',
        description: '"path:line — N% of the benchmark — what it does", biggest first',
      },
      {
        name: 'sinkShare',
        type: 'number',
        description: 'Share of the benchmark (0-100) the sink to fix takes',
      },
      {
        name: 'minSinkShare',
        type: 'number',
        initial: 10,
        description: 'Smallest sink worth optimizing, as a share of the benchmark',
      },
      { name: 'detectGaps', type: 'string[]', description: 'What the last plan got wrong' },
      { name: 'solutionLevel', type: 'string' },
      { name: 'files', type: 'string[]', description: 'Files to change' },
      { name: 'plan', type: 'string', description: 'Step-by-step solution' },
      {
        name: 'tradeoffs',
        type: 'string[]',
        description: 'What the gain costs: accuracy, memory, maintainability',
      },
      {
        name: 'invariants',
        type: 'string[]',
        description: 'Behaviour that must not change, and the tests that prove it',
      },
      { name: 'rounds', type: 'number', description: 'Rounds that improved the metric' },
      { name: 'maxRounds', type: 'number', initial: 3, min: 1 },
      {
        name: 'history',
        type: 'string[]',
        description: 'Each measured change: round, level, before -> after',
      },
    ],
    edit,
    prReview,
    scope,
    whole,
  ),
  start: 'start',
  groups: [
    {
      id: 'baselinePhase',
      label: 'Green baseline',
      description: 'Tests must pass before anything changes',
      nodes: ['baseline', 'green'],
    },
    scope.group,
    {
      id: 'benchPhase',
      label: 'Benchmark',
      description: 'Repeatable, quick, representative, responsive: measured by the engine',
      nodes: [
        'noteGiven',
        'designBench',
        'measureBaseline',
        'benchSound',
        'benchRejectedRun',
        'designsLeft',
        'lockBench',
        'approveBench',
        'firstRound',
        'snapshot',
      ],
    },
    {
      id: 'detectPhase',
      label: 'Detect',
      description: 'Where the time goes, top-down: system, algorithmic, micro',
      nodes: ['probeProfilers', 'planProfile', 'runProfile', 'detect', 'bigSink', 'improvedBefore'],
    },
    {
      id: 'solvePhase',
      label: 'Plan the solution',
      description: 'At the level the problem was found, with its trade-offs',
      nodes: ['planFix', 'approvePlan'],
    },
    edit.group,
    {
      id: 'checkPhase',
      label: 'Check',
      description: 'The engine plays the untouched benchmark again',
      nodes: [
        'checkBench',
        'benchIntact',
        'restoreBench',
        'recheckBench',
        'benchBack',
        'benchTouched',
        'measure',
        'improved',
        'noGainRun',
        'gainAttemptsLeft',
        'record',
        'targetReached',
        'anotherRound',
        'nextRound',
      ],
    },
    prReview.group,
    whole.group,
  ],
  nodes: [
    { id: 'start', kind: 'start', label: 'Start' },
    {
      id: 'baseline',
      kind: 'tool',
      label: 'Run tests first',
      tool: 'tests.run',
      args: { reuse: true },
      inputs: { command: 'testCommand', timeoutMs: 'testTimeoutMs' },
      output: { passed: 'baselinePassed', output: 'baselineOutput', command: 'testCommand' },
    },
    { id: 'green', kind: 'condition', label: 'Green?', expression: 'baselinePassed' },
    {
      id: 'noteGiven',
      kind: 'compute',
      label: 'Note what was given',
      assign: [
        { field: 'givenMetric', expr: 'metric' },
        { field: 'givenBuild', expr: 'buildCommand' },
      ],
    },
    {
      id: 'designBench',
      kind: 'agent',
      role: 'executor',
      label: 'Set up the benchmark',
      maxVisits: 4,
      visitsFrom: 'maxBenchDesigns',
      directive: `Set up the benchmark for \`target\`: a repeatable situation the engine will play \`benchRuns\` times. It plays \`slice\`, the part of \`workflow\` the scope chose, and nothing it does not need; every EXTERNAL dependency in \`dependencies\` is replaced by replaying its \`recordings\`, never called, and the recordings go in \`benchFiles\`. ${CHOOSE_METRIC} ${CHOOSE_BUILD} If \`benchCommand\` is set, keep the situation it plays; if it does not print the metric, wrap it in a script that does. Otherwise write one: a script that plays the real situation \`target\` names at its worst case (the heaviest realistic load, never a situation that cannot happen), with fixed inputs and seeds, and prints the metric. It must take a minute or less, give the same result across runs (no network, nothing shared between runs; keep the results in an unsigned sink so the compiler cannot drop the calls, without signed-overflow undefined behaviour) and respond to the change: the slow part must dominate it. Put it where it can run against the code (e.g. a bench/ folder) and change no other project file. Write \`scenario\` (the real situation it stands for and why it is the worst case), \`benchCommand\`, \`benchFiles\` (its script and fixtures: they are locked while optimizing), \`metric\` (a regular expression whose first group captures the printed number, or empty for wall-clock time), \`metricName\`, \`metricReason\` and \`lowerIsBetter\`. If \`benchProblem\` is set, the last benchmark failed or was not consistent: fix that by controlling the environment (fixed inputs, warm-up, no background work).`,
      reads: [
        'target',
        'hint',
        'workflow',
        'slice',
        'pathEvidence',
        'dependencies',
        'recordings',
        'benchCommand',
        'givenMetric',
        'metricName',
        'lowerIsBetter',
        'givenBuild',
        'buildCommand',
        'benchHost',
        'benchProblem',
      ],
      writes: [
        'scenario',
        'benchCommand',
        'benchFiles',
        'metric',
        'metricName',
        'metricReason',
        'lowerIsBetter',
        'buildCommand',
        'buildReason',
        'buildArtifacts',
      ],
      retries: 2,
      checks: [
        { expr: 'len(benchCommand) > 0', message: 'Give the command that plays the benchmark.' },
        {
          expr: 'len(scenario) > 0',
          message: 'Say which real, worst-case situation it plays and why.',
        },
        {
          expr: 'len(benchFiles) > 0',
          message: 'List the files the benchmark is made of: they are locked while optimizing.',
        },
        {
          expr: 'subset(recordings, benchFiles)',
          message:
            'Replay every recording in place of its EXTERNAL dependency, and list the recordings in benchFiles.',
        },
        {
          expr: 'len(metricName) > 0 && len(metricReason) > 0',
          message: 'Name the metric (quantity, statistic, unit) and why it best measures target.',
        },
        {
          expr: 'empty(givenMetric) || metric == givenMetric',
          message: 'Keep the metric that was given: givenMetric.',
        },
        {
          expr: 'len(buildReason) > 0',
          message:
            'Say in buildReason why buildCommand is how the code ships, or why it has no build.',
        },
        {
          expr: 'empty(givenBuild) || buildCommand == givenBuild',
          message: 'Keep the build that was given: givenBuild.',
        },
      ],
    },
    {
      id: 'measureBaseline',
      kind: 'tool',
      label: 'Measure the baseline',
      tool: 'bench.run',
      maxVisits: 4,
      visitsFrom: 'maxBenchDesigns',
      inputs: {
        command: 'benchCommand',
        metric: 'metric',
        runs: 'benchRuns',
        timeoutMs: 'benchTimeoutMs',
        host: 'benchHost',
        reserveCore: 'benchReserveCore',
        build: 'buildCommand',
        artifacts: 'buildArtifacts',
      },
      output: {
        passed: 'benchPassed',
        value: 'baselineValue',
        peakMemoryKb: 'baselineMemoryKb',
        storageKb: 'baselineStorageKb',
        values: 'benchValues',
        spread: 'benchSpread',
        resolution: 'benchResolution',
        output: 'benchOutput',
      },
    },
    {
      id: 'benchSound',
      kind: 'condition',
      label: 'Consistent?',
      expression: `benchPassed && benchSpread <= maxSpread && (!lowerIsBetter || baselineValue >= benchResolution * ${RESPONSIVE_STEPS})`,
    },
    {
      id: 'benchRejectedRun',
      kind: 'compute',
      label: 'Not usable',
      assign: [
        { field: 'benchDesigns', expr: 'benchDesigns + 1' },
        {
          field: 'benchProblem',
          expr: `if(!benchPassed, "the benchmark failed: " + benchOutput, if(benchSpread > maxSpread, "the middle half of the runs differ by " + text(benchSpread) + " of the median, more than " + text(maxSpread), "the baseline reads " + text(baselineValue) + " printed to " + text(benchResolution) + ": a 100 times faster result would read as almost nothing; print more digits or a smaller unit"))`,
        },
      ],
    },
    {
      id: 'designsLeft',
      kind: 'condition',
      label: 'Try another?',
      expression: 'benchDesigns < maxBenchDesigns',
    },
    {
      id: 'lockBench',
      kind: 'tool',
      label: 'Lock the benchmark',
      tool: 'bench.lock',
      inputs: { paths: 'benchFiles' },
      output: { hash: 'benchHash', kept: 'benchKept' },
    },
    {
      id: 'approveBench',
      kind: 'approval',
      label: 'Approve benchmark',
      message:
        'Every change is judged by this benchmark and its metric. Is the metric the cost that matters for the target, and the build the one that ships? Is the benchmark a real situation, the worst case, quick, and consistent across runs? Approve to start detecting; its files stay locked.',
      writes: [],
      shows: [
        'slice',
        'sliceShare',
        'pathEvidence',
        'metricName',
        'metricReason',
        'lowerIsBetter',
        'buildCommand',
        'buildReason',
        'scenario',
        'benchCommand',
        'metric',
        'baselineValue',
        'benchValues',
        'benchSpread',
        'benchFiles',
        'benchOutput',
        'baselineMemoryKb',
        'baselineStorageKb',
        'buildArtifacts',
        'maxMemoryGrowth',
        'targetValue',
      ],
    },
    {
      id: 'firstRound',
      kind: 'compute',
      label: 'Start round 1',
      assign: [
        { field: 'startValue', expr: 'baselineValue' },
        { field: 'value', expr: 'baselineValue' },
        { field: 'startMemoryKb', expr: 'baselineMemoryKb' },
        { field: 'startStorageKb', expr: 'baselineStorageKb' },
      ],
    },
    {
      id: 'snapshot',
      kind: 'tool',
      label: 'Snapshot workspace',
      tool: 'git.diff',
      // The benchmark written above is not progress: edits must change the workspace from here.
      output: { hash: 'baseDiffHash' },
    },
    {
      id: 'probeProfilers',
      kind: 'tool',
      label: 'Which profilers?',
      tool: 'bench.profile',
      args: { commands: [] },
      inputs: { host: 'benchHost', timeoutMs: 'benchTimeoutMs' },
      output: { tools: 'profileTools' },
    },
    {
      id: 'planProfile',
      kind: 'agent',
      role: 'assessor',
      label: 'Plan the profile',
      ...ROUND_VISITS,
      directive:
        "Plan how to find out where the cost `metricName` measures goes (time, memory, I/O…), from the big picture down. Read the code; you run nothing. Write `profileCommands`: shell commands the engine runs where the benchmark is measured (`benchHost`, or this machine), in a copy of the workspace, right after building it with `buildCommand`, kept apart from other work the same way as the benchmark. Use only the profilers `profileTools` lists, with the run's own rights: never sudo, never another machine (the engine is already there), never a change to the machine's settings; if perf_event_paranoid keeps perf from the run, use another way (valgrind --tool=callgrind, gprof, instrumentation). Profile the same build: adding debug symbols (e.g. a separate build with -g) is fine, turning optimizations off is not. Cover three levels: SYSTEM (how busy each resource is: CPU cores, GPU, memory, disk, network; whether the work is balanced and on the right resource; time spent waiting), ALGORITHMIC (the functions that take the most and the work they do) and MICRO (the hottest lines of the hottest loops). Print reports as text (e.g. perf report --stdio). If `detectGaps` is set, the last plan did not hold: profile what it says was missing.",
      reads: [
        'target',
        'scenario',
        'metricName',
        'buildCommand',
        'benchCommand',
        'benchOutput',
        'benchHost',
        'profileTools',
        'history',
        'detectGaps',
      ],
      writes: ['profileCommands'],
      retries: 2,
      checks: [
        { expr: 'len(profileCommands) > 0', message: 'List the profiler commands to run.' },
        {
          expr: `len(positions(profileCommands, "${PRIVILEGED_COMMAND}")) == 0`,
          message:
            "Profilers run with the run's own rights, and only the engine reaches the benchmark machine: no sudo, ssh or the like.",
        },
      ],
    },
    {
      id: 'runProfile',
      kind: 'tool',
      label: 'Profile',
      tool: 'bench.profile',
      ...ROUND_VISITS,
      inputs: {
        commands: 'profileCommands',
        build: 'buildCommand',
        host: 'benchHost',
        reserveCore: 'benchReserveCore',
        timeoutMs: 'benchTimeoutMs',
      },
      output: { output: 'profileOutput' },
    },
    {
      id: 'detect',
      kind: 'agent',
      role: 'assessor',
      label: 'Detect the sink',
      ...ROUND_VISITS,
      directive:
        'From `profileOutput` only (what the engine ran: `profileCommands`), find the biggest performance sink of the benchmark and the level to solve it at, top-down. SYSTEM first: is a resource over-used while another idles, is work on the wrong resource, does it wait (I/O, locks, synchronization)? Then ALGORITHMIC: can work be removed with a better algorithm or data structure? MICRO last: a hot inner loop, line by line (branches, memory access, instruction cost). Set `level` to the first level that explains the cost, and in `ruledOut` give one entry per higher level with the numbers that rule it out. List `hotspots` as "path:line — N% of the benchmark — what it does", biggest first, and set `sinkShare` to the share (0-100) of the benchmark the sink you would fix takes. Every number comes from `profileOutput`; `history` holds the earlier rounds. In `profile`, sum up what each command measured, as shares of the cost, level by level.',
      reads: [
        'target',
        'scenario',
        'metricName',
        'profileCommands',
        'profileOutput',
        'history',
        'detectGaps',
      ],
      writes: ['profile', 'level', 'ruledOut', 'hotspots', 'sinkShare'],
      retries: 2,
      checks: [
        {
          expr: `includes(${LEVELS}, level)`,
          message: 'level must be SYSTEM, ALGORITHMIC or MICRO.',
        },
        {
          expr: 'level == "SYSTEM" || (level == "ALGORITHMIC" && len(ruledOut) >= 1) || (level == "MICRO" && len(ruledOut) >= 2)',
          message:
            'Work top-down: in ruledOut, say why the system level (and, for MICRO, the algorithmic level) is not where the time goes.',
        },
        { expr: 'len(hotspots) > 0', message: 'List the hotspots with their share.' },
        {
          expr: 'sinkShare >= 0 && sinkShare <= 100',
          message: 'sinkShare is a share of the benchmark, 0 to 100.',
        },
      ],
    },
    {
      id: 'bigSink',
      kind: 'condition',
      label: 'Big enough?',
      // Do not optimize what is not a big performance sink of the whole workflow, not only of the slice.
      expression: 'sinkShare * sliceShare >= minSinkShare * 100',
    },
    {
      id: 'improvedBefore',
      kind: 'condition',
      label: 'Gains to keep?',
      expression: 'rounds > 0',
    },
    {
      id: 'planFix',
      kind: 'agent',
      role: 'assessor',
      label: 'Plan the solution',
      ...ROUND_VISITS,
      complexityShift: 1,
      directive:
        'Plan how to remove the cost of the first `hotspots` entry, at the same level as `level`: SYSTEM rebalances work between resources, moves it to the right resource or stops the waiting; ALGORITHMIC removes work with a better algorithm or data structure; MICRO changes the inner loop line by line. Set `solutionLevel` to that level. Aim for the biggest gain for the least effort, and keep the code flexible and maintainable. List the `files` and a step-by-step `plan`. Say what the gain costs: in `accuracyCost`, the accuracy it gives up (as when a faster math function is less precise: say whether `target` and `hint` can afford it), or "none: " and why; in `memoryCost`, the memory or storage it takes (RAM, caches, lookup tables, files on disk), with an estimate against `baselineMemoryKb` and `baselineStorageKb`, or "none: " and why (the engine measures both and refuses growth beyond `maxMemoryGrowth`, 0 being no limit); in `tradeoffs`, any other cost (maintainability), or "none" and why. In `invariants`, the behaviour that must not change and the tests that prove it. Never plan a change to `benchFiles`: the benchmark is the measure.',
      reads: [
        'target',
        'hint',
        'level',
        'ruledOut',
        'hotspots',
        'profile',
        'history',
        'benchFiles',
        'baselineMemoryKb',
        'baselineStorageKb',
        'maxMemoryGrowth',
      ],
      writes: [
        'solutionLevel',
        'files',
        'plan',
        'accuracyCost',
        'memoryCost',
        'tradeoffs',
        'invariants',
      ],
      retries: 2,
      checks: [
        {
          expr: 'solutionLevel == level',
          message: 'Solve at the level the problem was found: solutionLevel must equal level.',
        },
        { expr: 'len(files) > 0', message: 'List the files to change.' },
        { expr: 'len(plan) > 0', message: 'Write the plan.' },
        {
          expr: 'len(accuracyCost) > 0',
          message: 'Say what the gain costs in accuracy in accuracyCost, or "none: " and why.',
        },
        {
          expr: 'len(memoryCost) > 0',
          message:
            'Say what the gain costs in memory or storage in memoryCost, or "none: " and why.',
        },
        {
          expr: 'len(tradeoffs) > 0',
          message: 'Name any other cost (maintainability) in tradeoffs, or "none" and why.',
        },
        {
          expr: 'len(invariants) > 0',
          message: 'List the behaviour that must not change and the tests that prove it.',
        },
      ],
    },
    {
      id: 'approvePlan',
      kind: 'approval',
      label: 'Approve plan',
      ...ROUND_VISITS,
      message:
        'Review where the time goes, the level, the plan and what it trades away: accuracy, memory and storage. Approve to let the executor edit; the engine reruns the tests, then the benchmark.',
      writes: [],
      shows: [
        'level',
        'ruledOut',
        'hotspots',
        'sinkShare',
        'plan',
        'accuracyCost',
        'memoryCost',
        'tradeoffs',
        'invariants',
        'startValue',
        'baselineMemoryKb',
        'baselineStorageKb',
        'maxMemoryGrowth',
        'history',
      ],
    },
    ...scope.nodes,
    ...edit.nodes,
    {
      id: 'checkBench',
      kind: 'tool',
      label: 'Benchmark untouched?',
      tool: 'git.diff',
      ...EDIT_VISITS,
      inputs: { paths: 'benchFiles' },
      output: { hash: 'benchCheckHash' },
    },
    {
      id: 'benchIntact',
      kind: 'condition',
      label: 'Same benchmark?',
      expression: 'benchCheckHash == benchHash',
    },
    {
      id: 'restoreBench',
      kind: 'tool',
      label: 'Put the benchmark back',
      tool: 'bench.restore',
      ...EDIT_VISITS,
      inputs: { kept: 'benchKept' },
      output: { restored: 'benchRestored' },
    },
    {
      id: 'recheckBench',
      kind: 'tool',
      label: 'Benchmark back?',
      tool: 'git.diff',
      ...EDIT_VISITS,
      inputs: { paths: 'benchFiles' },
      output: { hash: 'benchCheckHash' },
    },
    {
      id: 'benchBack',
      kind: 'condition',
      label: 'As approved?',
      expression: 'benchCheckHash == benchHash',
    },
    {
      id: 'benchTouched',
      kind: 'compute',
      label: 'Benchmark changed',
      assign: [
        { field: 'failureKind', expr: '"PATCH"' },
        {
          field: 'failureReason',
          expr: '"the edit changed the benchmark (" + join(benchFiles, ", ") + ") and the engine could not put it back: only the code under test may change"',
        },
      ],
    },
    {
      id: 'measure',
      kind: 'tool',
      label: 'Measure',
      tool: 'bench.run',
      ...EDIT_VISITS,
      inputs: {
        command: 'benchCommand',
        metric: 'metric',
        runs: 'benchRuns',
        timeoutMs: 'benchTimeoutMs',
        host: 'benchHost',
        reserveCore: 'benchReserveCore',
        build: 'buildCommand',
        artifacts: 'buildArtifacts',
      },
      output: {
        passed: 'benchPassed',
        value: 'value',
        peakMemoryKb: 'peakMemoryKb',
        storageKb: 'storageKb',
        values: 'benchValues',
        spread: 'benchSpread',
        resolution: 'benchResolution',
        output: 'benchOutput',
      },
    },
    { id: 'improved', kind: 'condition', label: 'Faster?', expression: IMPROVED },
    {
      id: 'noGainRun',
      kind: 'compute',
      label: 'No gain',
      assign: [
        { field: 'failureKind', expr: '"NO_GAIN"' },
        {
          field: 'failureReason',
          expr: `if(!benchPassed, "the benchmark failed after the edit: " + benchOutput, if(${FASTER}, "faster (" + text(startValue) + " -> " + text(value) + "), but it grows the footprint beyond maxMemoryGrowth (" + text(maxMemoryGrowth) + " of the baseline): peak memory " + text(baselineMemoryKb) + " -> " + text(peakMemoryKb) + " KB, on disk " + text(baselineStorageKb) + " -> " + text(storageKb) + " KB", "the benchmark went from " + text(startValue) + " to " + text(value) + ", not better by " + text(minGain) + " of it"))`,
        },
      ],
    },
    {
      id: 'gainAttemptsLeft',
      kind: 'condition',
      label: 'Attempts left?',
      expression: 'attempts < maxAttempts && edits < maxEdits',
    },
    {
      id: 'record',
      kind: 'compute',
      label: 'Record the gain',
      assign: [
        {
          field: 'history',
          expr: `append(history, "round " + text(rounds + 1) + " · " + level + " · " + text(startValue) + " -> " + if(${BELOW_RESOLUTION}, "below " + text(benchResolution) + " (what the benchmark can show)", text(value)) + ${FOOTPRINT_HISTORY})`,
        },
        { field: 'targetMet', expr: TARGET_MET },
        { field: 'failureKind', expr: '""' },
        { field: 'failureReason', expr: '""' },
      ],
    },
    { id: 'targetReached', kind: 'condition', label: 'Target met?', expression: 'targetMet' },
    {
      id: 'anotherRound',
      kind: 'condition',
      label: 'Another round?',
      // Once the review sent the change back, its fixes go back to the review, not to a new round.
      expression: 'reviewRounds == 0 && rounds + 1 < maxRounds',
    },
    {
      id: 'nextRound',
      kind: 'compute',
      label: 'Next round',
      assign: [
        { field: 'rounds', expr: 'rounds + 1' },
        { field: 'startValue', expr: 'value' },
        { field: 'startMemoryKb', expr: 'peakMemoryKb' },
        { field: 'startStorageKb', expr: 'storageKb' },
        { field: 'attempts', expr: '0' },
        { field: 'detectGaps', expr: '[]' },
      ],
    },
    ...prReview.nodes,
    ...whole.nodes,
    { id: 'scopeRejected', kind: 'end', label: 'Scope rejected', outcome: 'partial' },
    {
      id: 'notInWhole',
      kind: 'end',
      label: 'Faster in the slice, not the whole',
      outcome: 'partial',
    },
    { id: 'reachedTarget', kind: 'condition', label: 'Target met?', expression: 'targetMet' },
    { id: 'optimized', kind: 'end', label: 'Optimized', outcome: 'success' },
    { id: 'shortOfTarget', kind: 'end', label: 'Faster, short of target', outcome: 'partial' },
    { id: 'reviewStopped', kind: 'end', label: 'Stopped at review', outcome: 'partial' },
    { id: 'notGreen', kind: 'end', label: 'Tests failing before', outcome: 'failed' },
    { id: 'noBench', kind: 'end', label: 'No consistent benchmark', outcome: 'failed' },
    { id: 'benchRejected', kind: 'end', label: 'Benchmark rejected', outcome: 'partial' },
    { id: 'noBigSink', kind: 'end', label: 'Nothing big to optimize', outcome: 'partial' },
    { id: 'planRejected', kind: 'end', label: 'Plan rejected', outcome: 'partial' },
    { id: 'noGain', kind: 'end', label: 'No measurable gain', outcome: 'failed' },
    { id: 'gaveUp', kind: 'end', label: 'Gave up', outcome: 'failed' },
  ],
  edges: [
    { id: 'start-baseline', from: 'start', to: 'baseline' },
    { id: 'baseline-green', from: 'baseline', to: 'green' },
    { id: 'green-note', from: 'green', to: 'noteGiven', branch: 'then' },
    { id: 'note-scope', from: 'noteGiven', to: scope.entry },
    ...scope.edges,
    ...whole.edges,
    {
      id: 'green-notGreen',
      from: 'green',
      to: 'notGreen',
      branch: 'else',
      label: 'fix the tests first',
    },
    { id: 'design-measure', from: 'designBench', to: 'measureBaseline' },
    { id: 'measure-sound', from: 'measureBaseline', to: 'benchSound' },
    { id: 'sound-lock', from: 'benchSound', to: 'lockBench', branch: 'then' },
    { id: 'sound-rejected', from: 'benchSound', to: 'benchRejectedRun', branch: 'else' },
    { id: 'rejected-left', from: 'benchRejectedRun', to: 'designsLeft' },
    {
      id: 'left-design',
      from: 'designsLeft',
      to: 'designBench',
      branch: 'then',
      label: 'control the environment',
    },
    { id: 'left-noBench', from: 'designsLeft', to: 'noBench', branch: 'else' },
    { id: 'lock-approve', from: 'lockBench', to: 'approveBench' },
    { id: 'approve-first', from: 'approveBench', to: 'firstRound', branch: 'approved' },
    { id: 'approve-rejected', from: 'approveBench', to: 'benchRejected', branch: 'rejected' },
    { id: 'first-snapshot', from: 'firstRound', to: 'snapshot' },
    { id: 'snapshot-probe', from: 'snapshot', to: 'probeProfilers' },
    { id: 'probe-plan', from: 'probeProfilers', to: 'planProfile' },
    { id: 'plan-run', from: 'planProfile', to: 'runProfile' },
    { id: 'run-detect', from: 'runProfile', to: 'detect' },
    { id: 'detect-big', from: 'detect', to: 'bigSink' },
    { id: 'big-plan', from: 'bigSink', to: 'planFix', branch: 'then' },
    { id: 'big-before', from: 'bigSink', to: 'improvedBefore', branch: 'else' },
    {
      id: 'before-review',
      from: 'improvedBefore',
      to: PR_REVIEW_ENTRY,
      branch: 'then',
      label: 'review the gains so far',
    },
    { id: 'before-noBigSink', from: 'improvedBefore', to: 'noBigSink', branch: 'else' },
    { id: 'plan-approve', from: 'planFix', to: 'approvePlan' },
    { id: 'approve-apply', from: 'approvePlan', to: edit.entry, branch: 'approved' },
    { id: 'approvePlan-rejected', from: 'approvePlan', to: 'planRejected', branch: 'rejected' },
    ...edit.edges,
    { id: 'check-intact', from: 'checkBench', to: 'benchIntact' },
    { id: 'intact-measure', from: 'benchIntact', to: 'measure', branch: 'then' },
    { id: 'intact-restore', from: 'benchIntact', to: 'restoreBench', branch: 'else' },
    { id: 'restore-recheck', from: 'restoreBench', to: 'recheckBench' },
    { id: 'recheck-back', from: 'recheckBench', to: 'benchBack' },
    {
      id: 'back-measure',
      from: 'benchBack',
      to: 'measure',
      branch: 'then',
      label: 'measure the edit on the approved benchmark',
    },
    { id: 'back-touched', from: 'benchBack', to: 'benchTouched', branch: 'else' },
    { id: 'touched-left', from: 'benchTouched', to: 'gainAttemptsLeft' },
    { id: 'measure-improved', from: 'measure', to: 'improved' },
    { id: 'improved-record', from: 'improved', to: 'record', branch: 'then' },
    { id: 'improved-noGain', from: 'improved', to: 'noGainRun', branch: 'else' },
    { id: 'noGain-left', from: 'noGainRun', to: 'gainAttemptsLeft' },
    {
      id: 'gainLeft-apply',
      from: 'gainAttemptsLeft',
      to: edit.entry,
      branch: 'then',
      label: 'edit again',
    },
    { id: 'gainLeft-noGain', from: 'gainAttemptsLeft', to: 'noGain', branch: 'else' },
    { id: 'record-target', from: 'record', to: 'targetReached' },
    { id: 'target-review', from: 'targetReached', to: PR_REVIEW_ENTRY, branch: 'then' },
    { id: 'target-another', from: 'targetReached', to: 'anotherRound', branch: 'else' },
    { id: 'another-next', from: 'anotherRound', to: 'nextRound', branch: 'then' },
    {
      id: 'another-review',
      from: 'anotherRound',
      to: PR_REVIEW_ENTRY,
      branch: 'else',
      label: 'rounds spent',
    },
    { id: 'next-profile', from: 'nextRound', to: 'planProfile', label: 'find the next sink' },
    ...prReview.edges,
    { id: 'reached-optimized', from: 'reachedTarget', to: 'optimized', branch: 'then' },
    { id: 'reached-short', from: 'reachedTarget', to: 'shortOfTarget', branch: 'else' },
  ],
  demo: {
    context: {
      target: 'The explosion scene of level 3 drops below 30 fps on the minimum-spec laptop',
      targetValue: 33.3,
    },
    agents: {
      ...DEMO_LENSES.agents,
      mapWorkflow: () => ({
        updates: {
          workflow:
            'A play session: input -> physics (src/particles.ts collide) -> render, 60 frames a second; bench/session.js plays a scripted 9 s session',
          dependencies: [
            'src/particles.ts — CONTROLLED — played as is',
            'leaderboard API — EXTERNAL — replayed from fixtures/leaderboard.json',
          ],
          mappedEvidence: [
            'telemetry/heatmap.json:12 — 64% of play time is spent in the level 3 arena',
          ],
          wholeCommand: 'node bench/session.js',
          wholeProfileCommands: ['node --cpu-prof --cpu-prof-dir=/tmp/whole bench/session.js'],
        },
        verdict: v('workflow mapped'),
      }),
      chooseSlice: () => ({
        updates: {
          slice: 'The level 3 arena explosion: the most played place, and where the frames drop',
          sliceShare: 64,
          pathEvidence: [
            'mappedEvidence: 64% of play time is in the level 3 arena',
            'wholeProfile: the arena takes 64% of the session time, collide() most of it',
          ],
        },
        verdict: v('slice chosen'),
      }),
      designBench: () => ({
        updates: {
          scenario:
            'Level 3 explosion with the 4,000-particle cap reached: the heaviest scene players hit',
          benchCommand: 'node bench/explosion.js',
          benchFiles: ['bench/explosion.js', 'fixtures/leaderboard.json'],
          metric: 'frame: ([\\d.]+) ms',
          metricName: 'median frame time over the explosion, ms',
          metricReason:
            'A frame-rate drop is felt as long frames; frame time falls in proportion to the work removed, fps does not',
          lowerIsBetter: true,
          buildCommand: '',
          buildReason: 'none: the game runs its JavaScript from source under node, as it ships',
          buildArtifacts: [],
        },
        verdict: v('benchmark written'),
      }),
      planProfile: () => ({
        updates: {
          profileCommands: ['node --cpu-prof --cpu-prof-dir=/tmp/prof bench/explosion.js'],
        },
        verdict: v('profile planned'),
      }),
      detect: () => ({
        updates: {
          profile:
            'node --cpu-prof: main thread 97% busy, GPU 35%; collide() 71% of the frame, update() 12%',
          level: 'ALGORITHMIC',
          ruledOut: [
            'SYSTEM: the frame is CPU-bound and collision is CPU work on the right resource; moving it to another core keeps the same 71%',
          ],
          hotspots: [
            'src/particles.ts:42 — 71% of the benchmark — collide() checks every pair of particles',
          ],
          sinkShare: 71,
        },
        verdict: v('found the sink'),
      }),
      planFix: () => ({
        updates: {
          solutionLevel: 'ALGORITHMIC',
          files: ['src/particles.ts'],
          plan: '1. bucket particles in a uniform grid each frame\n2. collide() only checks neighbouring cells',
          accuracyCost: 'none: the grid finds every colliding pair; results stay exact',
          memoryCost: 'one grid of 64x64 cells, about 40 KB on a 52 MB peak (+0.1%)',
          tradeoffs: ['none: the grid is a small, well-known structure'],
          invariants: ['every colliding pair is still found: src/particles.test.ts'],
        },
        verdict: v('planned'),
      }),
      apply: () => ({
        updates: { changes: ['src/particles.ts: collide() checks neighbouring grid cells only'] },
        verdict: v('optimized'),
      }),
      triage: () => ({
        updates: { failureKind: 'PATCH', failureReason: 'a pair across a cell edge was missed' },
        verdict: v('triaged'),
      }),
      prReview: () => ({
        updates: {
          reviewDecision: 'APPROVE',
          reviewComments: [],
          reviewSummary: 'The grid removes the pairwise checks; the collision tests still pass.',
        },
        verdict: v('approved'),
      }),
    },
    tools: {
      ...DEMO_LENSES.tools,
      baseline: () => ({ passed: true, output: 'Tests 40 passed', command: 'npm test' }),
      measureBaseline: () => ({
        passed: true,
        value: 48.2,
        values: [48.2, 47.9, 48.6, 48.1, 48.4],
        spread: 0.0145,
        resolution: 0.01,
        peakMemoryKb: 52_000,
        storageKb: 0,
        output: '5 runs: median 48.2, spread 1%',
        command: 'node bench/explosion.js',
      }),
      restoreBench: () => ({ restored: ['bench/explosion.js'] }),
      recheckBench: () => ({
        diff: '+// explosion bench',
        hash: 'bench',
        files: ['bench/explosion.js'],
      }),
      lockBench: () => ({
        kept: ['0123abc bench/explosion.js'],
        diff: '+// explosion bench',
        hash: 'bench',
        files: ['bench/explosion.js'],
      }),
      snapshot: () => ({ diff: '', hash: 'base', files: [] }),
      measureWhole: () => ({
        passed: true,
        value: 9000,
        values: [9000],
        spread: 0,
        resolution: 0.1,
        peakMemoryKb: 0,
        storageKb: 0,
        output: '1 runs: median 9000',
        command: 'node bench/session.js',
      }),
      profileWhole: () => ({
        passed: true,
        tools: 'profilers: perf\nperf_event_paranoid=2',
        output: '$ node --cpu-prof bench/session.js\narena 64%  menus 20%  loading 16%',
      }),
      verifyWhole: () => ({
        passed: true,
        value: 7400,
        values: [7400],
        spread: 0,
        resolution: 0.1,
        peakMemoryKb: 0,
        storageKb: 0,
        output: '1 runs: median 7400',
        command: 'node bench/session.js',
      }),
      probeProfilers: () => ({
        passed: true,
        tools: 'profilers: perf\nperf_event_paranoid=2',
        output: '',
      }),
      runProfile: () => ({
        passed: true,
        tools: 'profilers: perf\nperf_event_paranoid=2',
        output: '$ node --cpu-prof bench/explosion.js\ncollide 71.0%  update 12.0%  render 9.0%',
      }),
      captureDiff: () => ({
        diff: '--- a/src/particles.ts\n+++ b/src/particles.ts\n+const grid = new Grid(64);',
        hash: 'grid-1',
        files: ['src/particles.ts'],
      }),
      runTests: () => ({ passed: true, output: 'Tests 40 passed', command: 'npm test' }),
      checkBench: () => ({
        diff: '+// explosion bench',
        hash: 'bench',
        files: ['bench/explosion.js'],
      }),
      measure: () => ({
        passed: true,
        value: 21.5,
        values: [21.5, 21.3, 21.9, 21.4, 21.6],
        spread: 0.0279,
        resolution: 0.01,
        peakMemoryKb: 52_040,
        storageKb: 0,
        output: '5 runs: median 21.5, spread 3%',
        command: 'node bench/explosion.js',
      }),
    },
    approvals: {
      approveScope: () => ({
        approved: true,
        updates: { usageEvidence: '', recordings: ['fixtures/leaderboard.json'] },
      }),
      approveBench: () => ({ approved: true }),
      approvePlan: () => ({ approved: true }),
    },
  },
};
