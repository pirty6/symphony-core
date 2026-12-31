import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepFiles, restoreFiles } from './bench-lock.js';

const writeFailures = vi.hoisted(() => ({ pending: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    writeFile: (...args: Parameters<typeof real.writeFile>) => {
      if (writeFailures.pending > 0) {
        writeFailures.pending--;
        return Promise.reject(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));
      }
      return real.writeFile(...args);
    },
  };
});

describe('restoring a kept benchmark when the disk refuses the write', () => {
  const root = mkdtempSync(join(tmpdir(), 'symphony-lock-write-'));
  const workspace = join(root, 'workspace');
  const benchmarkFolder = join(workspace, 'bench');
  const ctx = {
    workspace,
    repoRoot: workspace,
    signal: new AbortController().signal,
  };

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    mkdirSync(benchmarkFolder, { recursive: true });
    execFileSync('git', ['init', '-q', workspace]);
    writeFileSync(join(benchmarkFolder, 'fib.c'), 'original\n');
  });

  it('leaves the benchmark in place when writing the restored copy fails', async () => {
    const kept = await keepFiles(ctx, ['bench/fib.c']);
    writeFailures.pending = 1;

    await expect(restoreFiles(ctx, kept)).rejects.toThrow('no space left');

    expect([
      readFileSync(join(benchmarkFolder, 'fib.c'), 'utf8'),
      readdirSync(benchmarkFolder),
    ]).toEqual(['original\n', ['fib.c']]);
  });
});
