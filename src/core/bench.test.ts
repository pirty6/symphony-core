import { describe, expect, it } from 'vitest';
import { metricFrom, peakMemoryFrom, readingFrom, storageFrom, summarize } from './bench.js';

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

describe('readingFrom', () => {
  // The fibonacci trial: "%.3f" printed 0.000 once the code took nanoseconds.
  it('knows how finely the number was printed', () => {
    expect(readingFrom('elapsed_ms: 0.000', 'elapsed_ms: ([0-9.]+)')).toEqual({
      value: 0,
      resolution: 0.001,
    });
  });

  it('reads the resolution of a whole number as one', () => {
    expect(readingFrom('ops: 1200', 'ops: (\\d+)')?.resolution).toBe(1);
  });

  it('reads the resolution of scientific notation from its exponent', () => {
    expect(readingFrom('t=1.5e-6 s', 't=(\\S+) s')?.resolution).toBe(1e-7);
  });
});

describe('peakMemoryFrom', () => {
  // GNU time on the Tenstorrent machine: the failed-command line arrives before the output.
  it('reads the peak GNU time printed and takes its lines out', () => {
    expect(
      peakMemoryFrom('Command exited with non-zero status 3\nout\n__SYMPHONY_PEAK_KB=1864'),
    ).toEqual({
      raw: 'out',
      peakKb: 1864,
    });
  });

  // BSD time -l on macOS prints the peak in bytes, among its other counters.
  it('reads the peak BSD time printed, in bytes, and takes its report out', () => {
    const report = [
      'out',
      '        0.00 real         0.00 user         0.00 sys',
      '             1982464  maximum resident set size',
      '                   0  average shared memory size',
      '             1212728  peak memory footprint',
    ].join('\n');
    expect(peakMemoryFrom(report)).toEqual({ raw: 'out', peakKb: 1936 });
  });

  it('leaves output with no measure as it is', () => {
    expect(peakMemoryFrom('out')).toEqual({ raw: 'out' });
  });
});

describe('storageFrom', () => {
  it('reads the on-disk size measured after the runs', () => {
    expect(storageFrom('__SYMPHONY_STORAGE_KB=32')).toBe(32);
  });
});

describe('summarize', () => {
  it('takes the median, so one outlier does not move the result', () => {
    expect(summarize([10, 11, 50, 9, 10]).value).toBe(10);
  });

  it('averages the two middle samples of an even count', () => {
    expect(summarize([10, 12, 14, 16]).value).toBe(13);
  });

  it('reports the spread of the middle half of the runs relative to the median', () => {
    expect(summarize([8, 9, 10, 11, 12]).spread).toBe(0.2);
  });

  // Measured on a busy laptop (the fibonacci(40) trial): four steady runs and one slow one.
  it('does not let one outlier make a steady benchmark look noisy', () => {
    expect(summarize([231.247, 189.949, 188.387, 195.741, 183.204]).spread).toBe(0.0387);
  });

  // The same trial's first design: the runs themselves were all over the place.
  it('still calls runs that vary throughout noisy', () => {
    expect(summarize([361.96, 323.647, 204.699, 304.754, 485.195]).spread).toBe(0.1768);
  });

  it('keeps the full range, outliers included, for the record', () => {
    expect(summarize([231.247, 189.949, 188.387, 195.741, 183.204]).range).toBe(0.2529);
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
