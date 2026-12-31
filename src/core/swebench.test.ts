import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  containerScript,
  describeResults,
  imageOf,
  interval,
  isTestPath,
  issueOf,
  judgeTestRuns,
  predictionOf,
  remoteCommand,
  sampleOf,
  testCommandFor,
  testFilesIn,
  type SweInstance,
} from './swebench.js';
import { shellQuote } from './shell.js';

const instance = (id: string, extra: Partial<SweInstance> = {}): SweInstance => ({
  instance_id: id,
  repo: 'django/django',
  base_commit: 'abc',
  problem_statement: 'Query crashes on empty list.',
  hints_text: '',
  version: '4.0',
  difficulty: '<15 min fix',
  patch: 'THE FIX',
  test_patch: 'THE HIDDEN TESTS',
  FAIL_TO_PASS: '["hidden_test"]',
  PASS_TO_PASS: '[]',
  ...extra,
});

const IDS = ['a__a-1', 'b__b-2', 'c__c-3', 'd__d-4', 'e__e-5'].map((id) => instance(id));

const ids = (xs: SweInstance[]) => xs.map((x) => x.instance_id);

describe('sampleOf', () => {
  it('picks the same instances for the same seed, in any input order', () => {
    expect(ids(sampleOf(IDS, 3, 's1'))).toEqual(ids(sampleOf(IDS.toReversed(), 3, 's1')));
  });
});

describe('issueOf', () => {
  it('shows the report and its discussion, never the fix or the hidden tests', () => {
    const shown = issueOf(instance('x__x-1', { hints_text: 'Maybe the ORM.' }));
    expect([
      shown.includes('Maybe the ORM.'),
      shown.includes('THE FIX'),
      shown.includes('hidden_test'),
    ]).toEqual([true, false, false]);
  });
});

describe('imageOf', () => {
  it("names the instance's prebuilt evaluation image", () => {
    expect(imageOf('django__django-11099')).toBe(
      'swebench/sweb.eval.x86_64.django_1776_django-11099:latest',
    );
  });
});

describe('isTestPath', () => {
  it('reads tests/ folders, test_*.py and conftest.py as test code', () => {
    expect(
      [
        'tests/queries/tests.py',
        'sympy/core/tests/test_basic.py',
        'conftest.py',
        'django/db/models/query.py',
      ].map(isTestPath),
    ).toEqual([true, true, true, false]);
  });
});

/** Runs the quoted token through a real POSIX shell and returns what it printed. */
const roundTrip = (token: string): string =>
  execFileSync('sh', ['-c', `printf %s ${token}`], { encoding: 'utf8' });

