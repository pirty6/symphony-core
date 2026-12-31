/**
 * Play a benchmark on another machine instead of this one, away from whatever else this
 * PC is doing: a host on the local network over ssh, or a GitHub codespace. The workspace's
 * files are copied in before each measurement; each run is timed on that machine, so the
 * connection's latency never enters the numbers. Only a person names the host: the code
 * is copied to it. The host only measures: nothing played there can push (noPushEnv).
 */
import { createHash } from 'node:crypto';
import { PEAK_MEMORY_MARK, STORAGE_MARK } from '../core/bench.js';
import { shellQuote } from '../core/shell.js';
import { CREDENTIAL_VARS, isCredentialVar } from './signins.js';

/** Printed after each remote run: its wall-clock nanoseconds, measured over there. */
const ELAPSED_MARK = '__SYMPHONY_ELAPSED_NS=';
/**
 * The mark's line, wherever it lands: ssh carries stderr apart from stdout, so a run's
 * errors can arrive after it.
 */
const ELAPSED_LINE = new RegExp(`^${ELAPSED_MARK}(\\d+)[ \\t]*$`, 'm');

/** A POSIX shell argument, whatever it contains: re-exported for callers that already import it here. */
export { shellQuote };

/**
 * Run `command` under /usr/bin/time so it reports its peak memory: GNU time (Linux) prints
 * the mark, BSD time (macOS) its report; without either it runs as it is.
 */
export function withPeakMemory(command: string): string {
  const q = shellQuote(command);
  return `if /usr/bin/time -f %M true >/dev/null 2>&1; then /usr/bin/time -f '${PEAK_MEMORY_MARK}%M' sh -c ${q}; elif /usr/bin/time -l true >/dev/null 2>&1; then /usr/bin/time -l sh -c ${q}; else sh -c ${q}; fi`;
}

/** The on-disk size of `paths` (files or folders), in KB; missing ones count as 0. */
export function storageCommand(paths: readonly string[]): string {
  return `du -sk -- ${paths.map(shellQuote).join(' ')} 2>/dev/null | awk '{ s += $1 } END { print "${STORAGE_MARK}" s + 0 }'`;
}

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

/** A run to play on a shell that is POSIX or not: only a POSIX one can be wrapped to report memory. */
export const measuredCommand = (command: string, posix: boolean): string =>
  posix ? withPeakMemory(command) : command;

/** The size probe for `paths`, or undefined where the shell has no du: unmeasured, not 0. */
export const storageProbe = (paths: readonly string[], posix: boolean): string | undefined =>
  posix ? storageCommand(paths) : undefined;

/** Which profilers the machine has, and whether perf is open to the run's user. */
const POSIX_PROFILER_PROBE = `printf 'profilers:'; for t in perf valgrind gprof py-spy xctrace sample; do command -v $t >/dev/null 2>&1 && printf ' %s' $t; done; echo; echo "perf_event_paranoid=$(cat /proc/sys/kernel/perf_event_paranoid 2>/dev/null || echo n/a)"`;

/** The probe, or on a shell that is not POSIX one that parses there and finds nothing. */
export const profilerProbe = (posix: boolean): string =>
  posix ? POSIX_PROFILER_PROBE : 'echo profilers:& echo perf_event_paranoid=n/a';

/**
 * Why a bench host cannot be reached from this machine's shell, or undefined when it can:
 * the copy pipeline, the quoting and the environment assignments are all POSIX shell.
 */
export function remoteBenchRefusal(posix: boolean, host: RemoteHost): string | undefined {
  if (posix) return undefined;
  return `${describeHost(host)}: a bench host needs a POSIX shell on this machine (Linux, macOS or WSL), and this shell is not one`;
}

/** Where the workspace lives on the host, under its home folder: one per workspace. */
export const remoteDir = (workspace: string): string =>
  `symphony-bench/${createHash('sha256').update(workspace).digest('hex').slice(0, 12)}`;

/** Run `script` in the host's shell. ssh never stops to ask: no key, no run. */
const onHost = (host: RemoteHost, script: string): string =>
  host.kind === 'ssh'
    ? `ssh -o BatchMode=yes -o ConnectTimeout=10 -- ${shellQuote(host.name)} ${shellQuote(script)}`
    : `gh codespace ssh -c ${shellQuote(host.name)} -- ${shellQuote(script)}`;

/**
 * How a benchmark is kept apart from the host's other work.
 * - pinned: one benchmark at a time on the host, on its last physical core with that core's
 *   twin threads left idle, without address randomization where the host allows it.
 * - reserved: pinned, and while each run plays (sudo, then restored however it ends) every
 *   other process is moved off that core and CPU boost is off, for steady clocks.
 */
export type Isolation = 'pinned' | 'reserved';

