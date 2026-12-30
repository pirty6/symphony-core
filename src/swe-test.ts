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
  judgeTestRuns,
  lastMarked,
  remoteCommand,
  SWE_EXIT_MARK,
  SWE_STATUS_MARK,
  testCommandFor,
  testFilesIn,
  type TestStatuses,
} from './core/swebench.js';
import { workspaceDiff } from './runtime/swebench-workspace.js';

const HOST = process.env.SYMPHONY_SWE_HOST?.trim() || 'tenstorrent';
const PARSER = '~/swebench/parse_log.py';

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
print("${SWE_STATUS_MARK}" + json.dumps({"base": statuses(base), "mine": statuses(mine)}))
`;

const ssh = (command: string, input: string) =>
  spawnSync('ssh', [HOST, command], {
    input,
    encoding: 'utf8',
    maxBuffer: 256 << 20,
  });

const [instanceId, repo] = process.argv.slice(2);
if (!instanceId || !repo) {
  console.error('usage: swe-test <instance_id> <repo>');
  process.exit(2);
}
const diff = workspaceDiff(process.cwd());
const command = testCommandFor(repo, testFilesIn(diff));
ssh(`mkdir -p ~/swebench && cat > ${PARSER}`, PARSE_LOG);
const run = ssh(remoteCommand(instanceId, repo, command, diff.trim().length > 0, PARSER), diff);
const output = run.stdout ?? '';
console.log(`$ ${command}`);
console.log(
  output
    .split('\n')
    .filter((l) => !l.startsWith(SWE_STATUS_MARK) && !l.startsWith(SWE_EXIT_MARK))
    .join('\n'),
);
const statuses = JSON.parse(lastMarked(output, SWE_STATUS_MARK) ?? '{}') as {
  base?: TestStatuses;
  mine?: TestStatuses;
};
const judged = judgeTestRuns(statuses.base ?? {}, statuses.mine ?? {});
const exitCode = Number(lastMarked(output, SWE_EXIT_MARK) ?? run.status ?? 1);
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
