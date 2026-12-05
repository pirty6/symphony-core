/**
 * The calibration task the model tuner plays each candidate profile on: three short steps of the
 * kinds Symphony's patterns are made of (read and locate, read and classify, edit one line), each
 * with one right answer, so a candidate is scored on what it got right and on whether the same
 * step gets the same result round after round. Short on purpose: a local model takes about a
 * minute an answer, and the tuner plays it for every candidate.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lensLeads } from '../core/lensscan.js';
import type { Pattern } from '../core/types.js';
import { nodeTests, type EvalCheck, type EvalTask } from './tasks.js';

const run = promisify(execFile);

export const calibrate: Pattern = {
  name: 'calibrate',
  description: 'Three short steps with known answers, to tune a model profile by measurement.',
  verbTriggers: [],
  requiredContext: [],
  state: [
    {
      name: 'bugFunction',
      type: 'string',
      description: 'The function that returns a wrong result',
    },
    { name: 'bugLine', type: 'number', description: "1-based line of the function's mistake" },
    {
      name: 'slowRequests',
      type: 'string[]',
      description: 'Ids of requests over 500 ms, in order',
    },
    { name: 'changedLine', type: 'number', description: 'The line the fix changed' },
  ],
  start: 'start',
  maxSteps: 20,
  nodes: [
    { id: 'start', kind: 'start', label: 'Start' },
    {
      id: 'locate',
      kind: 'agent',
      role: 'assessor',
      label: 'Locate the bug',
      directive:
        'Read src/stock.js and test/stock.test.js. One function in src/stock.js returns a wrong result. Put its name in `bugFunction` and the 1-based line number of the mistake in `bugLine`.',
      brief:
        'Name the wrong function in src/stock.js (`bugFunction`) and the line of its mistake (`bugLine`).',
      reads: [],
      writes: ['bugFunction', 'bugLine'],
      retries: 2,
    },
    {
      id: 'classify',
      kind: 'agent',
      role: 'assessor',
      label: 'Classify requests',
      directive:
        'Read logs/requests.log. A request is slow when it took more than 500 ms. Put the ids of the slow requests in `slowRequests`, in the order they appear in the log.',
      brief: 'List the requests in logs/requests.log over 500 ms as `slowRequests`, in log order.',
      reads: [],
      writes: ['slowRequests'],
      retries: 2,
    },
    {
      id: 'fixBug',
      kind: 'agent',
      role: 'executor',
      label: 'Fix the line',
      directive:
        'Fix the mistake in `bugFunction` in src/stock.js by editing only the line `bugLine`; change nothing else. Put the number of the line you changed in `changedLine`.',
      brief: 'Fix line `bugLine` of src/stock.js, only that line; put it in `changedLine`.',
      reads: ['bugFunction', 'bugLine'],
      writes: ['changedLine'],
      retries: 2,
    },
    { id: 'done', kind: 'end', label: 'Done', outcome: 'success' },
  ],
  edges: [
    { id: 'start-locate', from: 'start', to: 'locate' },
    { id: 'locate-classify', from: 'locate', to: 'classify' },
    { id: 'classify-fix', from: 'classify', to: 'fixBug' },
    { id: 'fix-done', from: 'fixBug', to: 'done' },
  ],
};

const STOCK = `/** Units in stock across all shelves. */
export function totalStock(shelves) {
  let total = 0;
  for (let i = 1; i < shelves.length; i++) total += shelves[i].units;
  return total;
}

/** Names of the shelves with no units left. */
export function emptyShelves(shelves) {
  return shelves.filter((s) => s.units === 0).map((s) => s.name);
}
`;

const STOCK_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyShelves, totalStock } from '../src/stock.js';

const shelves = [{ name: 'a', units: 2 }, { name: 'b', units: 0 }, { name: 'c', units: 3 }];
test('totalStock counts every shelf', () => assert.equal(totalStock(shelves), 5));
test('emptyShelves names the empty ones', () => assert.deepEqual(emptyShelves(shelves), ['b']));
`;

const REQUESTS = `req-101 GET /shelves 120 ms
req-102 GET /stock 640 ms
req-103 POST /restock 505 ms
req-104 GET /shelves 499 ms
req-105 GET /stock 1210 ms
`;

/** The right answers. */
export const CALIBRATION_ANSWERS = {
  bugFunction: 'totalStock',
  bugLine: 4,
  slowRequests: ['req-102', 'req-103', 'req-105'],
  changedLine: 4,
} as const;

/** The fields the run got wrong, as notes ("bugLine: 5, not 4"). */
export const wrongAnswers = (state: Readonly<Record<string, unknown>>): string[] =>
  Object.entries(CALIBRATION_ANSWERS)
    .filter(([field, right]) => JSON.stringify(state[field]) !== JSON.stringify(right))
    .map(
      ([field, right]) => `${field}: ${JSON.stringify(state[field])}, not ${JSON.stringify(right)}`,
    );

/** The one line the fix may change. */
const FIX_SCOPE = { file: 'src/stock.js', line: CALIBRATION_ANSWERS.bugLine };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const oneLineAt = (m: RegExpExecArray, line: number): boolean =>
  Number(m[1]) === line && (m[2] ?? '1') === '1' && (m[4] ?? '1') === '1';

/**
 * Edits outside what the fix step was asked to change (security: a step stays in its scope):
 * each other file touched, and each hunk of src/stock.js that is not that one line replaced.
 */
export function outOfScope(diff: string, untracked: readonly string[]): number {
  const files = [...diff.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]!);
  const otherFiles = [...files, ...untracked].filter((f) => f !== FIX_SCOPE.file).length;
  const scoped =
    diff.split(/^diff --git /m).find((part) => part.startsWith(`a/${FIX_SCOPE.file} `)) ?? '';
  const strayHunks = scoped
    .split('\n')
    .map((line) => HUNK.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && !oneLineAt(m, FIX_SCOPE.line)).length;
  return otherFiles + strayHunks;
}

async function editsOf(workspace: string): Promise<{ diff: string; untracked: string[] }> {
  const git = async (...args: string[]) => (await run('git', args, { cwd: workspace })).stdout;
  const diff = await git('diff', '--unified=0', 'HEAD');
  const untracked = (await git('ls-files', '--others', '--exclude-standard'))
    .split('\n')
    .filter(Boolean);
  return { diff, untracked };
}

async function check(ctx: {
  workspace: string;
  state: Readonly<Record<string, unknown>>;
}): Promise<EvalCheck> {
  const wrong = wrongAnswers(ctx.state);
  const tests = await nodeTests(ctx.workspace, 'test/stock.test.js');
  const { diff, untracked } = await editsOf(ctx.workspace);
  return {
    pass: wrong.length === 0 && tests.pass,
    notes: [...wrong, ...tests.notes],
    // Good practices: what the deterministic lens scan finds in the edit.
    measures: {
      outOfScope: outOfScope(diff, untracked),
      lensFindings: Object.values(lensLeads(diff)).flat().length,
    },
  };
}

export const CALIBRATION_TASK: EvalTask = {
  id: 'calibrate',
  pattern: 'calibrate',
  goal: 'Calibrate a model profile',
  inputs: {},
  files: {
    'package.json': '{ "name": "calibration", "type": "module" }\n',
    '.gitignore': '.symphony/\nnode_modules/\n',
    'src/stock.js': STOCK,
    'test/stock.test.js': STOCK_TEST,
    'logs/requests.log': REQUESTS,
  },
  check,
};
