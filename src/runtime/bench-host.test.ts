import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  measuredCommand,
  noPushEnv,
  noPushEnvironment,
  profilerProbe,
  remoteBenchRefusal,
  remoteDir,
  remoteElapsed,
  shellQuote,
  storageProbe,
  syncCommand,
  withoutPrivilegeGain,
} from './bench-host.js';
import { workspaceTools } from './workspace-tools.js';

const bench = workspaceTools().find((t) => t.name === 'bench.run')!;
const profile = workspaceTools().find((t) => t.name === 'bench.profile')!;

const root = mkdtempSync(join(tmpdir(), 'symphony-bench-host-'));
/** The remote machine's home folder, played on this machine. */
const remote = join(root, 'remote');
const bin = join(root, 'bin');
const remoteBin = join(root, 'remote-bin');
/** What the remote sudo was asked to do, one call per line. */
const sudoLog = join(root, 'sudo.log');
/** The core taskset pinned the last run to. */
const pinnedTo = join(root, 'pinned');
/** The seconds the host's own time limit was given for the last run. */
const limitedTo = join(root, 'limit');
/** What setpriv was asked to run, one call per line. */
const setprivLog = join(root, 'setpriv.log');

/** The sudo calls of the last benchmark, in order. */
const sudoCalls = () => readFileSync(sudoLog, 'utf8').trim().split('\n');

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeAll(() => {
  mkdirSync(remote);
  mkdirSync(bin);
  mkdirSync(remoteBin);
  // `gh codespace ssh -c NAME -- SCRIPT` runs SCRIPT here, in the fake home, with Linux's tools.
  script(
    join(bin, 'gh'),
    `[ "$4" = missing ] && { echo "no codespace named missing" >&2; exit 1; }
cd "${remote}" && PATH="${remoteBin}:$PATH" exec sh -c "$6"`,
  );
  // `ssh -o BatchMode=yes -o ConnectTimeout=10 -- HOST SCRIPT`, the same way.
  script(
    join(bin, 'ssh'),
    `[ "$6" = offline ] && { echo "ssh: connect to host offline: No route to host" >&2; exit 255; }
cd "${remote}" && PATH="${remoteBin}:$PATH" exec sh -c "$7"`,
  );
  // tar, except when a test breaks it: FAKE_TAR_FAILS=create (here) or extract (on the host).
  const realTar = execFileSync('sh', ['-c', 'command -v tar'], {
    encoding: 'utf8',
  }).trim();
  script(
    join(bin, 'tar'),
    `case "$FAKE_TAR_FAILS:$*" in
  create:*-cf*|extract:*-xf*) echo "tar: it broke" >&2; exit 2;;
esac
exec "${realTar}" "$@"`,
  );
  // A clock that moves one second per reading: every remote run takes exactly 1000 ms.
  script(
    join(remoteBin, 'date'),
    `n=$(cat "${root}/clock" 2>/dev/null || echo 0); echo $((n + 1)) > "${root}/clock"; echo "\${n}000000000"`,
  );
  script(join(remoteBin, 'nproc'), 'echo 4');
  // A 4-cpu host without SMT and without boost control, whatever machine runs the tests
  // (a real Linux host would otherwise leak its own topology and boost state into the tests).
  script(
    join(remoteBin, 'cat'),
    `case "$1" in
  /sys/devices/system/cpu/cpu3/topology/thread_siblings_list) echo 3;;
  /sys/devices/system/cpu/cpufreq/boost|/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor) exit 1;;
  *) exec /bin/cat "$@";;
esac`,
  );
  // Linux's tools: taskset says which core it pinned to, the others just run what follows.
  script(join(remoteBin, 'taskset'), `echo "$2" > "${pinnedTo}"; shift 2; exec "$@"`);
  script(join(remoteBin, 'setarch'), 'shift 2; exec "$@"');
  script(join(remoteBin, 'flock'), 'exit 0');
  script(join(remoteBin, 'setpriv'), `echo "$*" >> "${setprivLog}"; shift; exec "$@"`);
  // `timeout -k 5 SECONDS command…`
  script(join(remoteBin, 'timeout'), `echo "$3" > "${limitedTo}"; shift 3; exec "$@"`);
  // Passwordless sudo, unless the test takes it away.
  script(
    join(remoteBin, 'sudo'),
    `[ -n "$FAKE_NO_SUDO" ] && exit 1
echo "$*" >> "${sudoLog}"; [ "$2" = tee ] && cat > /dev/null; exit 0`,
  );
});

