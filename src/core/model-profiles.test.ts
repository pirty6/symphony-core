import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE,
  LOCAL_PROFILE,
  notesFor,
  profileFor,
  QWEN3_PROFILE,
  type ModelProfile,
} from './model-profiles.js';

describe('profileFor', () => {
  it('gives a Copilot model the default profile', () => {
    expect(profileFor({ model: 'claude-sonnet-4.5', local: false }).profile).toBe(DEFAULT_PROFILE);
  });

  it('gives a local model with no profile of its own the local one', () => {
    expect(profileFor({ model: 'openai/gpt-oss-120b', local: true }).profile).toBe(LOCAL_PROFILE);
  });

  it('gives Qwen3 on your own server its own profile', () => {
    expect(profileFor({ model: 'Qwen/Qwen3-32B', local: true }).profile).toBe(QWEN3_PROFILE);
  });

  it('does not give a local model profile to the same model served by Copilot', () => {
    expect(profileFor({ model: 'Qwen/Qwen3-32B', local: false }).profile).toBe(DEFAULT_PROFILE);
  });

  it('uses the profile named outright, tagged with its trial variant', () => {
    expect(
      profileFor({ model: 'openai/gpt-oss-120b', local: true, forced: 'qwen3:brief' }),
    ).toEqual({
      profile: QWEN3_PROFILE,
      tag: 'qwen3:brief',
    });
  });

  it('keeps tuning one model from reaching another: a new profile changes only its own models', () => {
    const tuned: ModelProfile = { ...QWEN3_PROFILE, name: 'gpt', matches: '^gpt-' };
    expect(
      profileFor({ model: 'claude-sonnet-4.5', local: false }, [DEFAULT_PROFILE, tuned]).profile,
    ).toBe(DEFAULT_PROFILE);
  });
});

describe('the built-in profiles', () => {
  // What every Copilot step has always been sent: a profile change must not move it.
  it('keep the default profile as Symphony has always played Copilot models', () => {
    expect([DEFAULT_PROFILE.prompt, DEFAULT_PROFILE.session]).toEqual([
      {
        system: 'sdk',
        directive: 'full',
        headerInSystem: false,
        notes: { all: [], assessor: [], executor: [] },
      },
      { endOnSubmit: false, deltaRepair: false, tools: 'sdk', effort: 'tier' },
    ]);
  });

  it('add the notes for every step, then those for the role', () => {
    const p: ModelProfile = {
      ...DEFAULT_PROFILE,
      prompt: {
        ...DEFAULT_PROFILE.prompt,
        notes: { all: ['A'], assessor: ['B'], executor: ['C'] },
      },
    };
    expect(notesFor(p, 'assessor')).toEqual(['A', 'B']);
  });
});
