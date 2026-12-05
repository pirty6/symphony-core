/**
 * Play a benchmark on another machine instead of this one, away from whatever else this
 * PC is doing: a host on the local network over ssh, or a GitHub codespace. The workspace's
 * files are copied in before each measurement; each run is timed on that machine, so the
 * connection's latency never enters the numbers. Only a person names the host: the code
 * is copied to it. The host only measures: nothing played there can push (noPushEnv).
 */
import { createHash } from 'node:crypto';

/** Printed after each remote run: its wall-clock nanoseconds, measured over there. */
const ELAPSED_MARK = '__SYMPHONY_ELAPSED_NS=';
const ELAPSED_LINE = new RegExp(`\\n?${ELAPSED_MARK}(\\d+)\\s*$`);

/** One argument for a POSIX shell, whatever it contains. */
export const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** A machine to benchmark on: `ssh:<host or ~/.ssh/config alias>` or `codespace:<name>`. */
export interface RemoteHost {
  readonly kind: 'ssh' | 'codespace';
  readonly name: string;
}

/** A name ssh or gh could take for an option (`-oProxyCommand=…`) is never a host. */
const HOST_NAME = /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/;

/** The host a person named, or why it is not one. */
export function parseHost(spec: string): RemoteHost | string {
  const [kind, ...rest] = spec.split(':');
  const name = rest.join(':');
  if (kind !== 'ssh' && kind !== 'codespace')
    return `benchHost must be ssh:<host> or codespace:<name>, not "${spec}"`;
  if (!HOST_NAME.test(name)) return `"${name}" is not a host name`;
  return { kind, name };
}

export const describeHost = (host: RemoteHost): string => `${host.kind} ${host.name}`;

/** Where the workspace lives on the host, under its home folder: one per workspace. */
export const remoteDir = (workspace: string): string =>
  `symphony-bench/${createHash('sha256').update(workspace).digest('hex').slice(0, 12)}`;

/** Run `script` in the host's shell. ssh never stops to ask: no key, no run. */
const onHost = (host: RemoteHost, script: string): string =>
  host.kind === 'ssh'
    ? `ssh -o BatchMode=yes -o ConnectTimeout=10 -- ${shellQuote(host.name)} ${shellQuote(script)}`
    : `gh codespace ssh -c ${shellQuote(host.name)} -- ${shellQuote(script)}`;

/**
 * Copy the workspace as it is now (tracked and new files, not ignored ones) into a fresh
 * folder on the host; prints its core count and load, as the last line.
 */
export function syncCommand(host: RemoteHost, dir: string): string {
  const unpack = `rm -rf ${shellQuote(dir)} && mkdir -p ${shellQuote(dir)} && tar -xf - -C ${shellQuote(dir)} 2>/dev/null; echo "$(nproc) cores, load $(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo ?)"`;
  return `git ls-files -z -co --exclude-standard | COPYFILE_DISABLE=1 tar --null -T - -cf - | ${onHost(host, unpack)}`;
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
 * The environment a benchmark plays in on a host, which is there only to measure: no
 * credentials (tokens, ssh agent, the gh login, a codespace's credential helper), and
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
 * Run `command` in the copied workspace (not a git repository), timed on the host,
 * keeping its exit code, with nothing that could push (noPushEnv).
 */
export function runCommandOn(host: RemoteHost, dir: string, command: string): string {
  const timed = `cd ${shellQuote(dir)} && start=$(date +%s%N); ${noPushEnv()} sh -c ${shellQuote(command)}; status=$?; end=$(date +%s%N); echo; echo ${ELAPSED_MARK}$((end - start)); exit $status`;
  return onHost(host, timed);
}

/** The run's own output and its remote wall-clock time; no time if the mark is missing. */
export function remoteElapsed(raw: string): { readonly raw: string; readonly elapsedMs?: number } {
  const mark = ELAPSED_LINE.exec(raw);
  if (!mark) return { raw };
  return { raw: raw.slice(0, mark.index).trimEnd(), elapsedMs: Number(mark[1]) / 1e6 };
}