beforeEach(() => {
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sudoLog, { force: true });
  rmSync(setprivLog, { force: true });
});

afterAll(() => {
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
});

/**
 * Each benchmark spawns git, tar and several shells: 0.2-1.7 s alone, over 5 s when the
 * whole suite loads the machine (as for the tests.run reuse tests).
 */
const SPAWNS = { timeout: 30_000 };

/** The fake hosts are /bin/sh scripts, and a bench host is refused from a shell that is not POSIX. */
const describeOnPosix = describe.runIf(process.platform !== 'win32');

let n = 0;
function workspace(files: Record<string, string>): string {
  const d = join(root, `w${n++}`);
  execFileSync('git', ['init', '-q', d]);
  Object.entries(files).forEach(([name, text]) => writeFileSync(join(d, name), text));
  return d;
}

const ctx = (d: string) => ({
  workspace: d,
  repoRoot: d,
  signal: new AbortController().signal,
});

describe('shellQuote', () => {
  it('keeps a single quote inside one shell argument', () => {
    expect(
      execFileSync('sh', ['-c', `printf %s ${shellQuote("it's")}`], {
        encoding: 'utf8',
      }),
    ).toBe("it's");
  });
});

describe('remoteElapsed', () => {
  // Seen on the Tenstorrent machine: ssh delivered "not found" (stderr) after the mark.
  it('finds the time mark and takes it out even when errors arrive after it', () => {
    expect(
      remoteElapsed('__SYMPHONY_ELAPSED_NS=1742010\nsh: 1: ./bench/bench_fib: not found'),
    ).toEqual({
      raw: 'sh: 1: ./bench/bench_fib: not found',
      elapsedMs: 1.74201,
    });
  });
});

describe('syncCommand', () => {
  const host = { kind: 'ssh', name: 'tenstorrent' } as const;

  it('lets tar speak and stops on its failure, instead of hiding it before the host report', () => {
    const sync = syncCommand(host, remoteDir('/w'));
    expect(sync).not.toMatch(/tar -xf[^;]*2>\/dev\/null/);
    expect(sync).toMatch(/tar -xf - -C [^;]*\|\| exit 1/);
  });
});

describe.runIf(process.platform !== 'win32')('withoutPrivilegeGain', () => {
  it('runs the command as it is, with its output and exit code, where setpriv is missing', () => {
    const command = withoutPrivilegeGain(`echo "it's $((1 + 1))"; exit 3`, true);
    const run = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
    expect(run.stdout).toBe("it's 2\n");
    expect(run.status).toBe(3);
  });
});

describe('the environment a profiler command gets', () => {
  it('leaves the Copilot token out of a local profiler environment', () => {
    const env = noPushEnvironment({ COPILOT_GITHUB_TOKEN: 'x', PATH: '/bin' });
    expect(env).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    expect(env.PATH).toBe('/bin');
  });

  it('leaves TOKEN out of a local profiler environment', () => {
    expect(noPushEnvironment({ TOKEN: 'x' })).not.toHaveProperty('TOKEN');
  });

  it('leaves out a credential whose name is not upper case', () => {
    expect(noPushEnvironment({ gh_token: 'x' })).not.toHaveProperty('gh_token');
  });

  it('drops a lowercase copy of a git setting it sets', () => {
    const env = noPushEnvironment({ git_config_count: '0' });
    expect(env).not.toHaveProperty('git_config_count');
    expect(env.GIT_CONFIG_COUNT).toBeDefined();
  });

  it('unsets the Copilot token and TOKEN on the host', () => {
    expect(noPushEnv()).toContain('-u COPILOT_GITHUB_TOKEN');
    expect(noPushEnv()).toContain('-u TOKEN ');
  });
});

