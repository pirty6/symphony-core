import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadProfiles } from './profile-store.js';

const root = mkdtempSync(join(tmpdir(), 'symphony-profiles-'));
const repo = join(root, 'symphony-model-profiles');
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8',
  }).trim();
const GEMMA = { name: 'gemma3', description: 'Gemma 3', prompt: {}, session: {} };
let commit = '';

beforeAll(() => {
  mkdirSync(join(repo, 'profiles'), { recursive: true });
  writeFileSync(join(repo, 'profiles', 'gemma3.json'), JSON.stringify(GEMMA));
  writeFileSync(join(repo, 'profiles', 'broken.json'), JSON.stringify({ ...GEMMA, colour: 'red' }));
  execFileSync('git', ['init', '-q', repo]);
  git('add', '.');
  git('commit', '-qm', 'profiles');
  commit = git('rev-parse', '--short', 'HEAD');
});

afterEach(() => git('checkout', '-q', '--', 'profiles'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('loadProfiles', () => {
  it('reads each valid profile, marked with the commit it was read at', () => {
    expect(loadProfiles(repo).profiles).toEqual([
      { ...GEMMA, source: `symphony-model-profiles@${commit}` },
    ]);
  });

  it('leaves out a profile that does not check, and says why', () => {
    expect(loadProfiles(repo).problems).toEqual([
      'broken.json: profile.colour is not a profile field',
    ]);
  });

  it('marks profiles edited since the commit as dirty', () => {
    writeFileSync(
      join(repo, 'profiles', 'gemma3.json'),
      JSON.stringify({ ...GEMMA, description: 'edited' }),
    );
    expect(loadProfiles(repo).source).toBe(`symphony-model-profiles@${commit}+dirty`);
  });
});
