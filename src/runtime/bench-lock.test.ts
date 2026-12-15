import { describe, expect, it } from 'vitest';
import { insideWorkspace } from './bench-lock.js';

describe('insideWorkspace', () => {
  it('refuses a path that climbs out with a backslash', () => {
    expect(insideWorkspace('..\\escaped.c')).toBe(false);
  });

  it('refuses a path that climbs out with a slash', () => {
    expect(insideWorkspace('../escaped.c')).toBe(false);
    expect(insideWorkspace('a/../../b')).toBe(false);
  });

  it('refuses a path that climbs out behind a name holding a backslash', () => {
    expect(insideWorkspace('a\\b/../../escaped.c')).toBe(false);
  });

  it('refuses an absolute posix or windows path', () => {
    expect(insideWorkspace('/etc/x')).toBe(false);
    expect(insideWorkspace('C:\\x')).toBe(false);
  });

  it('accepts a path inside the workspace', () => {
    expect(insideWorkspace('bench/fib.c')).toBe(true);
    expect(insideWorkspace('bench\\fib.c')).toBe(true);
    expect(insideWorkspace('a/../b.c')).toBe(true);
  });
});
