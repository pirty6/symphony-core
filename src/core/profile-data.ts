/**
 * Model profiles as data: a profile file (JSON, e.g. from a checkout of symphony-model-profiles)
 * checked field by field before any step uses it. Unknown fields are refused, so a typo cannot
 * silently leave a setting at its default.
 */
import type { ModelProfile } from './model-profiles.js';

export interface ParsedProfile {
  readonly profile?: ModelProfile;
  readonly errors: readonly string[];
}

type Check = (value: unknown, at: string) => string[];

const NAME = /^[a-z0-9][a-z0-9._-]*$/;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const oneOf =
  (...allowed: readonly unknown[]): Check =>
  (v, at) =>
    allowed.includes(v) ? [] : [`${at} must be one of ${allowed.join(', ')}`];

const bool: Check = (v, at) => (typeof v === 'boolean' ? [] : [`${at} must be true or false`]);

const text: Check = (v, at) =>
  typeof v === 'string' && v.trim() ? [] : [`${at} must be a non-empty text`];

const texts: Check = (v, at) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim())
    ? []
    : [`${at} must be a list of non-empty texts`];

const number =
  (min: number, max: number, integer = false): Check =>
  (v, at) =>
    typeof v === 'number' && v >= min && v <= max && (!integer || Number.isInteger(v))
      ? []
      : [`${at} must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}`];

const compiles = (source: string): boolean => {
  try {
    return new RegExp(source) instanceof RegExp;
  } catch {
    return false;
  }
};

const pattern: Check = (v, at) => {
  const errors = text(v, at);
  if (errors.length > 0) return errors;
  return compiles(v as string) ? [] : [`${at} is not a valid regular expression`];
};

/** An object whose fields each have a check; fields it does not list are refused. */
const fields =
  (checks: Readonly<Record<string, Check>>, required: readonly string[] = []): Check =>
  (v, at) => {
    if (!isObject(v)) return [`${at} must be an object`];
    const missing = required.filter((k) => v[k] === undefined).map((k) => `${at}.${k} is missing`);
    const unknown = Object.keys(v)
      .filter((k) => !(k in checks))
      .map((k) => `${at}.${k} is not a profile field`);
    const wrong = Object.entries(v).flatMap(([k, x]) =>
      checks[k] && x !== undefined ? checks[k](x, `${at}.${k}`) : [],
    );
    return [...missing, ...unknown, ...wrong];
  };

const PROFILE = fields(
  {
    name: (v, at) =>
      typeof v === 'string' && NAME.test(v)
        ? []
        : [`${at} must be lowercase letters, digits, '.', '_' or '-'`],
    description: text,
    matches: pattern,
    local: bool,
    prompt: fields({
      system: oneOf('sdk', 'symphony-only'),
      directive: oneOf('full', 'brief'),
      headerInSystem: bool,
      maxChars: number(1, 10_000_000, true),
      notes: fields({ all: texts, assessor: texts, executor: texts }),
    }),
    session: fields({
      endOnSubmit: bool,
      endAt: oneOf('turn', 'result'),
      deltaRepair: bool,
      tools: oneOf('sdk', 'lean'),
      effort: oneOf('tier', 'none'),
    }),
    // vLLM takes top_k -1 for "no limit".
    sampling: fields({
      temperature: number(0, 2),
      top_p: number(0, 1),
      top_k: number(-1, 1000, true),
      seed: number(0, 2 ** 31 - 1, true),
    }),
    template: (v, at) =>
      isObject(v) &&
      Object.values(v).every((x) => ['boolean', 'number', 'string'].includes(typeof x))
        ? []
        : [`${at} must be an object of true/false, numbers or texts`],
    server: texts,
  },
  ['name', 'description', 'prompt', 'session'],
);

/** A profile file's content, checked; `source` says where it came from (e.g. "repo@abc1234"). */
export function parseProfile(raw: unknown, source?: string): ParsedProfile {
  const errors = PROFILE(raw, 'profile');
  if (errors.length > 0) return { errors };
  return { profile: { ...(raw as ModelProfile), ...(source ? { source } : {}) }, errors: [] };
}
