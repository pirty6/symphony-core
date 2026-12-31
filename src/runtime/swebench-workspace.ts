/**
 * A SWE-bench instance's workspace: its repository at the base commit, with no remote (nothing
 * a run does can be pushed), and the workspace's changes as one diff.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SweInstance } from '../core/swebench.js';

const git = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) =>
  execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 256 << 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/**
 * A full clone per repository, made once, from which a workspace fetches only what it may see.
 * It serves any commit by id (a workspace asks for its base commit, not a branch).
 */
function mirrorOf(root: string, repo: string): string {
  const mirror = join(root, 'mirrors', `${repo.replace('/', '__')}.git`);
  if (!existsSync(mirror)) {
    mkdirSync(join(root, 'mirrors'), { recursive: true });
    git(root, ['clone', '--quiet', '--bare', `https://github.com/${repo}.git`, mirror]);
  }
  git(root, ['--git-dir', mirror, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
  return mirror;
}

/**
 * The instance's repository as it was when the issue was filed: its base commit and that commit's
 * history, nothing later (a later commit can be the fix itself), checked out, with no remote and
 * no branch or tag, under `root/work`.
 */
export function prepareWorkspace(root: string, instance: SweInstance): string {
  const dir = join(root, 'work', instance.instance_id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet']);
  git(dir, ['fetch', '--quiet', '--no-tags', mirrorOf(root, instance.repo), instance.base_commit]);
  git(dir, ['checkout', '--quiet', '--force', '--detach', 'FETCH_HEAD']);
  appendFileSync(join(dir, '.git', 'info', 'exclude'), '\n.symphony/\n');
  return dir;
}

/** The workspace's changes against HEAD, new files included, through a throwaway index. */
export function workspaceDiff(dir: string): string {
  const scratch = mkdtempSync(join(tmpdir(), 'swe-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    git(dir, ['read-tree', 'HEAD'], env);
    git(dir, ['add', '-A'], env);
    return git(dir, ['diff', '--cached', '--binary', 'HEAD'], env);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
