/**
 * The test command a SWE-bench run gives Symphony's fix pattern:
 *   swe-test <instance_id> <repo>
 * Run in the workspace, it runs the test files the workspace's changes add or change inside the
 * instance's own image twice: on the unchanged code and with the changes (sent as a diff, new
 * files included). The official log parsers read both, and only failures the unchanged code does
 * not have count, as with the official grader: an old environment fails some tests whatever the
 * change. Hidden tests never take part. SYMPHONY_SWE_HOST names the host (ssh; default
 * "tenstorrent").
 */
import { spawnSync } from 'node:child_process';
import {
  containerScript,
  imageOf,
  judgeTestRuns,
  testCommandFor,
  testFilesIn,
  type TestStatuses,
} from './core/swebench.js';
import { workspaceDiff } from './runtime/swebench-workspace.js';

const TIMEOUT_S = 900;
const HOST = process.env.SYMPHONY_SWE_HOST?.trim() || 'tenstorrent';
const PARSER = '~/swebench/parse_log.py';
const STATUS_MARK = 'SWE-STATUS ';
const EXIT_MARK = 'SWE-EXIT ';

/** Reads two logs with the repository's official parser; prints both status maps as JSON. */
const PARSE_LOG = `import json, sys
from swebench.harness.log_parsers import MAP_REPO_TO_PARSER
repo, base, mine = sys.argv[1:4]
parse = MAP_REPO_TO_PARSER[repo]
def statuses(path):
    try:
        return parse(open(path, errors="replace").read(), None)
    except Exception:
        return {}
print("${STATUS_MARK}" + json.dumps({"base": statuses(base), "mine": statuses(mine)}))
`;

const ssh = (command: string, input: string) =>
  spawnSync('ssh', [HOST, command], { input, encoding: 'utf8', maxBuffer: 256 << 20 });

/** Both runs, one after the other on the host, then the parser: the log with the changes shown. */
function remoteCommand(
  instanceId: string,
  repo: string,
  command: string,
  hasChanges: boolean,
): string {
  const docker = (script: string, stdin: string) =>
    `timeout ${TIMEOUT_S} docker run --rm -i ${imageOf(instanceId)} bash -lc ${JSON.stringify(script)} ${stdin}`;
  return [
    'b=$(mktemp); m=$(mktemp)',
    `${docker(containerScript(command, false), '< /dev/null')} > $b 2>&1`,
    `${docker(containerScript(command, hasChanges), '')} > $m 2>&1; code=$?`,
    'cat $m',
    `echo "${EXIT_MARK}$code"`,
    `~/swebench4-venv/bin/python ${PARSER} ${repo} $b $m`,
    'rm -f $b $m',
  ].join('; ');
}

function lastMarked(output: string, mark: string): string | undefined {
  return output
    .split('\n')
    .findLast((l) => l.startsWith(mark))
    ?.slice(mark.length);
}

const [instanceId, repo] = process.argv.slice(2);
if (!instanceId || !repo) {
  console.error('usage: swe-test <instance_id> <repo>');
  process.exit(2);
}
const diff = workspaceDiff(process.cwd());
const command = testCommandFor(repo, testFilesIn(diff));
ssh(`mkdir -p ~/swebench && cat > ${PARSER}`, PARSE_LOG);
const run = ssh(remoteCommand(instanceId, repo, command, diff.trim().length > 0), diff);
const output = run.stdout ?? '';
console.log(`$ ${command}`);
console.log(
  output
    .split('\n')
    .filter((l) => !l.startsWith(STATUS_MARK) && !l.startsWith(EXIT_MARK))
    .join('\n'),
);
const statuses = JSON.parse(lastMarked(output, STATUS_MARK) ?? '{}') as {
  base?: TestStatuses;
  mine?: TestStatuses;
};
const judged = judgeTestRuns(statuses.base ?? {}, statuses.mine ?? {});
const exitCode = Number(lastMarked(output, EXIT_MARK) ?? run.status ?? 1);
if (judged.ran === 0) process.exit(exitCode);
if (judged.preexisting.length > 0)
  console.log(
    `\nAlready failing without your changes (the environment's, not counted): ${judged.preexisting.join(', ')}`,
  );
console.log(
  judged.newFailures.length > 0
    ? `\nFailing because of your changes, or new tests still failing: ${judged.newFailures.join(', ')}`
    : `\nNo failure of your own: ${judged.ran} tests ran.`,
);
process.exit(judged.newFailures.length > 0 ? 1 : 0);