/** The benchmark's core: the last physical one; `twins` are all its threads ("7,15"). */
const PICK_CORE = `last=$(($(nproc) - 1)); twins=$(cat /sys/devices/system/cpu/cpu$last/topology/thread_siblings_list 2>/dev/null || echo $last); core=\${twins%%[,-]*}`;

const BOOST = '/sys/devices/system/cpu/cpufreq/boost';

/** What the host says about itself with each result: the numbers depend on it. */
const DESCRIBE_HOST = `${PICK_CORE}; echo "$(nproc) cores, load $(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo ?), governor $(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null || echo ?), boost $(cat ${BOOST} 2>/dev/null || echo ?), bench core $core (twins $twins)"`;

/** One benchmark at a time on the host, across every session that plays there. */
const LOCK = 'mkdir -p symphony-bench && exec 9>symphony-bench/.lock && flock 9';

/** Pin to the core; turn off address randomization only where the host allows it. */
const PIN = `pin=""; taskset -c "$core" true 2>/dev/null && pin="taskset -c $core"; norand=""; setarch "$(uname -m)" -R true 2>/dev/null && norand="setarch $(uname -m) -R"`;

/**
 * Move the host's own work (system services, the desktop session) off the twins and turn
 * boost off; restore both on any exit, a dropped connection included. `--runtime` settings
 * also end at the next reboot.
 */
const RESERVE = [
  `others=$(seq 0 $last | grep -vxF "$(echo "$twins" | tr , '\\n' | awk -F- '{ e = NF > 1 ? $2 : $1; for (c = $1; c <= e; c++) print c }')" | paste -s -d , -)`,
  `units="system.slice init.scope user@$(id -u).service"`,
  `allow() { for u in $units; do sudo -n systemctl set-property --runtime "$u" "AllowedCPUs=$1" || return 1; done; }`,
  `boost=$(cat ${BOOST} 2>/dev/null)`,
  `restore() { allow "" || echo "symphony: could not give core $core back to the host" >&2; [ -z "$boost" ] || echo "$boost" | sudo -n tee ${BOOST} >/dev/null || echo "symphony: could not restore boost" >&2; }`,
  `trap restore EXIT; trap 'exit 129' HUP INT TERM`,
  `allow "$others" || { echo "symphony: reserving core $core needs passwordless sudo and systemd" >&2; exit 1; }`,
  `[ -z "$boost" ] || echo 0 | sudo -n tee ${BOOST} >/dev/null`,
].join('; ');

/**
 * Keeps, from the NUL-separated paths read on stdin, those that still exist: git lists a
 * tracked file deleted from the working tree, and tar stops on a path it cannot read.
 */
const KEEP_EXISTING = shellQuote(
  `for f; do if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\\0' "$f"; fi; done`,
);

/**
 * Copy the workspace as it is now (tracked and new files, not ignored ones) into a fresh
 * folder on the host; prints how the host is set up (cores, load, clocks), as the last line.
 * It fails, with the reason, unless the whole copy arrived: the archive is built here before
 * anything is sent (so a git or tar failure here is seen), and the host unpacks it beside the
 * folder and swaps it in only when tar succeeded, once no benchmark is playing there.
 */
export function syncCommand(host: RemoteHost, dir: string): string {
  const incoming = shellQuote(`${dir}.incoming`);
  const unpack = [
    LOCK,
    `rm -rf ${incoming} && mkdir -p ${incoming} && tar -xf - -C ${incoming} || exit 1`,
    `rm -rf ${shellQuote(dir)} && mv ${incoming} ${shellQuote(dir)} || exit 1`,
    DESCRIBE_HOST,
  ].join('; ');
  return [
    `listed=$(mktemp) && list=$(mktemp) && archive=$(mktemp) || exit 1`,
    `trap 'rm -f "$listed" "$list" "$archive"' EXIT`,
    `git ls-files -z -co --exclude-standard > "$listed" && xargs -0 sh -c ${KEEP_EXISTING} sh < "$listed" > "$list" && COPYFILE_DISABLE=1 tar --null -T "$list" -cf "$archive" && ${onHost(host, unpack)} < "$archive"`,
  ].join('; ');
}

/** Every remote a push could name starts with one of these. */
const REMOTE_PREFIXES = ['https://', 'http://', 'ssh://', 'git@', 'git://', 'file://'];
/** No git can reach it: a push rewritten to it fails before any network. */
const NO_PUSH_URL = 'symphony-no-push://blocked/';

