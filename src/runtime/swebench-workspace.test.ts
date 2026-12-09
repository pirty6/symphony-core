import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SweInstance } from '../core/swebench.js';
import { prepareWorkspace, workspaceDiff } from './swebench-workspace.js';

const dir = mkdtempSync(join(tmpdir(), 'symphony-swe-ws-'));
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: dir,
    encoding: 'utf8',
  });

beforeAll(() => {
  writeFileSync(join(dir, 'a.py'), 'x = 1\n');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(dir, 'a.py'), 'x = 2\n');
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests', 'test_a.py'), 'def test(): pass\n');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('workspaceDiff', () => {
  it('holds the edits and the new files', () => {
    expect([...workspaceDiff(dir).matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1])).toEqual([
      'a.py',
      'tests/test_a.py',
    ]);
  });

  it("leaves the workspace's own index as it was", () => {
    workspaceDiff(dir);
    expect(git('status', '--short')).toBe(' M a.py\n?? tests/\n');
  });
});

/** git in a given folder, with an identity for commits. */
const run = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

describe('prepareWorkspace', () => {
  const root = mkdtempSync(join(tmpdir(), 'symphony-swe-root-'));
  const upstream = join(root, 'upstream');
  let base = '';
  let fix = '';

  beforeAll(() => {
    mkdirSync(upstream);
    run(upstream, 'init', '-q');
    writeFileSync(join(upstream, 'a.py'), 'x = 1\n');
    run(upstream, 'add', '.');
    run(upstream, 'commit', '-qm', 'the issue is filed here');
    base = run(upstream, 'rev-parse', 'HEAD');
    writeFileSync(join(upstream, 'a.py'), 'x = 2\n');
    run(upstream, 'commit', '-qam', 'the fix');
    fix = run(upstream, 'rev-parse', 'HEAD');
    run(root, 'clone', '-q', '--bare', upstream, join(root, 'mirrors', 'org__repo.git'));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('holds no commit made after the base: the fix itself could be one', () => {
    const workspace = prepareWorkspace(root, {
      instance_id: 'org__repo-1',
      repo: 'org/repo',
      base_commit: base,
    } as SweInstance);
    expect(() => run(workspace, 'cat-file', '-e', `${fix}^{commit}`)).toThrow();
  });
});
