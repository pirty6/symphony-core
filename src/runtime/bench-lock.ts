/**
 * Keep the benchmark as the person approved it, and put it back when an edit changes it:
 * the engine restores the measure itself instead of asking the AI to (in the fibonacci
 * trial the AI was asked, did not, and the run lost its benchmark).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, posix, sep, win32 } from 'node:path';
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

const isMissing = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * Whether no folder on the way to `path` is a symbolic link. The optimizer edits the workspace,
 * so it can swap a folder for a link to somewhere else; reading or writing through it would
 * reach outside the workspace, whatever the path says.
 */
async function foldersAreReal(workspace: string, path: string): Promise<boolean> {
  const names = normalize(path)
    .split(sep)
    .filter((name) => name !== '' && name !== '.');
  let folder = workspace;
  for (const name of names.slice(0, -1)) {
    folder = join(folder, name);
    if (await isSymbolicLink(folder)) return false;
  }
  return true;
}

/** Whether `path` can be kept: inside the workspace, and neither it nor its folders a link. */
async function keepable(ctx: ToolContext, path: string): Promise<boolean> {
  return (
    insideWorkspace(path) &&
    (await foldersAreReal(ctx.workspace, path)) &&
    !(await isSymbolicLink(join(ctx.workspace, path)))
  );
}

/** Whether nothing exists at `path`: only then may a kept entry say "absent". */
async function isAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}

async function keepOne(ctx: ToolContext, path: string): Promise<string> {
  try {
    const { stdout } = await run('git', ['hash-object', '-w', '--', path], {
      cwd: ctx.workspace,
    });
    return `${stdout.trim()} ${path}`;
  } catch (error) {
    if (await isAbsent(join(ctx.workspace, path))) return `${ABSENT} ${path}`;
    throw error;
  }
}

/**
 * Each file as "<blob> <path>", its content stored in the repository's objects (nothing is
 * committed and no ref moves), or "absent <path>" when it does not exist.
 */
export async function keepFiles(ctx: ToolContext, paths: readonly string[]): Promise<string[]> {
  const verdicts = await Promise.all(paths.map((p) => keepable(ctx, p)));
  const safe = paths.filter((_, i) => verdicts[i]);
  return Promise.all(safe.map((p) => keepOne(ctx, p)));
}

/** The permissions of the regular file at `path` (an executable bench script), if there is one. */
async function permissionsOfFile(path: string): Promise<number | undefined> {
  try {
    const stats = await lstat(path);
    return stats.isFile() ? stats.mode & 0o7777 : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/**
 * The content is written to a new file beside the target, then renamed over it: whatever sits at
 * the target (a symbolic link, a hard link, a pipe) is replaced, never written through, and the
 * original stays until the new copy is complete. A regular file keeps its permissions.
 */
async function writeFresh(target: string, content: Buffer): Promise<void> {
  const permissions = await permissionsOfFile(target);
  const copy = join(dirname(target), `.${basename(target)}.${randomUUID()}.restoring`);
  try {
    await writeFile(copy, content, { flag: 'wx' });
    if (permissions !== undefined) await chmod(copy, permissions);
    await rename(copy, target);
  } catch (error) {
    await rm(copy, { force: true });
    throw error;
  }
}

async function restoreOne(ctx: ToolContext, entry: string): Promise<string | undefined> {
  const space = entry.indexOf(' ');
  const blob = entry.slice(0, space);
  const path = entry.slice(space + 1);
  if (space < 0 || !insideWorkspace(path)) return undefined;
  if (!(await foldersAreReal(ctx.workspace, path))) return undefined;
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
  await writeFresh(target, stdout);
  return path;
}

/**
 * Put kept files back as they were kept; returns the paths restored. One at a time: two
 * entries for one path would otherwise race each other.
 */
export async function restoreFiles(ctx: ToolContext, kept: readonly string[]): Promise<string[]> {
  const restored: string[] = [];
  for (const entry of kept) {
    const path = await restoreOne(ctx, entry);
    if (path !== undefined) restored.push(path);
  }
  return restored;
}
