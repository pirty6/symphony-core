/**
 * Benchmark arithmetic: pick the measured number out of a run's output and sum up
 * the repeated runs. Pure, so the runtime's bench.run and the tests agree on it.
 */

export interface BenchSummary {
  /** The median sample: one slow or fast outlier does not move it. */
  readonly value: number;
  readonly values: readonly number[];
  /** (max - min) / median: 0.05 means the runs differ by 5% of the median. */
  readonly spread: number;
}

/** A spread worse than any real one: the runs vary around a median of zero. */
const NO_MEDIAN_SPREAD = 1;

const NUMBER = /-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/i;

/**
 * The number `pattern` finds in `output`, from its last match (a benchmark prints its
 * result last): the first capture group if it has one, else the whole match.
 */
export function metricFrom(output: string, pattern: string): number | undefined {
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
  const number = text?.match(NUMBER)?.[0];
  return number === undefined ? undefined : Number(number);
}

const median = (sorted: readonly number[]): number => {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const round = (n: number, places: number): number => Number(n.toFixed(places));

export function summarize(samples: readonly number[]): BenchSummary {
  if (samples.length === 0) throw new Error('summarize needs at least one sample');
  const sorted = samples.toSorted((a, b) => a - b);
  const value = median(sorted);
  const range = sorted.at(-1)! - sorted[0]!;
  const spread = value === 0 ? (range === 0 ? 0 : NO_MEDIAN_SPREAD) : range / Math.abs(value);
  return { value, values: [...samples], spread: round(spread, 4) };
}
