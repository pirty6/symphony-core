/**
 * SWE-bench Verified with Symphony: which issues to play (a fixed, seeded sample), what the AI is
 * shown (the issue only: never the fix or the hidden tests), how a step runs the repository's
 * tests inside the issue's own image, and what is submitted for grading.
 */
import { sha256 } from './hash.js';
import { shellQuote } from './shell.js';

/** One SWE-bench instance, as the dataset has it. */
export interface SweInstance {
  readonly instance_id: string;
  readonly repo: string;
  readonly base_commit: string;
  readonly problem_statement: string;
  readonly hints_text: string;
  readonly version: string;
  readonly difficulty: string;
  /** Hidden from the AI: the reference fix and the tests that grade it. */
  readonly patch: string;
  readonly test_patch: string;
  readonly FAIL_TO_PASS: string;
  readonly PASS_TO_PASS: string;
}

/** `count` instances, the same for the same seed: ordered by a hash of seed and id. */
export function sampleOf(
  instances: readonly SweInstance[],
  count: number,
  seed: string,
): SweInstance[] {
  return instances
    .map((instance) => ({
      instance,
      key: sha256(`${seed}:${instance.instance_id}`),
    }))
    .toSorted((a, b) => a.key.localeCompare(b.key))
    .slice(0, count)
    .map((x) => x.instance);
}

/** The issue as Symphony's fix pattern is given it: the report and its discussion, nothing more. */
export function issueOf(instance: SweInstance): string {
  const hints = instance.hints_text.trim();
  return hints
    ? `${instance.problem_statement.trim()}\n\nDiscussion on the issue:\n${hints}`
    : instance.problem_statement.trim();
}

/** The prebuilt evaluation image for an instance (Docker Hub, namespace swebench). */
export const imageOf = (instanceId: string): string =>
  `swebench/sweb.eval.x86_64.${instanceId.replaceAll('__', '_1776_').toLowerCase()}:latest`;

const TEST_FILE = /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*\.py$|_tests?\.py$|(^|\/)conftest\.py$/;

/** Whether a path is test code: left out of what is submitted, since grading adds its own tests. */
export const isTestPath = (path: string): boolean => TEST_FILE.test(path);

/** Django's runner takes dotted labels relative to tests/: tests/queries/tests.py → queries.tests. */
const djangoLabel = (path: string): string =>
  path
    .replace(/^tests\//, '')
    .replace(/\.py$/, '')
    .replaceAll('/', '.');

/**
 * The command that runs these test files in the instance's image, by repository (the same
 * runners the official harness uses). With no files it runs nothing and says why.
 */
export function testCommandFor(repo: string, files: readonly string[]): string {
  if (files.length === 0)
    return 'echo "no test file in the changes: add a test that reproduces the issue"';
  const quoted = files.map(shellQuote);
  if (repo === 'django/django')
    return `./tests/runtests.py --verbosity 2 --settings=test_sqlite --parallel 1 ${files.map(djangoLabel).map(shellQuote).join(' ')}`;
  if (repo === 'sympy/sympy')
    return `PYTHONWARNINGS=ignore::UserWarning bin/test -C --verbose ${quoted.join(' ')}`;
  // As the official harness: old pytest versions (pytest's own repository) know no newer flags.
  return `pytest -rA ${quoted.join(' ')}`;
}

/** Test files a diff adds or changes: what a step's test run runs. */
export const testFilesIn = (diff: string): string[] =>
  [...diff.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]!).filter(isTestPath);

/**
 * What runs inside the instance's image: the workspace's changes applied to /testbed (none when
 * there are none), then the test command in the image's own environment.
 */
export function containerScript(command: string, hasChanges: boolean): string {
  const apply = hasChanges ? 'git apply --whitespace=nowarn - && ' : '';
  return `cd /testbed && ${apply}source /opt/miniconda3/bin/activate testbed && ${command}`;
}

/** Seconds a run gets inside the image before it is killed. */
export const SWE_TEST_TIMEOUT_S = 900;
/** Line prefix carrying the parsed test statuses, as JSON. */
export const SWE_STATUS_MARK = 'SWE-STATUS ';
/** Line prefix carrying the container's own exit code. */
export const SWE_EXIT_MARK = 'SWE-EXIT ';

/**
 * Both runs, one after the other on the host, then the parser: the log with the changes shown.
 * A pure string builder (no process spawned here) so it can be tested without a remote host.
 * `parserPath` is a fixed, internal path (never from the diff or the instance), so it is left
 * unquoted: quoting it would stop its leading `~` from expanding to the host's home folder.
 */
