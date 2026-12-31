/**
 * npm run ledger -- serve   Start the model ledger: SYMPHONY_MODEL_URL points at it, it passes
 *                           every request on to SYMPHONY_MODEL_UPSTREAM and records each one.
 * npm run ledger -- show    Read the last exchanges: what was sent, what came back.
 *   --last N (5), --full (every message, nothing cut), --port N (8100).
 * npm run ledger -- compare How each model and profile fared in the saved runs: answers accepted
 *                           (at the first try), rejected, stuck, prompt size, tokens and time.
 *   --since YYYY-MM-DD (runs from that day on), --workspace NAME (one workspace's runs).
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { describeExchange, type Exchange } from './core/ledger.js';
import { answersIn, describeScoreboard, scoreboard, type Answer } from './core/scoreboard.js';
import { loadRun } from './runtime/store.js';
import { envConfig } from './runtime/factory.js';
import { startLedger } from './runtime/model-ledger.js';

const DIR = join(homedir(), '.symphony', 'model-ledger');
const WORKSPACES = join(homedir(), '.symphony', 'workspaces');
const DEFAULT_PORT = 8100;

const option = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

async function serve(args: readonly string[]): Promise<void> {
  const upstream = option(args, '--upstream') ?? process.env.SYMPHONY_MODEL_UPSTREAM;
  if (!upstream)
    throw new Error('set SYMPHONY_MODEL_UPSTREAM (e.g. http://198.168.20.25:8000) or --upstream');
  const port = Number(option(args, '--port') ?? DEFAULT_PORT);
  const modelProfile = process.env.SYMPHONY_MODEL_PROFILE?.trim();
  const profiles = envConfig(process.env).profiles;
  const ledger = await startLedger({
    upstream,
    dir: DIR,
    port,
    ...(modelProfile ? { modelProfile } : {}),
    ...(profiles ? { profiles } : {}),
    // Each request as sent, for an exact replay (SYMPHONY_LEDGER_REQUESTS=1).
    ...(process.env.SYMPHONY_LEDGER_REQUESTS === '1' ? { keepRequests: true } : {}),
  });
  console.log(`model ledger: ${ledger.url} -> ${upstream}`);
  console.log(`set SYMPHONY_MODEL_URL=${ledger.url}; exchanges go to ${DIR}`);
}

async function show(args: readonly string[]): Promise<void> {
  const last = Number(option(args, '--last') ?? 5);
  const files = (await readdir(DIR).catch(() => [])).filter((f) => f.endsWith('.jsonl')).toSorted();
  const lines = (await Promise.all(files.map((f) => readFile(join(DIR, f), 'utf8'))))
    .join('')
    .split('\n')
    .filter(Boolean);
  const exchanges = lines.slice(-last).map((l) => JSON.parse(l) as Exchange);
  if (exchanges.length === 0) console.log(`no exchanges yet in ${DIR}`);
  exchanges.forEach((x) => console.log(`${describeExchange(x, args.includes('--full'))}\n`));
}

/** Saved run files are named by the time they started (2026-12-05T01-00-00-000Z-…json). */
const RUN_FILE = /^\d{4}-\d{2}-\d{2}T.*\.json$/;

async function runFiles(workspace: string | undefined, since: string): Promise<string[]> {
  const roots = workspace ? [workspace] : await readdir(WORKSPACES).catch(() => []);
  const perRoot = await Promise.all(
    roots.map(async (root) => {
      const runs = join(WORKSPACES, root, 'runs');
      const files = await readdir(runs, { recursive: true }).catch(() => []);
      return files.map((f) => join(runs, f));
    }),
  );
  return perRoot.flat().filter((f) => RUN_FILE.test(basename(f)) && basename(f) >= since);
}

/** One run's answers; runs are read one at a time, as a long run's record reaches hundreds of MB. */
async function answersOfRun(file: string): Promise<Answer[]> {
  const { run } = await loadRun(file).catch(() => ({ run: undefined }));
  return Array.isArray(run?.performance?.steps) ? answersIn(run.performance) : [];
}

async function compare(args: readonly string[]): Promise<void> {
  const files = await runFiles(option(args, '--workspace'), option(args, '--since') ?? '');
  const answers: Answer[] = [];
  for (const file of files) answers.push(...(await answersOfRun(file)));
  const scores = scoreboard(answers);
  console.log(`${files.length} runs read from ${WORKSPACES}\n`);
  console.log(scores.length > 0 ? describeScoreboard(scores) : 'no AI answers in those runs');
}

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, (args: readonly string[]) => Promise<void>> = {
  serve,
  show,
  compare,
};
const run = commands[command ?? ''];
if (!run) {
  console.error(
    'usage: npm run ledger -- serve [--upstream URL] [--port N] | show [--last N] [--full] | compare [--since YYYY-MM-DD] [--workspace NAME]',
  );
  process.exit(2);
}
await run(rest);
