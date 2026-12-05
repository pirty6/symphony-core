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
 * Commands that would act with more rights than the run's, or on another machine by
 * themselves: the engine alone reaches the benchmark host, and nothing runs as root.
 */
export const PRIVILEGED_COMMAND = '(^|[;&|( ])(sudo|doas|su|pkexec|ssh|scp|rsync)( |$)';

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
  return { value: Number(number[0]), resolution: Number(`1e${exponent - decimals}`) };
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