/** The variables set for a benchmark that must not push, as name and value. */
function noPushSettings(): ReadonlyArray<readonly [string, string]> {
  const config = [
    ['credential.helper', ''],
    ...REMOTE_PREFIXES.map((prefix) => [`url.${NO_PUSH_URL}.pushInsteadOf`, prefix]),
  ] as const;
  return [
    ['GIT_CONFIG_NOSYSTEM', '1'],
    ['GIT_TERMINAL_PROMPT', '0'],
    ['GH_CONFIG_DIR', '/nonexistent/symphony-no-gh'],
    ['GIT_CONFIG_COUNT', String(config.length)],
    ...config.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${i}`, key] as const,
      [`GIT_CONFIG_VALUE_${i}`, value] as const,
    ]),
  ];
}

/**
 * The environment a benchmark plays in on a host, which is there only to measure: no
 * credentials (tokens, ssh agent, the gh login, a codespace's credential helper), and
 * every git push rewritten to a URL that cannot be reached.
 */
export function noPushEnv(): string {
  return [
    'env',
    ...CREDENTIAL_VARS.map((name) => `-u ${name}`),
    ...noPushSettings().map(([name, value]) => `${name}=${shellQuote(value)}`),
  ].join(' ');
}

/**
 * The same environment for a process on this machine: `base` without credentials, no push.
 * Names are compared in upper case: on Windows a `git_config_count` would shadow the setting.
 */
export function noPushEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const settings = noPushSettings();
  const setNames = new Set(settings.map(([name]) => name));
  const kept = Object.entries(base).filter(
    ([name]) => !isCredentialVar(name) && !setNames.has(name.toUpperCase()),
  );
  return {
    ...Object.fromEntries(kept),
    ...Object.fromEntries(settings),
  };
}

/**
 * Where the kernel can forbid it (Linux's setpriv), a process that can never gain privileges:
 * sudo and setuid programs stop working below it, whatever the command spells, and passwordless
 * sudo included. Elsewhere `$nopriv` stays empty and the command runs as it is.
 */
const FORBID_PRIVILEGE_GAIN = `nopriv=""; setpriv --no-new-privs true 2>/dev/null && nopriv="setpriv --no-new-privs"`;

/** The command, run where it cannot gain privileges (see FORBID_PRIVILEGE_GAIN). */
export function withoutPrivilegeGain(command: string, posix: boolean): string {
  if (!posix) return command;
  return `${FORBID_PRIVILEGE_GAIN}; $nopriv sh -c ${shellQuote(command)}`;
}

/** Build the code in the copied workspace, untimed, under the same limits as a run. */
export function buildCommandOn(
  host: RemoteHost,
  dir: string,
  run: RemoteRun & { readonly build: string },
): string {
  return onHost(
    host,
    `cd ${shellQuote(dir)} || exit 1; ${noPushEnv()} ${timeLimit(run)} sh -c ${shellQuote(run.build)}`,
  );
}

/** One run of the benchmark on a host. */
export interface RemoteRun {
  readonly command: string;
  readonly isolation: Isolation;
  /**
   * Also enforced on the host: a dropped connection sends no hang-up there, so without it a
   * run that never ends would keep the core reserved.
   */
  readonly timeoutMs: number;
  /** For a command an AI planned: it cannot gain privileges, sudo included. */
  readonly withoutPrivilegeGain?: boolean;
}

/** Seconds a stopped run gets to end before it is killed. */
const KILL_AFTER_S = 5;

const timeLimit = (run: RemoteRun): string =>
  `timeout -k ${KILL_AFTER_S} ${Math.ceil(run.timeoutMs / 1000)}`;

/**
 * Run the command in the copied workspace (not a git repository), kept apart as `isolation`
 * says, timed on the host, keeping its exit code, with nothing that could push (noPushEnv).
 */
export function runCommandOn(host: RemoteHost, dir: string, run: RemoteRun): string {
  const setUp = [
    LOCK,
    PICK_CORE,
    PIN,
    ...(run.withoutPrivilegeGain ? [FORBID_PRIVILEGE_GAIN] : []),
    ...(run.isolation === 'reserved' ? [RESERVE] : []),
  ];
  const timed = `cd ${shellQuote(dir)} || exit 1; start=$(date +%s%N); ${noPushEnv()} $pin $norand $nopriv ${timeLimit(run)} sh -c ${shellQuote(run.command)}; status=$?; end=$(date +%s%N); echo; echo ${ELAPSED_MARK}$((end - start)); exit $status`;
  return onHost(host, [...setUp, timed].join('; '));
}

/** The run's own output and its remote wall-clock time; no time if the mark is missing. */
export function remoteElapsed(raw: string): {
  readonly raw: string;
  readonly elapsedMs?: number;
} {
  const mark = ELAPSED_LINE.exec(raw);
  if (!mark) return { raw };
  const rest = `${raw.slice(0, mark.index).trimEnd()}\n${raw.slice(mark.index + mark[0].length).trim()}`;
  return { raw: rest.trim(), elapsedMs: Number(mark[1]) / 1e6 };
}
