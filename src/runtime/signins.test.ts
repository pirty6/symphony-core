import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  envForRun,
  fromThisComputer,
  isCredentialVar,
  signInFreeEnv,
  signInsOff,
} from './signins.js';

const has = (cmd: string) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;

describe('sign-ins off: nothing a step runs acts as the host', () => {
  it('is off only when asked', () => {
    expect(signInsOff({})).toBe(false);
    expect(signInsOff({ SYMPHONY_SIGNINS: 'off' })).toBe(true);
    expect(signInsOff({ SYMPHONY_SIGNINS: '0' })).toBe(true);
    expect(signInsOff({ SYMPHONY_SIGNINS: 'on' })).toBe(false);
  });

  it('counts a credential name whatever its case', () => {
    expect(isCredentialVar('Gh_Token')).toBe(true);
  });

  it('does not count PATH as a credential', () => {
    expect(isCredentialVar('PATH')).toBe(false);
  });

  it('drops the codespace token and askpass helpers', () => {
    const env = signInFreeEnv(
      { GITHUB_CODESPACE_TOKEN: 'x', SUDO_ASKPASS: '/a', GIT_ASKPASS: '/b' },
      '/tmp/empty',
    );
    expect(env).not.toHaveProperty('GITHUB_CODESPACE_TOKEN');
    expect(env).not.toHaveProperty('SUDO_ASKPASS');
    expect(env.GIT_ASKPASS).toBe('');
  });

  it('drops credential variables and keeps the rest', () => {
    const env = signInFreeEnv(
      { PATH: '/bin', GH_TOKEN: 'x', GITHUB_TOKEN: 'y', SSH_AUTH_SOCK: '/s', HOME: '/h' },
      '/tmp/empty',
    );
    expect(env.PATH).toBe('/bin');
    expect(env.HOME).toBe('/h');
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(env).not.toHaveProperty('SSH_AUTH_SOCK');
    expect(env.GH_CONFIG_DIR).toBe(join('/tmp/empty', 'gh'));
    expect(env.AZURE_CONFIG_DIR).toBe(join('/tmp/empty', 'azure'));
  });

  it('git has no credential helper, after any it already had', () => {
    const env = signInFreeEnv(
      {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: 'osxkeychain',
      },
      mkdtempSync(join(tmpdir(), 'signins-')),
    );
    const helpers = execFileSync('git', ['config', '--get-all', 'credential.helper'], {
      env,
      encoding: 'utf8',
    }).split('\n');
    // An empty helper resets the list: none before it is used.
    expect(helpers.at(-2)).toBe('');
    expect(helpers).toContain('osxkeychain');
  });

  it.runIf(has('gh'))('gh is signed in as nobody', () => {
    const env = signInFreeEnv(process.env, mkdtempSync(join(tmpdir(), 'signins-')));
    const r = spawnSync('gh', ['auth', 'status'], { env, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
  });
});

describe('sign-ins only here (SYMPHONY_SIGNINS=here)', () => {
  it('a run from this computer keeps them; one from another machine has none', () => {
    const env = { SYMPHONY_SIGNINS: 'here', PATH: '/bin' };
    expect(signInsOff(envForRun(env, true))).toBe(false);
    expect(signInsOff(envForRun(env, false))).toBe(true);
    // off is off everywhere; unset is on everywhere.
    expect(signInsOff(envForRun({ SYMPHONY_SIGNINS: 'off' }, true))).toBe(true);
    expect(signInsOff(envForRun({}, false))).toBe(false);
  });
  it('this computer is its loopback address', () => {
    expect(['127.0.0.1', '::1', '::ffff:127.0.0.1'].map(fromThisComputer)).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      ['198.168.10.4', '192.168.1.5', '::ffff:10.0.0.2', undefined].map(fromThisComputer),
    ).toEqual([false, false, false, false]);
  });
});
