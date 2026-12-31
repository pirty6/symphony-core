/**
 * Model profiles from a checkout of a profiles repo (SYMPHONY_PROFILES_DIR): every
 * `profiles/*.json` in it, checked, each marked with the commit it was read at, so a run
 * record says exactly which profile played. Local edits not yet committed are marked "+dirty".
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ModelProfile } from '../core/model-profiles.js';
import { parseProfile } from '../core/profile-data.js';

export interface LoadedProfiles {
  readonly profiles: readonly ModelProfile[];
  /** "symphony-model-profiles@abc1234", with "+dirty" for uncommitted edits. */
  readonly source: string;
  /** Files that were left out, with why. */
  readonly problems: readonly string[];
}

const git = (dir: string, ...args: string[]): string | undefined => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return undefined;
  }
};

function sourceOf(dir: string): string {
  const commit = git(dir, 'rev-parse', '--short', 'HEAD');
  if (!commit) return `${basename(dir)}@uncommitted`;
  const dirty = git(dir, 'status', '--porcelain', '--', 'profiles') ? '+dirty' : '';
  return `${basename(dir)}@${commit}${dirty}`;
}

function readProfile(file: string, source: string): ModelProfile | string {
  try {
    const { profile, errors } = parseProfile(JSON.parse(readFileSync(file, 'utf8')), source);
    return profile ?? `${basename(file)}: ${errors.join('; ')}`;
  } catch (e) {
    return `${basename(file)}: ${(e as Error).message}`;
  }
}

export function loadProfiles(dir: string): LoadedProfiles {
  const source = sourceOf(dir);
  const folder = join(dir, 'profiles');
  let names: string[];
  try {
    names = readdirSync(folder)
      .filter((f) => f.endsWith('.json'))
      .toSorted();
  } catch {
    return { profiles: [], source, problems: [`no profiles folder in ${dir}`] };
  }
  const read = names.map((f) => readProfile(join(folder, f), source));
  return {
    profiles: read.filter((r): r is ModelProfile => typeof r !== 'string'),
    source,
    problems: read.filter((r): r is string => typeof r === 'string'),
  };
}
