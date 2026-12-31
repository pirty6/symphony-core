import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { insideWorkspace, keepFiles, restoreFiles } from './bench-lock.js';

describe('insideWorkspace', () => {
  it('refuses a path that climbs out with a backslash', () => {
    expect(insideWorkspace('..\\escaped.c')).toBe(false);
  });

  it('refuses a path that climbs out with a slash', () => {
    expect(insideWorkspace('../escaped.c')).toBe(false);
    expect(insideWorkspace('a/../../b')).toBe(false);
  });

  it('refuses a path that climbs out behind a name holding a backslash', () => {
    expect(insideWorkspace('a\\b/../../escaped.c')).toBe(false);
  });

  it('refuses an absolute posix or windows path', () => {
    expect(insideWorkspace('/etc/x')).toBe(false);
    expect(insideWorkspace('C:\\x')).toBe(false);
  });

  it('accepts a path inside the workspace', () => {
    expect(insideWorkspace('bench/fib.c')).toBe(true);
    expect(insideWorkspace('bench\\fib.c')).toBe(true);
    expect(insideWorkspace('a/../b.c')).toBe(true);
  });
});

describe.runIf(process.platform !== 'win32')('a link the optimizer put in the workspace', () => {
  const root = mkdtempSync(join(tmpdir(), 'symphony-lock-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  let n = 0;
  /** A workspace holding bench/fib.c, and a folder outside it holding victim.txt. */
  function setUp(): {
    ctx: { workspace: string; repoRoot: string; signal: AbortSignal };
    outside: string;
  } {
    const workspace = join(root, `w${n}`);
    const outside = join(root, `outside${n++}`);
    mkdirSync(join(workspace, 'bench'), { recursive: true });
    mkdirSync(outside);
    execFileSync('git', ['init', '-q', workspace]);
    writeFileSync(join(workspace, 'bench', 'fib.c'), 'original\n');
    writeFileSync(join(outside, 'victim.txt'), 'precious\n');
    return {
      ctx: {
        workspace,
        repoRoot: workspace,
        signal: new AbortController().signal,
      },
      outside,
    };
  }

  it('is not followed when it replaces a kept file: the link goes, the target stays', async () => {
    const { ctx, outside } = setUp();
    const kept = await keepFiles(ctx, ['bench/fib.c']);
    rmSync(join(ctx.workspace, 'bench', 'fib.c'));
    symlinkSync(join(outside, 'victim.txt'), join(ctx.workspace, 'bench', 'fib.c'));

    const restored = await restoreFiles(ctx, kept);

    expect(restored).toEqual(['bench/fib.c']);
    expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('precious\n');
    expect(lstatSync(join(ctx.workspace, 'bench', 'fib.c')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(ctx.workspace, 'bench', 'fib.c'), 'utf8')).toBe('original\n');
  });

  it('is not written through when a hard link replaces a kept file: the other name stays', async () => {
    const { ctx, outside } = setUp();
    const kept = await keepFiles(ctx, ['bench/fib.c']);
    rmSync(join(ctx.workspace, 'bench', 'fib.c'));
    linkSync(join(outside, 'victim.txt'), join(ctx.workspace, 'bench', 'fib.c'));

    const restored = await restoreFiles(ctx, kept);

    expect(restored).toEqual(['bench/fib.c']);
    expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('precious\n');
    expect(readFileSync(join(ctx.workspace, 'bench', 'fib.c'), 'utf8')).toBe('original\n');
  });

  it('writes nothing through a folder replaced by it', async () => {
    const { ctx, outside } = setUp();
    const kept = await keepFiles(ctx, ['bench/fib.c']);
    rmSync(join(ctx.workspace, 'bench'), { recursive: true });
    symlinkSync(outside, join(ctx.workspace, 'bench'));

    const restored = await restoreFiles(ctx, kept);

    expect(restored).toEqual([]);
    expect(existsSync(join(outside, 'fib.c'))).toBe(false);
  });

  it('deletes nothing through a folder replaced by it, when the kept file was absent', async () => {
    const { ctx, outside } = setUp();
    writeFileSync(join(outside, 'later.c'), 'precious\n');
    const kept = await keepFiles(ctx, ['bench/later.c']);
    expect(kept).toEqual(['absent bench/later.c']);
    rmSync(join(ctx.workspace, 'bench'), { recursive: true });
    symlinkSync(outside, join(ctx.workspace, 'bench'));

    const restored = await restoreFiles(ctx, kept);

    expect(restored).toEqual([]);
    expect(readFileSync(join(outside, 'later.c'), 'utf8')).toBe('precious\n');
  });

  it('is not kept: a linked file or folder is never read into the repository', async () => {
    const { ctx, outside } = setUp();
    symlinkSync(join(outside, 'victim.txt'), join(ctx.workspace, 'bench', 'linked.c'));
    symlinkSync(outside, join(ctx.workspace, 'linkdir'));

    const kept = await keepFiles(ctx, ['bench/linked.c', 'linkdir/victim.txt', 'bench/fib.c']);

    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/ bench\/fib\.c$/);
  });

  it('puts a kept executable back executable', async () => {
    const { ctx } = setUp();
    const script = join(ctx.workspace, 'bench', 'run.sh');
    writeFileSync(script, '#!/bin/sh\ntrue\n');
    chmodSync(script, 0o755);
    const kept = await keepFiles(ctx, ['bench/run.sh']);
    writeFileSync(script, 'changed\n');

    await restoreFiles(ctx, kept);

    expect(readFileSync(script, 'utf8')).toBe('#!/bin/sh\ntrue\n');
    expect(statSync(script).mode & 0o777).toBe(0o755);
  });

  it('puts a file back once when it was kept twice', async () => {
    const { ctx } = setUp();
    const kept = await keepFiles(ctx, ['bench/fib.c', 'bench/fib.c']);
    writeFileSync(join(ctx.workspace, 'bench', 'fib.c'), 'changed\n');

    await expect(restoreFiles(ctx, kept)).resolves.toEqual(['bench/fib.c', 'bench/fib.c']);
    expect(readFileSync(join(ctx.workspace, 'bench', 'fib.c'), 'utf8')).toBe('original\n');
  });

  it.runIf(process.getuid?.() !== 0)(
    'refuses to keep an existing file git cannot read, instead of keeping it absent',
    async () => {
      const { ctx } = setUp();
      const benchmark = join(ctx.workspace, 'bench', 'fib.c');
      chmodSync(benchmark, 0o000);

      await expect(keepFiles(ctx, ['bench/fib.c'])).rejects.toThrow();

      chmodSync(benchmark, 0o644);
      expect(existsSync(benchmark)).toBe(true);
    },
  );
});