describe('what a POSIX shell is given, and what another shell is', () => {
  const codespace = { kind: 'codespace', name: 'fix' } as const;

  it('leaves a profiler command as it is on a shell that is not POSIX', () => {
    expect(withoutPrivilegeGain('node p.js', false)).toBe('node p.js');
  });

  it('forbids privilege gain for a profiler command on a POSIX shell', () => {
    expect(withoutPrivilegeGain('node p.js', true)).toMatch(/setpriv --no-new-privs/);
  });

  it('wraps a run under /usr/bin/time on a POSIX shell', () => {
    expect(measuredCommand('./bench', true)).toMatch(/^if \/usr\/bin\/time .*sh -c '\.\/bench'/);
  });

  it('leaves a run as it is on a shell that is not POSIX', () => {
    expect(measuredCommand('node bench.js', false)).toBe('node bench.js');
  });

  it('sizes the artifacts with du on a POSIX shell', () => {
    expect(storageProbe(['out'], true)).toMatch(/^du -sk -- 'out' /);
  });

  it('leaves the storage unmeasured on a shell that is not POSIX', () => {
    expect(storageProbe(['out'], false)).toBeUndefined();
  });

  it('probes the POSIX profilers on a POSIX shell', () => {
    expect(profilerProbe(true)).toMatch(/^printf 'profilers:'; for t in perf /);
  });

  it('reports no profilers and paranoid n/a on a shell that is not POSIX', () => {
    expect(profilerProbe(false)).toBe('echo profilers:& echo perf_event_paranoid=n/a');
  });

  it('refuses a bench host from a shell that is not POSIX, saying why', () => {
    expect(remoteBenchRefusal(false, codespace)).toMatch(
      /^codespace fix: a bench host needs a POSIX shell on this machine \(Linux, macOS or WSL\)/,
    );
  });

  it('allows a bench host from a POSIX shell', () => {
    expect(remoteBenchRefusal(true, codespace)).toBeUndefined();
  });
});

describeOnPosix('bench.run on a codespace', SPAWNS, () => {
  it('plays the copied workspace there and reads the metric it prints', async () => {
    const d = workspace({ 'bench.sh': "echo 'frame: 12.5 ms'" });
    const r = await bench.run(
      {
        command: 'sh bench.sh',
        metric: 'frame: ([\\d.]+) ms',
        runs: 3,
        host: 'codespace:vm',
      },
      ctx(d),
    );
    expect(r).toMatchObject({
      passed: true,
      value: 12.5,
      values: [12.5, 12.5, 12.5],
    });
    expect(r.output).toMatch(
      /^3 runs on codespace vm: 4 cores, .* pinned to that core alone: median 12.5/,
    );
  });

  it('times each run on the codespace, not over ssh', async () => {
    const d = workspace({});
    const r = await bench.run(
      { command: 'true', runs: 2, warmup: 0, host: 'codespace:vm' },
      ctx(d),
    );
    expect(r).toMatchObject({ passed: true, values: [1000, 1000] });
    expect(r.output).not.toMatch(/__SYMPHONY_ELAPSED_NS/);
  });

  it('copies tracked and new files, never ignored ones', async () => {
    const d = workspace({ '.gitignore': 'build/\n', 'fib.c': 'int f;' });
    mkdirSync(join(d, 'build'));
    writeFileSync(join(d, 'build', 'fib.o'), 'binary');
    await bench.run({ command: 'true', runs: 1, host: 'codespace:vm' }, ctx(d));
    expect(existsSync(join(remote, remoteDir(d), 'fib.c'))).toBe(true);
    expect(existsSync(join(remote, remoteDir(d), 'build'))).toBe(false);
  });

  it('copies the rest when a tracked file was deleted from the working tree', async () => {
    const d = workspace({ 'kept.c': 'int k;', 'gone.c': 'int g;' });
    execFileSync('git', ['add', '.'], { cwd: d });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], {
      cwd: d,
    });
    rmSync(join(d, 'gone.c'));
    const r = await bench.run({ command: 'true', runs: 1, host: 'codespace:vm' }, ctx(d));
    expect(r).toMatchObject({ passed: true });
    expect(existsSync(join(remote, remoteDir(d), 'kept.c'))).toBe(true);
    expect(existsSync(join(remote, remoteDir(d), 'gone.c'))).toBe(false);
  });

  it('copies files only, never the git repository', async () => {
    const d = workspace({ 'fib.c': 'int f;' });
    await bench.run({ command: 'true', runs: 1, host: 'codespace:vm' }, ctx(d));
    expect(existsSync(join(remote, remoteDir(d), '.git'))).toBe(false);
  });

  it('cannot push from there: every push goes to a URL git cannot reach', async () => {
    const d = workspace({
      'push.sh': `git init -q r && cd r
git -c user.email=a@b -c user.name=a commit -q --allow-empty -m x
git push https://symphony.invalid/team/repo.git HEAD:main 2>&1
echo 'frame: 1 ms'`,
    });
    const r = await bench.run(
      {
        command: 'sh push.sh',
        metric: 'frame: ([\\d.]+) ms',
        runs: 1,
        warmup: 0,
        host: 'codespace:vm',
      },
      ctx(d),
    );
    expect(r.output).toMatch(/symphony-no-push/);
  });

  it('plays without the GitHub token the codespace holds', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghs_secret');
    const d = workspace({
      'token.sh': `echo "token=\${GITHUB_TOKEN:-none}"; echo 'frame: 1 ms'`,
    });
    const r = await bench.run(
      {
        command: 'sh token.sh',
        metric: 'frame: ([\\d.]+) ms',
        runs: 1,
        warmup: 0,
        host: 'codespace:vm',
      },
      ctx(d),
    );
    expect(r.output).toMatch(/token=none/);
  });

  it('keeps the exit code of a run that fails there', async () => {
    const r = await bench.run({ command: 'exit 3', host: 'codespace:vm' }, ctx(workspace({})));
    expect(r).toMatchObject({
      passed: false,
      output: expect.stringMatching(/^warm-up 1: exit code 3/),
    });
  });

  it('refuses to measure when tar fails on the host, and keeps the last good copy', async () => {
    const d = workspace({ 'a.txt': 'one' });
    await bench.run({ command: 'true', runs: 1, host: 'codespace:vm' }, ctx(d));
    vi.stubEnv('FAKE_TAR_FAILS', 'extract');
    const r = await bench.run({ command: 'true', runs: 1, host: 'codespace:vm' }, ctx(d));
    expect(r).toMatchObject({ passed: false });
    expect(r.output).toMatch(
      /^copying the workspace to codespace vm: exit code 1\n.*tar: it broke/s,
    );
    expect(existsSync(join(remote, remoteDir(d), 'a.txt'))).toBe(true);
  });

  it('refuses to measure when the archive cannot be built here, sending nothing', async () => {
    vi.stubEnv('FAKE_TAR_FAILS', 'create');
    const d = workspace({ 'a.txt': 'one' });
    const r = await bench.run({ command: 'true', runs: 1, host: 'codespace:vm' }, ctx(d));
    expect(r).toMatchObject({ passed: false });
    expect(r.output).toMatch(
      /^copying the workspace to codespace vm: exit code 2\n.*tar: it broke/s,
    );
    expect(existsSync(join(remote, remoteDir(d)))).toBe(false);
  });

  it('names the codespace it could not copy the workspace to', async () => {
    const r = await bench.run({ command: 'true', host: 'codespace:missing' }, ctx(workspace({})));
    expect(r.output).toMatch(/^copying the workspace to codespace missing: exit code 1/);
  });
});

