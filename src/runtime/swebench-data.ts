/**
 * SWE-bench Verified from Hugging Face's dataset server, read once and kept in a local file, so
 * every later run plays from the same copy (and works offline).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SweInstance } from '../core/swebench.js';

const ROWS = 'https://datasets-server.huggingface.co/rows';
const DATASET = 'princeton-nlp/SWE-bench_Verified';
const PAGE = 100;

interface RowsPage {
  readonly num_rows_total: number;
  readonly rows: readonly { readonly row: SweInstance }[];
}

async function page(get: typeof fetch, offset: number): Promise<RowsPage> {
  const url = `${ROWS}?dataset=${encodeURIComponent(DATASET)}&config=default&split=test&offset=${offset}&length=${PAGE}`;
  const answer = await get(url);
  if (!answer.ok) throw new Error(`${DATASET}: HTTP ${answer.status} at offset ${offset}`);
  return (await answer.json()) as RowsPage;
}

async function download(get: typeof fetch): Promise<SweInstance[]> {
  const first = await page(get, 0);
  const rest: RowsPage[] = [];
  for (let offset = PAGE; offset < first.num_rows_total; offset += PAGE)
    rest.push(await page(get, offset));
  return [first, ...rest].flatMap((p) => p.rows.map((r) => r.row));
}

/** Every instance, from `file` when it is there, else downloaded and written to it. */
export async function loadVerified(
  file: string,
  get: typeof fetch = fetch,
): Promise<SweInstance[]> {
  const kept = await readFile(file, 'utf8').catch(() => undefined);
  if (kept) return JSON.parse(kept) as SweInstance[];
  const instances = await download(get);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(instances));
  return instances;
}
