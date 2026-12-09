/**
 * SWE-bench Verified with Symphony.
 *   npm run swebench -- run --name sonnet5 --model claude-sonnet-5 [--count 50] [--seed symphony]
 *       plays Symphony's fix pattern on each sampled issue, one at a time, and keeps its patch;
 *       a run picks up where it stopped (issues already played are skipped).
 *   npm run swebench -- grade --name sonnet5
 *       grades the patches with the official harness on the benchmark host (SYMPHONY_SWE_HOST).
 *   npm run swebench -- report --name sonnet5
 *       the table against the published scores, with what each issue cost.
 * Grading pins swebench 4.x: 5.x expects a dataset with an `image` field this one does not have.
 * The AI sees each issue's report and discussion only; its test runs use swe-test, in the
 * instance's own image. Nothing is pushed: each checkout has no remote.
 */
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  describeResults,
  issueOf,
  predictionOf,
  sampleOf,
  type SweInstance,
  type SweResult,
} from './core/swebench.js';
import { performanceUsage } from './core/usage.js';
import { loadVerified } from './runtime/swebench-data.js';
import { prepareWorkspace, workspaceDiff } from './runtime/swebench-workspace.js';
import { stateDir } from './runtime/state.js';
import { loadRun } from './runtime/store.js';

const ROOT = join(homedir(), '.symphony', 'swebench');
const CORE = process.cwd();
const TSX = join(CORE, 'node_modules', '.bin', 'tsx');
const RUN_TIMEOUT_MS = 90 * 60_000;
const HOST = process.env.SYMPHONY_SWE_HOST?.trim() || 'tenstorrent';

const option = (args: readonly string[], name: string, fallback?: string): string => {
  const at = args.indexOf(name);
  const value = at >= 0 ? args[at + 1] : fallback;
  if (value === undefined) throw new Error(`missing ${name}`);
  return value;
};

interface Played extends Omit<SweResult, 'resolved'> {
  readonly outcome: string;
}

const runDir = (name: string) => join(ROOT, 'runs', name);
const playedFile = (name: string) => join(runDir(name), 'played.jsonl');
const readJsonl = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T)
    : [];

/** The newest saved fix run of a workspace: what it cost. */
async function usageOf(workspace: string) {
  const dir = join(stateDir(workspace, process.env, { move: false }), 'runs', 'fix');
  const newest = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .toSorted()
        .at(-1)
    : undefined;
  if (!newest) return { outcome: 'no run saved' };
  const { run } = await loadRun(join(dir, newest));
  const total = performanceUsage(run.performance).total;
  return { outcome: run.performance.outcome, inputTokens: total.inputTokens, calls: total.calls };
}

/**
 * The edits a run that ended partial moved out of the workspace into a patch (newest, made since
 * `since`): the run's last attempt, submitted as any harness submits its final diff.
 */
function keptPatch(workspace: string, since: number): string {
  const dir = join(stateDir(workspace, process.env, { move: false }), 'patches');
  const newest = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.patch') && statSync(join(dir, f)).mtimeMs >= since)
        .toSorted()
        .at(-1)
    : undefined;
  return newest ? readFileSync(join(dir, newest), 'utf8') : '';
}

/** Symphony's fix pattern on one issue, in its own checkout; its patch, and what it cost. */
async function playOne(name: string, model: string, instance: SweInstance): Promise<Played> {
  const workspace = prepareWorkspace(ROOT, instance);
  const testCommand = `${TSX} ${join(CORE, 'src', 'swe-test.ts')} ${instance.instance_id} ${instance.repo}`;
  const started = Date.now();
  const run = spawnSync(
    TSX,
    [
      join(CORE, 'src', 'cli.ts'),
      'run',
      'fix',
      '--provider',
      'copilot',
      '--model',
      model,
      '--auto-approve',
      '--title',
      instance.instance_id,
      '-c',
      `issue=${issueOf(instance)}`,
      '-c',
      `testCommand=${testCommand}`,
    ],
    { cwd: workspace, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 256 << 20 },
  );
  mkdirSync(join(runDir(name), 'logs'), { recursive: true });
  writeFileSync(
    join(runDir(name), 'logs', `${instance.instance_id}.log`),
    `${run.stdout ?? ''}\n${run.stderr ?? ''}`,
  );
  const patch = predictionOf(workspaceDiff(workspace) || keptPatch(workspace, started));
  appendFileSync(
    join(runDir(name), 'predictions.jsonl'),
    `${JSON.stringify({ instance_id: instance.instance_id, model_name_or_path: name, model_patch: patch })}\n`,
  );
  return {
    instanceId: instance.instance_id,
    seconds: Math.round((Date.now() - started) / 1000),
    ...(patch.trim() ? {} : { empty: true }),
    ...(await usageOf(workspace)),
  };
}

