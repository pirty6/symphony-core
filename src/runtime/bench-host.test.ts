import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { remoteDir, shellQuote } from './bench-host.js';
import { workspaceTools } from './workspace-tools.js';

const bench = workspaceTools().find((t) => t.name === 'bench.run')!;

const root = mkdtempSync(join(tmpdir(), 'symphony-bench-host-'));
/** The remote machine's home folder, played on this machine. */
const remote = join(root, 'remote');
const bin = join(root, 'bin');
const remoteBin = join(root, 'remote-bin');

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
  // A clock that moves one second per reading: every remote run takes exactly 1000 ms.
  script(
    join(remoteBin, 'date'),
    `n=$(cat "${root}/clock" 2>/dev/null || echo 0); echo $((n + 1)) > "${root}/clock"; echo "\${n}000000000"`,
  );
  script(join(remoteBin, 'nproc'), 'echo 4');
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

let n = 0;
function workspace(files: Record<string, string>): string {
  const d = join(root, `w${n++}`);
  execFileSync('git', ['init', '-q', d]);
  Object.entries(files).forEach(([name, text]) => writeFileSync(join(d, name), text));
  return d;
}

const ctx = (d: string) => ({ workspace: d, repoRoot: d, signal: new AbortController().signal });

describe('shellQuote', () => {
  it('keeps a single quote inside one shell argument', () => {
    expect(
      execFileSync('sh', ['-c', `printf %s ${shellQuote("it's")}`], { encoding: 'utf8' }),
    ).toBe("it's");
  });
});

describe('bench.run on a codespace', () => {
  it('plays the copied workspace there and reads the metric it prints', async () => {
    const d = workspace({ 'bench.sh': "echo 'frame: 12.5 ms'" });
    const r = await bench.run(
      { command: 'sh bench.sh', metric: 'frame: ([\\d.]+) ms', runs: 3, host: 'codespace:vm' },
      ctx(d),
    );
    expect(r).toMatchObject({ passed: true, value: 12.5, values: [12.5, 12.5, 12.5] });
    expect(r.output).toMatch(/^3 runs on codespace vm: 4 cores, load [\d.?]+: median 12.5/);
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
    const d = workspace({ 'token.sh': `echo "token=\${GITHUB_TOKEN:-none}"; echo 'frame: 1 ms'` });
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

  it('names the codespace it could not copy the workspace to', async () => {
    const r = await bench.run({ command: 'true', host: 'codespace:missing' }, ctx(workspace({})));
    expect(r.output).toMatch(/^copying the workspace to codespace missing: exit code 1/);
  });
});

describe('bench.run on a machine on the local network', () => {
  it('plays the copied workspace there over ssh', async () => {
    const d = workspace({ 'bench.sh': "echo 'frame: 9.5 ms'" });
    const r = await bench.run(
      { command: 'sh bench.sh', metric: 'frame: ([\\d.]+) ms', runs: 2, host: 'ssh:tenstorrent' },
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
