/**
 * The test command a SWE-bench run gives Symphony's fix pattern:
 *   swe-test <instance_id> <repo>
 * Run in the workspace, it sends the workspace's changes (untracked files included, the index
 * left alone) to the benchmark host and runs the test files they add or change inside the
 * instance's own image, which holds the repository's environment. Hidden tests never take part.
 * SYMPHONY_SWE_HOST names the host (ssh; default "tenstorrent").
 */
import { spawnSync } from 'node:child_process';
import { containerScript, imageOf, testCommandFor, testFilesIn } from './core/swebench.js';
import { workspaceDiff } from './runtime/swebench-workspace.js';

const TIMEOUT_S = 900;

const [instanceId, repo] = process.argv.slice(2);
if (!instanceId || !repo) {
  console.error('usage: swe-test <instance_id> <repo>');
  process.exit(2);
}
const diff = workspaceDiff(process.cwd());
const command = testCommandFor(repo, testFilesIn(diff));
const script = containerScript(command, diff.trim().length > 0);
const host = process.env.SYMPHONY_SWE_HOST?.trim() || 'tenstorrent';
const remote = `timeout ${TIMEOUT_S} docker run --rm -i ${imageOf(instanceId)} bash -lc ${JSON.stringify(script)}`;
console.log(`$ ${command}`);
const run = spawnSync('ssh', [host, remote], {
  input: diff,
  stdio: ['pipe', 'inherit', 'inherit'],
});
process.exit(run.status ?? 1);
