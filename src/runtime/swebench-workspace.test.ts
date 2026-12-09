import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceDiff } from './swebench-workspace.js';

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
