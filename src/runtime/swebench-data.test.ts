import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadVerified } from './swebench-data.js';

const root = mkdtempSync(join(tmpdir(), 'symphony-swebench-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const row = (i: number) => ({ row: { instance_id: `repo__repo-${i}` } });

/** A dataset server holding `total` rows, which counts the pages asked for. */
function server(total: number) {
  const asked: number[] = [];
  const get = (async (url: string) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    asked.push(offset);
    const rows = Array.from({ length: Math.min(100, total - offset) }, (_, i) => row(offset + i));
    return new Response(JSON.stringify({ num_rows_total: total, rows }));
  }) as typeof fetch;
  return { get, asked };
}

describe('loadVerified', () => {
  it('reads every page of the dataset', async () => {
    const { get } = server(250);
    const instances = await loadVerified(join(root, 'a.json'), get);
    expect([instances.length, instances.at(-1)?.instance_id]).toEqual([250, 'repo__repo-249']);
  });

  it('reads it once: later runs play from the kept copy', async () => {
    const file = join(root, 'b.json');
    await loadVerified(file, server(150).get);
    const again = server(150);
    await loadVerified(file, again.get);
    expect(again.asked).toEqual([]);
  });
});
