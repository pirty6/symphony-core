import { describe, expect, it } from 'vitest';
import { metricFrom, summarize } from './bench.js';

describe('metricFrom', () => {
  it('reads the capture group of the last match: the final result, not a warm-up line', () => {
    const output = 'frame: 20.5 ms (warm-up)\nframe: 16.25 ms\ndone';
    expect(metricFrom(output, 'frame: ([\\d.]+) ms')).toBe(16.25);
  });

  it('reads the number inside the whole match when the pattern has no group', () => {
    expect(metricFrom('throughput 1200 ops/s', '\\d+ ops/s')).toBe(1200);
  });

  it('is undefined when the benchmark did not print the metric', () => {
    expect(metricFrom('crashed before measuring', 'frame: ([\\d.]+)')).toBeUndefined();
  });

  it('names a broken pattern instead of measuring nothing', () => {
    expect(() => metricFrom('x', 'frame: (')).toThrow(/not a valid regular expression/);
  });
});

describe('summarize', () => {
  it('takes the median, so one outlier does not move the result', () => {
    expect(summarize([10, 11, 50, 9, 10]).value).toBe(10);
  });

  it('averages the two middle samples of an even count', () => {
    expect(summarize([10, 12, 14, 16]).value).toBe(13);
  });

  it('reports the spread relative to the median', () => {
    expect(summarize([9, 10, 11]).spread).toBe(0.2);
  });

  it('keeps the samples in the order they ran', () => {
    expect(summarize([3, 1, 2]).values).toEqual([3, 1, 2]);
  });

  it('calls varying samples around a zero median as noisy as it gets', () => {
    expect(summarize([-1, 0, 1]).spread).toBe(1);
  });

  it('needs a sample', () => {
    expect(() => summarize([])).toThrow(/at least one sample/);
  });
});