async function playAll(args: readonly string[]): Promise<void> {
  const name = option(args, '--name');
  const model = option(args, '--model');
  const sample = sampleOf(
    await loadVerified(join(ROOT, 'verified.json')),
    Number(option(args, '--count', '50')),
    option(args, '--seed', 'symphony'),
  );
  mkdirSync(runDir(name), { recursive: true });
  writeFileSync(
    join(runDir(name), 'sample.json'),
    JSON.stringify(
      sample.map((i) => i.instance_id),
      null,
      2,
    ),
  );
  const done = new Set(readJsonl<Played>(playedFile(name)).map((p) => p.instanceId));
  const todo = sample.filter((i) => !done.has(i.instance_id));
  console.log(
    `${name}: ${sample.length} issues, ${done.size} played, ${todo.length} to play on ${model}`,
  );
  for (const [n, instance] of todo.entries()) {
    const played = await playOne(name, model, instance);
    appendFileSync(playedFile(name), `${JSON.stringify(played)}\n`);
    console.log(
      `${n + 1}/${todo.length} ${instance.instance_id}: ${played.outcome}, ${played.seconds}s${played.empty ? ', no patch' : ''}`,
    );
  }
}

const ssh = (command: string, input?: string) =>
  spawnSync('ssh', [HOST, command], { input, encoding: 'utf8', maxBuffer: 256 << 20 });

/** The official harness on the benchmark host: one container per issue, hidden tests applied. */
function grade(args: readonly string[]): void {
  const name = option(args, '--name');
  const workers = option(args, '--workers', '8');
  const remote = `swebench/${name}`;
  const predictions = readFileSync(join(runDir(name), 'predictions.jsonl'), 'utf8');
  ssh(`mkdir -p ${remote} && cat > ${remote}/predictions.jsonl`, predictions);
  const setup =
    'test -x ~/swebench4-venv/bin/python || (python3 -m venv ~/swebench4-venv && ~/swebench4-venv/bin/pip install -q "swebench>=4,<5")';
  const evaluate = `cd ${remote} && ~/swebench4-venv/bin/python -m swebench.harness.run_evaluation --dataset_name princeton-nlp/SWE-bench_Verified --predictions_path predictions.jsonl --max_workers ${workers} --run_id ${name} --namespace swebench --timeout 1800`;
  const graded = spawnSync('ssh', [HOST, `${setup} && ${evaluate}`], { stdio: 'inherit' });
  if (graded.status !== 0) throw new Error(`grading failed on ${HOST} (exit ${graded.status})`);
  const verdicts = ssh(`cat ${remote}/${name}.${name}.json`);
  writeFileSync(join(runDir(name), 'graded.json'), verdicts.stdout);
  console.log(`graded: ${join(runDir(name), 'graded.json')}`);
}

function describe(args: readonly string[]): void {
  const name = option(args, '--name');
  const graded = JSON.parse(readFileSync(join(runDir(name), 'graded.json'), 'utf8')) as {
    resolved_ids: string[];
  };
  const resolved = new Set(graded.resolved_ids);
  const played = readJsonl<Played & { inputTokens?: number; calls?: number }>(playedFile(name));
  const results: SweResult[] = played.map((p) => ({ ...p, resolved: resolved.has(p.instanceId) }));
  const sum = (pick: (p: (typeof played)[number]) => number | undefined) =>
    played.reduce((a, p) => a + (pick(p) ?? 0), 0);
  console.log(describeResults(`Symphony (fix) + ${option(args, '--label', name)}`, results));
  console.log(
    `\nper issue: ${Math.round(sum((p) => p.seconds) / played.length)} s, ${Math.round(sum((p) => p.inputTokens) / played.length / 1000)}k input tokens, ${Math.round(sum((p) => p.calls) / played.length)} model calls; ${played.filter((p) => p.empty).length} ended with no patch`,
  );
}

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, (args: readonly string[]) => void | Promise<void>> = {
  run: playAll,
  grade,
  report: describe,
};
const chosen = commands[command ?? ''];
if (!chosen) {
  console.error(
    'usage: npm run swebench -- run|grade|report --name NAME [--model ID] [--count N] [--seed S]',
  );
  process.exit(2);
}
await chosen(rest);
// The agent client keeps the event loop alive after the last run.
process.exit(0);
