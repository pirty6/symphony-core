/**
 * Play a benchmark on a GitHub codespace instead of this machine: a VM with its own
 * cores, away from whatever else this PC is doing. The workspace's files are copied in
 * before each measurement; the run is timed on the codespace, so ssh latency never
 * enters the numbers. Only a person names the codespace: it sends the code to GitHub.
 * The codespace only measures: nothing played there can push (noPushEnv).
 */
import { createHash } from 'node:crypto';

/** Printed after each remote run: its wall-clock nanoseconds, measured over there. */
const ELAPSED_MARK = '__SYMPHONY_ELAPSED_NS=';
const ELAPSED_LINE = new RegExp(`\\n?${ELAPSED_MARK}(\\d+)\\s*$`);

/** One argument for a POSIX shell, whatever it contains. */
export const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** Where the workspace lives on the codespace, under its home folder: one per workspace. */
export const remoteDir = (workspace: string): string =>
  `symphony-bench/${createHash('sha256').update(workspace).digest('hex').slice(0, 12)}`;

const ssh = (codespace: string, script: string): string =>
  `gh codespace ssh -c ${shellQuote(codespace)} -- ${shellQuote(script)}`;

/**
 * Copy the workspace as it is now (tracked and new files, not ignored ones) into a fresh
 * folder on the codespace; prints the codespace's core count.
 */
export function syncCommand(codespace: string, dir: string): string {
  const unpack = `rm -rf ${shellQuote(dir)} && mkdir -p ${shellQuote(dir)} && tar -xf - -C ${shellQuote(dir)} 2>/dev/null; nproc`;
  return `git ls-files -z -co --exclude-standard | COPYFILE_DISABLE=1 tar --null -T - -cf - | ${ssh(codespace, unpack)}`;
}

/** What lets a process act as you on GitHub: tokens, the ssh agent, password prompts. */
const CREDENTIALS = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITHUB_CODESPACE_TOKEN',
  'SSH_AUTH_SOCK',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
];
/** Every remote a push could name starts with one of these. */
const REMOTE_PREFIXES = ['https://', 'http://', 'ssh://', 'git@', 'git://', 'file://'];
/** No git can reach it: a push rewritten to it fails before any network. */
const NO_PUSH_URL = 'symphony-no-push://blocked/';

/**
 * The environment a benchmark plays in on a codespace, which exists only to measure: no
 * credentials (tokens, ssh agent, the gh login, the codespace's credential helper), and
 * every git push rewritten to a URL that cannot be reached.
 */
export function noPushEnv(): string {
  const config = [
    ['credential.helper', ''],
    ...REMOTE_PREFIXES.map((prefix) => [`url.${NO_PUSH_URL}.pushInsteadOf`, prefix]),
  ];
  return [
    'env',
    ...CREDENTIALS.map((name) => `-u ${name}`),
    'GIT_CONFIG_NOSYSTEM=1',
    'GIT_TERMINAL_PROMPT=0',
    'GH_CONFIG_DIR=/nonexistent/symphony-no-gh',
    `GIT_CONFIG_COUNT=${config.length}`,
    ...config.flatMap(([key, value], i) => [
      `GIT_CONFIG_KEY_${i}=${shellQuote(key!)}`,
      `GIT_CONFIG_VALUE_${i}=${shellQuote(value!)}`,
    ]),
  ].join(' ');
}

/**
 * Run `command` in the copied workspace (not a git repository), timed on the codespace,
 * keeping its exit code, with nothing that could push (noPushEnv).
 */
export function runCommandOn(codespace: string, dir: string, command: string): string {
  const timed = `cd ${shellQuote(dir)} && start=$(date +%s%N); ${noPushEnv()} sh -c ${shellQuote(command)}; status=$?; end=$(date +%s%N); echo; echo ${ELAPSED_MARK}$((end - start)); exit $status`;
  return ssh(codespace, timed);
}

/** The run's own output and its remote wall-clock time; no time if the mark is missing. */
export function remoteElapsed(raw: string): { readonly raw: string; readonly elapsedMs?: number } {
  const mark = ELAPSED_LINE.exec(raw);
  if (!mark) return { raw };
  return { raw: raw.slice(0, mark.index).trimEnd(), elapsedMs: Number(mark[1]) / 1e6 };
}