export function remoteCommand(
  instanceId: string,
  repo: string,
  command: string,
  hasChanges: boolean,
  parserPath: string,
): string {
  const docker = (script: string, stdin: string) =>
    `timeout ${SWE_TEST_TIMEOUT_S} docker run --rm -i ${shellQuote(imageOf(instanceId))} bash -lc ${shellQuote(script)} ${stdin}`;
  return [
    'b=$(mktemp); m=$(mktemp)',
    `${docker(containerScript(command, false), '< /dev/null')} > $b 2>&1`,
    `${docker(containerScript(command, hasChanges), '')} > $m 2>&1; code=$?`,
    'cat $m',
    `echo "${SWE_EXIT_MARK}$code"`,
    `~/swebench4-venv/bin/python ${parserPath} ${shellQuote(repo)} $b $m`,
    'rm -f $b $m',
  ].join('; ');
}

/** The last line a mark prefixes, its text after the mark; undefined when the mark never appears. */
export function lastMarked(output: string, mark: string): string | undefined {
  return output
    .split('\n')
    .findLast((l) => l.startsWith(mark))
    ?.slice(mark.length);
}

/** Per test, its status in one run, as the official log parsers name it (PASSED, FAILED…). */
export type TestStatuses = Readonly<Record<string, string>>;

const BROKEN = new Set(['FAILED', 'ERROR']);

export interface TestJudgement {
  /** Tests the run with the changes reported. */
  readonly ran: number;
  /** Failing with the changes, and not failing without them (new tests included): these count. */
  readonly newFailures: readonly string[];
  /** Failing with and without the changes: the environment's, not the change's. */
  readonly preexisting: readonly string[];
}

/**
 * A step's test run, judged as the official grader would: a failure counts only when it is not
 * already there in the unchanged code. Old environments fail some tests whatever the change.
 */
export function judgeTestRuns(base: TestStatuses, mine: TestStatuses): TestJudgement {
  const failing = Object.keys(mine)
    .filter((t) => BROKEN.has(mine[t]!))
    .toSorted();
  const already = (t: string) => base[t] !== undefined && BROKEN.has(base[t]!);
  return {
    ran: Object.keys(mine).length,
    newFailures: failing.filter((t) => !already(t)),
    preexisting: failing.filter(already),
  };
}

/** A file a run left behind (a test database, an empty file), not a change to the code. */
const isLeftover = (part: string): boolean =>
  /^new file mode/m.test(part) && (/^GIT binary patch/m.test(part) || !/^\+(?!\+\+)/m.test(part));

/**
 * The submitted fix: the workspace's changes without the test files the AI wrote for itself and
 * the files its runs left behind.
 */
export function predictionOf(diff: string): string {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((part) => {
      const path = /^diff --git a\/(\S+)/.exec(part)?.[1];
      return path !== undefined && !isTestPath(path) && !isLeftover(part);
    })
    .join('');
}

/** Published scores to compare against, with who measured them. */
export interface Reference {
  readonly system: string;
  readonly percent: number;
  readonly source: string;
}

export const REFERENCES: readonly Reference[] = [
  {
    system: 'Claude Opus 5 (#1)',
    percent: 96,
    source: 'reported by Anthropic (BenchLM, Dec 2026)',
  },
  {
    system: 'Claude Fable 5',
    percent: 95,
    source: 'reported by Anthropic (BenchLM, Dec 2026)',
  },
  {
    system: 'Claude Opus 5.5',
    percent: 89.9,
    source: 'reported (InferenceRate, Oct 2026)',
  },
  {
    system: 'Best independent run',
    percent: 83.5,
    source: 'Claude Opus 4.7, Epoch AI (Apr 2026)',
  },
];

export interface SweResult {
  readonly instanceId: string;
  readonly resolved: boolean;
  /** The run ended with no change to submit, or failed before it. */
  readonly empty?: boolean;
  readonly seconds?: number;
  readonly inputTokens?: number;
  readonly premiumRequests?: number;
}

/** A 90% Wilson interval for a resolved rate: what n issues can and cannot tell apart. */
export function interval(resolved: number, n: number): readonly [number, number] {
  if (n === 0) return [0, 0];
  const z = 1.645;
  const p = resolved / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;

/** The comparison table: the references, then the measured system with its interval. */
export function describeResults(system: string, results: readonly SweResult[]): string {
  const resolved = results.filter((r) => r.resolved).length;
  const [low, high] = interval(resolved, results.length);
  const measured = `| **${system}** | **${pct(resolved / Math.max(results.length, 1))}** (${resolved}/${results.length}; 90% interval ${pct(low)}–${pct(high)}) | measured here |`;
  return [
    '| System | SWE-bench Verified | Source |',
    '|---|---|---|',
    ...REFERENCES.map((r) => `| ${r.system} | ${r.percent}% | ${r.source} |`),
    measured,
  ].join('\n');
}