describeOnPosix('bench.run on a machine on the local network', SPAWNS, () => {
  it('plays the copied workspace there over ssh', async () => {
    const d = workspace({ 'bench.sh': "echo 'frame: 9.5 ms'" });
    const r = await bench.run(
      {
        command: 'sh bench.sh',
        metric: 'frame: ([\\d.]+) ms',
        runs: 2,
        host: 'ssh:tenstorrent',
      },
      ctx(d),
    );
    expect(r).toMatchObject({ passed: true, value: 9.5 });
    expect(r.output).toMatch(/^2 runs on ssh tenstorrent: 4 cores/);
  });

  it('cannot push from there either', async () => {
    const d = workspace({
      'push.sh': `git init -q r && cd r
git -c user.email=a@b -c user.name=a commit -q --allow-empty -m x
git push https://symphony.invalid/team/repo.git HEAD:main 2>&1
echo 'frame: 1 ms'`,
    });
    const r = await bench.run(
      {
        command: 'sh push.sh',
        metric: 'frame: ([\\d.]+) ms',
        runs: 1,
        warmup: 0,
        host: 'ssh:tenstorrent',
      },
      ctx(d),
    );
    expect(r.output).toMatch(/symphony-no-push/);
  });

  // Seen on the Tenstorrent machine: a binary built here never reached the host.
  it('builds there from the copied source, never here', async () => {
    const d = workspace({ 'fib.c': 'int f;' });
    const r = await bench.run(
      {
        command: 'cat out.txt',
        build: "test -f fib.c && echo 'frame: 7 ms' > out.txt",
        metric: 'frame: ([\\d.]+) ms',
        runs: 1,
        host: 'ssh:tenstorrent',
      },
      ctx(d),
    );
    expect(r).toMatchObject({ passed: true, value: 7 });
    expect(existsSync(join(d, 'out.txt'))).toBe(false);
  });

  it('names the host it could not reach', async () => {
    const r = await bench.run({ command: 'true', host: 'ssh:offline' }, ctx(workspace({})));
    expect(r.output).toMatch(/^copying the workspace to ssh offline: exit code 255/);
  });

  it('never passes ssh a host name it could read as an option', async () => {
    const r = await bench.run(
      { command: 'true', host: 'ssh:-oProxyCommand=touch pwned' },
      ctx(workspace({})),
    );
    expect(r).toMatchObject({
      passed: false,
      output: '"-oProxyCommand=touch pwned" is not a host name',
    });
  });

  it('names the host forms it knows', async () => {
    const r = await bench.run({ command: 'true', host: 'tenstorrent' }, ctx(workspace({})));
    expect(r.output).toMatch(/^benchHost must be ssh:<host> or codespace:<name>/);
  });
});

