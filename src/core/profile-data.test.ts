import { describe, expect, it } from 'vitest';
import { profileFor, profilesWith } from './model-profiles.js';
import { parseProfile } from './profile-data.js';

const GEMMA = {
  name: 'gemma3',
  description: 'Gemma 3 on vLLM',
  matches: '^google/gemma-3',
  local: true,
  prompt: { system: 'sdk', notes: { all: ['Use real tool calls.'] } },
  session: { endOnSubmit: true, endAt: 'result' },
  sampling: { temperature: 1, top_p: 0.95, top_k: 64 },
};

describe('parseProfile', () => {
  it('takes a valid profile and names where it came from', () => {
    expect(parseProfile(GEMMA, 'symphony-model-profiles@abc1234')).toEqual({
      profile: { ...GEMMA, source: 'symphony-model-profiles@abc1234' },
      errors: [],
    });
  });

  it('refuses a field it does not know, so a typo cannot pass as a default', () => {
    const typo = { ...GEMMA, session: { endOnSubmit: true, endat: 'result' } };
    expect(parseProfile(typo).errors).toEqual(['profile.session.endat is not a profile field']);
  });

  it('refuses a value outside what the field takes', () => {
    const hot = { ...GEMMA, sampling: { temperature: 7 } };
    expect(parseProfile(hot).errors).toEqual([
      'profile.sampling.temperature must be a number from 0 to 2',
    ]);
  });

  it('refuses a chat-template option that is not a plain value', () => {
    expect(
      parseProfile({ ...GEMMA, template: { enable_thinking: { deep: true } } }).errors,
    ).toEqual(['profile.template must be an object of true/false, numbers or texts']);
  });

  it('refuses a model pattern that is not a regular expression', () => {
    expect(parseProfile({ ...GEMMA, matches: '(' }).errors).toEqual([
      'profile.matches is not a valid regular expression',
    ]);
  });

  it('says which required fields are missing', () => {
    expect(parseProfile({ name: 'x', description: 'x' }).errors).toEqual([
      'profile.prompt is missing',
      'profile.session is missing',
    ]);
  });
});

describe('profilesWith', () => {
  it('lets a loaded profile win over the built-in one of the same model', () => {
    const tuned = {
      ...parseProfile({ ...GEMMA, name: 'qwen3-tuned', matches: '^Qwen/Qwen3' }).profile!,
    };
    expect(
      profileFor({ model: 'Qwen/Qwen3-32B', local: true }, profilesWith([tuned])).profile,
    ).toBe(tuned);
  });
});