describe('testCommandFor', () => {
  it("runs Django's own runner with dotted labels", () => {
    expect(testCommandFor('django/django', ['tests/queries/test_empty.py'])).toBe(
      "./tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1 'queries.test_empty'",
    );
  });

  it('runs pytest for other repositories', () => {
    expect(testCommandFor('astropy/astropy', ['astropy/io/tests/test_x.py'])).toBe(
      "pytest -rA 'astropy/io/tests/test_x.py'",
    );
  });

  it('runs nothing, and says why, when no test file changed', () => {
    expect(testCommandFor('astropy/astropy', [])).toMatch(/^echo "no test file/);
  });

  const DANGEROUS_PATH = 'tests/$(printf injected)`printf injected`;echo&/test_x.py';

  it.runIf(process.platform !== 'win32')(
    "escapes a single quote in a pytest path instead of dropping it, so it isn't lost or run",
    () => {
      const withQuote = "tests/can't/test_x.py";
      const command = testCommandFor('astropy/astropy', [withQuote]);
      const quotedToken = `'tests/can'\\''t/test_x.py'`;
      expect(command).toBe(`pytest -rA ${quotedToken}`);
      expect(roundTrip(quotedToken)).toBe(withQuote);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'quotes a pytest path carrying shell metacharacters so the shell never expands them',
    () => {
      const command = testCommandFor('astropy/astropy', [DANGEROUS_PATH]);
      const quotedToken = shellQuote(DANGEROUS_PATH);
      expect(command).toBe(`pytest -rA ${quotedToken}`);
      expect(roundTrip(quotedToken)).toBe(DANGEROUS_PATH);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'quotes sympy paths with command substitution verbatim',
    () => {
      const command = testCommandFor('sympy/sympy', [DANGEROUS_PATH]);
      const quotedToken = shellQuote(DANGEROUS_PATH);
      expect(command).toBe(
        `PYTHONWARNINGS=ignore::UserWarning bin/test -C --verbose ${quotedToken}`,
      );
      expect(roundTrip(quotedToken)).toBe(DANGEROUS_PATH);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'quotes a django label carrying shell metacharacters',
    () => {
      const dangerousDjangoFile = 'tests/$(printf injected)/test_x.py';
      const command = testCommandFor('django/django', [dangerousDjangoFile]);
      const label = '$(printf injected).test_x';
      const quotedToken = shellQuote(label);
      expect(command).toBe(
        `./tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1 ${quotedToken}`,
      );
      expect(roundTrip(quotedToken)).toBe(label);
    },
  );
});

describe('predictionOf', () => {
  it('submits the source changes and leaves out the tests the AI wrote', () => {
    const diff =
      'diff --git a/src/a.py b/src/a.py\n+fix\ndiff --git a/tests/test_a.py b/tests/test_a.py\n+test\n';
    expect(predictionOf(diff)).toBe('diff --git a/src/a.py b/src/a.py\n+fix\n');
  });
});

describe('predictionOf, leftovers', () => {
  it('leaves out the empty and binary files a test run left behind', () => {
    const fix =
      'diff --git a/src/a.py b/src/a.py\n--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1 @@\n-x\n+y\n';
    const empty =
      'diff --git a/default_1.sqlite3 b/default_1.sqlite3\nnew file mode 100644\nindex 0000000000..e69de29bb2\n';
    const binary =
      'diff --git a/db.sqlite3 b/db.sqlite3\nnew file mode 100644\nGIT binary patch\nliteral 8\n';
    expect(predictionOf(fix + empty + binary)).toBe(fix);
  });
});

describe('interval', () => {
  it('is wide for a small sample', () => {
    const [low, high] = interval(40, 50);
    expect([low < 0.71, high > 0.87]).toEqual([true, true]);
  });
});

describe('describeResults', () => {
  it('puts the measured system under the references, with its interval', () => {
    const table = describeResults('Symphony + Sonnet 5', [
      { instanceId: 'a', resolved: true },
      { instanceId: 'b', resolved: false },
    ]);
    expect(table.split('\n').at(-1)).toMatch(
      /^\| \*\*Symphony \+ Sonnet 5\*\* \| \*\*50%\*\* \(1\/2; 90% interval/,
    );
  });
});

describe('testFilesIn', () => {
  it('lists the test files a diff touches, not its source files', () => {
    const diff =
      'diff --git a/src/a.py b/src/a.py\n+x\ndiff --git a/tests/test_a.py b/tests/test_a.py\n+t\n';
    expect(testFilesIn(diff)).toEqual(['tests/test_a.py']);
  });
});

describe('containerScript', () => {
  it('applies the changes from stdin before running the tests in the image environment', () => {
    expect(containerScript('pytest x', true)).toBe(
      'cd /testbed && git apply --whitespace=nowarn - && source /opt/miniconda3/bin/activate testbed && pytest x',
    );
  });

  it('applies nothing when there are no changes', () => {
    expect(containerScript('pytest x', false)).not.toContain('git apply');
  });
});

describe.runIf(process.platform !== 'win32')('remoteCommand', () => {
  const workdir = mkdtempSync(join(tmpdir(), 'symphony-remote-'));
  afterAll(() => rmSync(workdir, { recursive: true, force: true }));

  it("delivers the container script to the container's shell unexpanded by the host shell, even with $(), backticks, quotes and a newline", () => {
    const marker = join(workdir, 'ran-on-host');
    const captured = join(workdir, 'captured-script');
    // A stub docker that writes the exact `bash -lc` argument it received to a file, instead of
    // running anything: it stands in for the real docker on this test's PATH.
    const bin = join(workdir, 'bin');
    mkdirSync(bin);
    const dockerStub = join(bin, 'docker');
    writeFileSync(dockerStub, `#!/bin/sh\nprintf '%s' "$7" > ${shellQuote(captured)}\nexit 0\n`);
    chmodSync(dockerStub, 0o755);
    // A stub timeout, since the deterministic test host may not have GNU/BSD timeout installed.
    const timeoutStub = join(bin, 'timeout');
    writeFileSync(timeoutStub, `#!/bin/sh\nshift\nexec "$@"\n`);
    chmodSync(timeoutStub, 0o755);
    const pythonDir = join(workdir, 'swebench4-venv', 'bin');
    mkdirSync(pythonDir, { recursive: true });
    writeFileSync(join(pythonDir, 'python'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const dangerousCommand = `pytest ${shellQuote(`tests/$(touch ${marker})\`id\`;ls&/test_x.py`)}\nfake; injected`;
    const expectedScript = containerScript(dangerousCommand, false);
    const hostCommand = remoteCommand(
      'astropy__astropy-1',
      'astropy/astropy',
      dangerousCommand,
      false,
      '/nonexistent/parse_log.py',
    );

    execFileSync('sh', ['-c', hostCommand], {
      encoding: 'utf8',
      env: { ...process.env, HOME: workdir, PATH: `${bin}:${process.env.PATH}` },
    });

    expect(readFileSync(captured, 'utf8')).toBe(expectedScript);
    expect(() => readFileSync(marker)).toThrow();
  });

  it('quotes an image name containing shell syntax', () => {
    const instanceId = 'repo__repo-$(printf injected)';
    const command = remoteCommand(instanceId, 'repo/repo', 'true', false, '~/parser.py');

    expect(command).toContain(shellQuote(imageOf(instanceId)));
  });
});

describe('judgeTestRuns', () => {
  it('leaves out a failure the unchanged code has too', () => {
    const judged = judgeTestRuns({ old: 'FAILED', a: 'PASSED' }, { old: 'FAILED', a: 'PASSED' });
    expect([judged.newFailures, judged.preexisting]).toEqual([[], ['old']]);
  });

  it('counts a test the change breaks', () => {
    expect(judgeTestRuns({ a: 'PASSED' }, { a: 'FAILED' }).newFailures).toEqual(['a']);
  });

  it('counts a new test that fails: a reproducing test still failing is no fix', () => {
    expect(judgeTestRuns({}, { repro: 'ERROR' }).newFailures).toEqual(['repro']);
  });
});
