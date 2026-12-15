/**
 * Keep the benchmark as the person approved it, and put it back when an edit changes it:
 * the engine restores the measure itself instead of asking the AI to (in the fibonacci
 * trial the AI was asked, did not, and the run lost its benchmark).
 */
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import type { ToolContext } from './tools.js';

const run = promisify(execFile);

/** A kept file that did not exist when it was kept: restoring it removes it. */
const ABSENT = 'absent';

const DRIVE_PREFIX = /^[A-Za-z]:/;

const climbsOut = (normalized: string): boolean =>
  normalized === '..' || normalized.startsWith('../');

/**
 * Only paths inside the workspace: a kept list from elsewhere cannot write outside it.
 * The path is judged as every OS would read it (a backslash is a separator on Windows and a
 * name character elsewhere), so it stays inside whichever OS joins it to the workspace.
 */
export function insideWorkspace(path: string): boolean {
  if (posix.isAbsolute(path) || win32.isAbsolute(path) || DRIVE_PREFIX.test(path)) return false;
  const readings = [
    posix.normalize(path),
    posix.normalize(path.replaceAll('\\', '/')),
    win32.normalize(path).replaceAll('\\', '/'),
  ];
  return !readings.some(climbsOut);
}

async function keepOne(ctx: ToolContext, path: string): Promise<string> {
  const blob = await run('git', ['hash-object', '-w', '--', path], {
    cwd: ctx.workspace,
  }).then(
    (r) => r.stdout.trim(),
    () => ABSENT,
  );
  return `${blob} ${path}`;
}

/**
 * Each file as "<blob> <path>", its content stored in the repository's objects (nothing is
 * committed and no ref moves), or "absent <path>" when it does not exist.
 */
export async function keepFiles(ctx: ToolContext, paths: readonly string[]): Promise<string[]> {
  const safe = paths.filter(insideWorkspace);
  return Promise.all(safe.map((p) => keepOne(ctx, p)));
}

async function restoreOne(ctx: ToolContext, entry: string): Promise<string | undefined> {
  const space = entry.indexOf(' ');
  const blob = entry.slice(0, space);
  const path = entry.slice(space + 1);
  if (space < 0 || !insideWorkspace(path)) return undefined;
  const target = join(ctx.workspace, path);
  if (blob === ABSENT) {
    await rm(target, { force: true });
    return path;
  }
  const { stdout } = await run('git', ['cat-file', 'blob', blob], {
    cwd: ctx.workspace,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, stdout);
  return path;
}

/** Put kept files back as they were kept; returns the paths restored. */
export async function restoreFiles(ctx: ToolContext, kept: readonly string[]): Promise<string[]> {
  const restored = await Promise.all(kept.map((entry) => restoreOne(ctx, entry)));
  return restored.filter((p): p is string => p !== undefined);
}
