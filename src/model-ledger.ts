/**
 * npm run ledger -- serve   Start the model ledger: SYMPHONY_MODEL_URL points at it, it passes
 *                           every request on to SYMPHONY_MODEL_UPSTREAM and records each one.
 * npm run ledger -- show    Read the last exchanges: what was sent, what came back.
 *   --last N (5), --full (every message, nothing cut), --port N (8100).
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeExchange, type Exchange } from './core/ledger.js';
import { startLedger } from './runtime/model-ledger.js';

const DIR = join(homedir(), '.symphony', 'model-ledger');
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
  const ledger = await startLedger({
    upstream,
    dir: DIR,
    port,
    ...(modelProfile ? { modelProfile } : {}),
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

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, (args: readonly string[]) => Promise<void>> = { serve, show };
const run = commands[command ?? ''];
if (!run) {
  console.error(
    'usage: npm run ledger -- serve [--upstream URL] [--port N] | show [--last N] [--full]',
  );
  process.exit(2);
}
await run(rest);