describeOnPosix('bench.run kept apart from other work on the host', SPAWNS, () => {
  const play = (args: Record<string, unknown>) =>
    bench.run({ runs: 1, warmup: 0, host: 'ssh:tenstorrent', ...args }, ctx(workspace({})));

  it('pins every run to the last physical core', async () => {
    await play({ command: 'true' });
    expect(readFileSync(pinnedTo, 'utf8').trim()).toBe('3');
  });

  it('changes nothing on the host unless asked to reserve the core', async () => {
    await play({ command: 'true' });
    expect(existsSync(sudoLog)).toBe(false);
  });

  it('moves everything else off the core while the run plays, then gives it back', async () => {
    await play({ command: 'true', reserveCore: true });
    expect(sudoCalls()).toEqual([
      expect.stringMatching(/set-property --runtime system.slice AllowedCPUs=0,1,2$/),
      expect.stringMatching(/set-property --runtime init.scope AllowedCPUs=0,1,2$/),
      expect.stringMatching(/set-property --runtime user@\d+.service AllowedCPUs=0,1,2$/),
      expect.stringMatching(/set-property --runtime system.slice AllowedCPUs=$/),
      expect.stringMatching(/set-property --runtime init.scope AllowedCPUs=$/),
      expect.stringMatching(/set-property --runtime user@\d+.service AllowedCPUs=$/),
    ]);
  });

  it('gives the core back when the run fails', async () => {
    await play({ command: 'exit 3', reserveCore: true });
    expect(sudoCalls().at(-1)).toMatch(/AllowedCPUs=$/);
  });

  it('does not measure when the core cannot be reserved', async () => {
    vi.stubEnv('FAKE_NO_SUDO', '1');
    const r = await play({ command: 'true', reserveCore: true });
    expect(r).toMatchObject({
      passed: false,
      output: expect.stringMatching(/reserving core 3 needs passwordless sudo/),
    });
  });

  // A dropped connection sends the host no hang-up: without its own limit, a run that never
  // ended would keep the core reserved (seen on the Tenstorrent machine).
  it('limits each run on the host itself, so a lost connection cannot keep the core', async () => {
    await play({ command: 'true', reserveCore: true, timeoutMs: 30_000 });
    expect(readFileSync(limitedTo, 'utf8').trim()).toBe('30');
  });

  it('profiles on the host kept apart the same way, and gives the core back', async () => {
    const r = await profile.run(
      {
        commands: ["echo 'fibonacci 99.9%'"],
        host: 'ssh:tenstorrent',
        reserveCore: true,
      },
      ctx(workspace({})),
    );
    expect(r.output).toBe("$ echo 'fibonacci 99.9%'\nfibonacci 99.9%");
    expect(sudoCalls().at(-1)).toMatch(/AllowedCPUs=$/);
  });

  it('profiles where the kernel forbids gaining privileges, and benchmarks without that', async () => {
    await play({ command: 'true' });
    expect(existsSync(setprivLog) ? readFileSync(setprivLog, 'utf8') : '').not.toMatch(
      /^--no-new-privs timeout/m,
    );
    await profile.run({ commands: ['true'], host: 'ssh:tenstorrent' }, ctx(workspace({})));
    expect(readFileSync(setprivLog, 'utf8')).toMatch(/^--no-new-privs timeout/m);
  });

  it('says how the run was kept apart with the result', async () => {
    const r = await play({ command: 'true', reserveCore: true });
    expect(r.output).toMatch(/bench core 3 \(twins 3\), that core reserved and boost off/);
  });
});
