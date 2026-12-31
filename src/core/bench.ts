/**
 * Benchmark arithmetic: pick the measured number out of a run's output and sum up
 * the repeated runs. Pure, so the runtime's bench.run and the tests agree on it.
 */

export interface BenchSummary {
  /** The median sample: one slow or fast outlier does not move it. */
  readonly value: number;
  readonly values: readonly number[];
  /**
   * The middle half of the runs, (q3 - q1) / median: 0.05 means they differ by 5% of the
   * median. Like the median, one outlier does not move it.
   */
  readonly spread: number;
  /** (max - min) / median: every run, outliers included, for the record. */
  readonly range: number;
}

/** A spread worse than any real one: the runs vary around a median of zero. */
const NO_MEDIAN_SPREAD = 1;

const NUMBER = /-?\d+(?:\.(\d+))?(?:e([-+]?\d+))?/i;

/** A number as a benchmark printed it. */
export interface Reading {
  readonly value: number;
  /** Its last printed digit: 0.001 for "0.250", 10 for "1.5e2". Smaller changes cannot show. */
  readonly resolution: number;
}

/** The resolution a wall-clock sample is kept at (milliseconds, one decimal). */
export const WALL_CLOCK_RESOLUTION = 0.1;

/**
 * Commands that would act with more rights than the run's, or on another machine or GitHub by
 * themselves: the engine alone reaches the benchmark host, and nothing runs as root. This is
 * an early, friendly refusal of what an AI wrote, not a boundary: whatever it misses still
 * runs without credentials (noPushEnv). A program counts wherever it is named: after a space,
 * tab, quote, `$(`, backtick or slash (`env sudo`, `/usr/bin/sudo`, `xargs sudo`).
 */
export const PRIVILEGED_COMMAND =
  '(^|[^A-Za-z0-9_.-])(sudo|doas|su|pkexec|ssh|scp|rsync|gh|curl|wget|nc|ncat|git[^;&|]* push)($|[^A-Za-z0-9_.=-])';

/**
 * The number `pattern` finds in `output`, from its last match (a benchmark prints its
 * result last): the first capture group if it has one, else the whole match.
 */
export function metricFrom(output: string, pattern: string): number | undefined {
  return readingFrom(output, pattern)?.value;
}

/** metricFrom, with how finely the number was printed. */
export function readingFrom(output: string, pattern: string): Reading | undefined {
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'g');
  } catch (e) {
    throw new Error(`metric is not a valid regular expression: ${(e as Error).message}`, {
      cause: e,
    });
  }
  const last = [...output.matchAll(re)].at(-1);
  const text = last?.[1] ?? last?.[0];
  const number = text?.match(NUMBER);
  if (!number) return undefined;
  const decimals = number[1]?.length ?? 0;
  const exponent = Number(number[2] ?? 0);
  return {
    value: Number(number[0]),
    resolution: Number(`1e${exponent - decimals}`),
  };
}

/** Printed by GNU time (Linux) after a run: its peak memory, in KB. */
export const PEAK_MEMORY_MARK = '__SYMPHONY_PEAK_KB=';
/** Printed after measuring the files a build and the program leave on disk, in KB. */
export const STORAGE_MARK = '__SYMPHONY_STORAGE_KB=';

const GNU_PEAK = new RegExp(`^${PEAK_MEMORY_MARK}(\\d+)[ \\t]*\\n?`, 'm');
/** GNU time names a failed command; the run's own output already says how it failed. */
const GNU_EXIT = /^Command exited with non-zero status \d+\n?/m;
/** BSD time -l (macOS): a times line, then one counter per line; the peak is in bytes. */
const BSD_REPORT =
  /^\s*[\d.]+ real\s+[\d.]+ user\s+[\d.]+ sys\n(?:[ \t]*\d+[ \t]+[a-z][a-z ]*(?:\n|$))+/m;
const BSD_PEAK = /(\d+)[ \t]+maximum resident set size/;
const STORAGE_LINE = new RegExp(`^${STORAGE_MARK}(\\d+)[ \\t]*\\n?`, 'm');

export interface Measured {
  /** The run's own output, without what the measuring printed. */
  readonly raw: string;
  readonly peakKb?: number;
}

/** A run's peak memory from what GNU or BSD time printed, taken out of its output. */
export function peakMemoryFrom(raw: string): Measured {
  const gnu = GNU_PEAK.exec(raw);
  if (gnu)
    return {
      raw: raw.replace(GNU_PEAK, '').replace(GNU_EXIT, '').trim(),
      peakKb: Number(gnu[1]),
    };
  const bsd = BSD_REPORT.exec(raw);
  const bytes = bsd && BSD_PEAK.exec(bsd[0]);
  if (!bytes) return { raw };
  return {
    raw: raw.replace(BSD_REPORT, '').trim(),
    peakKb: Math.round(Number(bytes[1]) / 1024),
  };
}

/** The on-disk size measured after the runs, in KB, or undefined when it was not printed. */
export function storageFrom(raw: string): number | undefined {
  const line = STORAGE_LINE.exec(raw);
  return line ? Number(line[1]) : undefined;
}

/** The value at share `p` of sorted samples, interpolated between neighbours. */
const quantile = (sorted: readonly number[], p: number): number => {
  const at = (sorted.length - 1) * p;
  const below = sorted[Math.floor(at)]!;
  const above = sorted[Math.ceil(at)]!;
  return below + (above - below) * (at - Math.floor(at));
};

/** `width` as a share of `middle`; any width around a zero middle is as bad as it gets. */
const relative = (width: number, middle: number): number =>
  middle === 0 ? (width === 0 ? 0 : NO_MEDIAN_SPREAD) : round(width / Math.abs(middle), 4);

const round = (n: number, places: number): number => Number(n.toFixed(places));

export function summarize(samples: readonly number[]): BenchSummary {
  if (samples.length === 0) throw new Error('summarize needs at least one sample');
  const sorted = samples.toSorted((a, b) => a - b);
  const value = quantile(sorted, 0.5);
  return {
    value,
    values: [...samples],
    spread: relative(quantile(sorted, 0.75) - quantile(sorted, 0.25), value),
    range: relative(sorted.at(-1)! - sorted[0]!, value),
  };
}
