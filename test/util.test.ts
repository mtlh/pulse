import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorMessage, isEnoent } from '../src/util/errors.js';
import { readJsonFile, readTextIfPresent, writeJsonFile } from '../src/util/files.js';
import {
  assertPositiveRuns,
  finiteNumber,
  isNonNegativeFinite,
  isPositiveInteger,
} from '../src/util/guards.js';
import { medianPresent, medianRepresentative, presentMetricKeys, presentValues } from '../src/util/median.js';
import { parseMetricBag } from '../src/util/metric-bag.js';
import { sameOrigin, sumRequestBytes } from '../src/util/requests.js';
import { withRetries } from '../src/util/retry.js';
import { plural, truncate } from '../src/util/text.js';
import { parseBytes, parseCount, parseDuration, parsePercent, parseScore } from '../src/util/units.js';

describe('guards', () => {
  it('finiteNumber keeps only finite numbers', () => {
    expect(finiteNumber(3)).toBe(3);
    expect(finiteNumber(Number.NaN)).toBeUndefined();
    expect(finiteNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(finiteNumber('3')).toBeUndefined();
    expect(finiteNumber(undefined)).toBeUndefined();
  });

  it('isNonNegativeFinite and isPositiveInteger spell the metric/runs contracts', () => {
    expect(isNonNegativeFinite(0)).toBe(true);
    expect(isNonNegativeFinite(-1)).toBe(false);
    expect(isPositiveInteger(2)).toBe(true);
    expect(isPositiveInteger(0)).toBe(false);
    expect(isPositiveInteger(1.5)).toBe(false);
    expect(isPositiveInteger('2')).toBe(false);
  });

  it('assertPositiveRuns throws the shared message, with or without a label', () => {
    expect(() => {
      assertPositiveRuns(0, 'probe');
    }).toThrow('probe runs must be a positive integer, received 0');
    expect(() => {
      assertPositiveRuns(undefined, '');
    }).toThrow('runs must be a positive integer, received undefined');
    expect(() => {
      assertPositiveRuns(3, 'API');
    }).not.toThrow();
  });
});

describe('median helpers', () => {
  it('medianRepresentative picks the upper median, not the averaged median', () => {
    const samples = [{ v: 10 }, { v: 40 }, { v: 20 }, { v: 30 }];
    // Sorted [10,20,30,40]: floor(4/2) = index 2 -> 30 (median() would say 25).
    expect(medianRepresentative(samples, (s) => s.v)).toEqual({ v: 30 });
  });

  it('presentValues / medianPresent drop absent values instead of counting 0', () => {
    const samples: { a?: number; b?: number }[] = [{ a: 100 }, {}, { a: 300 }];
    expect(presentValues(samples, (s) => s.a)).toEqual([100, 300]);
    expect(medianPresent(samples, (s) => s.a)).toBe(200);
    expect(medianPresent(samples, (s) => s.b)).toBeUndefined();
  });

  it('presentMetricKeys keeps registry order with keys, first-seen order without', () => {
    const samples = [{ b: 1 }, { a: 2, b: 3 }];
    expect(presentMetricKeys(samples, ['a', 'b', 'c'])).toEqual(['a', 'b']);
    expect(presentMetricKeys(samples)).toEqual(['b', 'a']);
  });
});

describe('withRetries', () => {
  it('retries with a 0-based attempt and returns the first success', async () => {
    const attempts: number[] = [];
    const value = await withRetries(
      async (attempt) => {
        attempts.push(attempt);
        if (attempt < 2) throw new Error('flaky');
        return 'ok';
      },
      { retries: 3, describe: (error) => `failed: ${errorMessage(error)}` },
    );
    expect(value).toBe('ok');
    expect(attempts).toEqual([0, 1, 2]);
  });

  it('wraps the last error with the caller message after exhausting attempts', async () => {
    await expect(
      withRetries(
        async () => {
          throw new Error('boom');
        },
        { retries: 1, describe: (error, attempts) => `after ${attempts}: ${errorMessage(error)}` },
      ),
    ).rejects.toThrow('after 2: boom');
  });

  it('reraises unwrapped when asked, and rejects invalid retry counts', async () => {
    const fatal = new Error('fatal');
    await expect(
      withRetries(
        async () => {
          throw fatal;
        },
        { retries: 5, reraise: () => true, describe: () => 'wrapped' },
      ),
    ).rejects.toBe(fatal);
    await expect(withRetries(async () => 1, { retries: Number.NaN, describe: () => 'x' })).rejects.toThrow(
      'retries must be a non-negative integer',
    );
  });
});

describe('unit parsers', () => {
  it('parseDuration reads ms/s/m suffixes and passes numbers through', () => {
    expect(parseDuration(250)).toBe(250);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('2.5s')).toBe(2500);
    expect(parseDuration('1m')).toBe(60_000);
    expect(parseDuration('250')).toBe(250);
  });

  it('parseBytes reads binary suffixes', () => {
    expect(parseBytes('1kb')).toBe(1024);
    expect(parseBytes('1.5mb')).toBe(1.5 * 1024 ** 2);
    expect(parseBytes('512b')).toBe(512);
    expect(parseBytes(512)).toBe(512);
  });

  it('parsePercent/parseScore/parseCount read plain and suffixed numbers', () => {
    expect(parsePercent('10%')).toBe(10);
    expect(parsePercent('10')).toBe(10);
    expect(parseScore('0.05')).toBe(0.05);
    expect(parseCount('42')).toBe(42);
  });

  it('unparseable input is returned untouched so schema errors stay readable', () => {
    expect(parseDuration('soon')).toBe('soon');
    expect(parseBytes('lots')).toBe('lots');
    expect(parsePercent('ten')).toBe('ten');
    expect(parseScore(undefined)).toBeUndefined();
    expect(parseBytes(null)).toBeNull();
  });
});

describe('metric bag parsing', () => {
  it('reads flat and nested bags, keeping only finite non-negative entries', () => {
    expect(parseMetricBag('{"a":1,"b":"x","c":-2,"d":null}')).toEqual({ a: 1 });
    expect(parseMetricBag('{"metrics":{"a":2}}')).toEqual({ a: 2 });
  });

  it('restricts to known keys and can require at least one usable metric', () => {
    expect(parseMetricBag('{"a":1,"z":9}', { keys: ['a'] })).toEqual({ a: 1 });
    expect(parseMetricBag('{"z":9}', { keys: ['a'], requireAny: true })).toBeUndefined();
    expect(parseMetricBag('{"a":1}', { requireAny: true })).toEqual({ a: 1 });
  });

  it('returns undefined for non-JSON and non-object text', () => {
    expect(parseMetricBag('not json')).toBeUndefined();
    expect(parseMetricBag('[1,2]')).toBeUndefined();
    expect(parseMetricBag('"text"')).toBeUndefined();
  });
});

describe('errors, requests and text', () => {
  it('errorMessage handles Errors, strings and null', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(undefined)).toBe('undefined');
  });

  it('isEnoent recognises ENOENT-coded errors only', () => {
    expect(isEnoent(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(true);
    expect(isEnoent(new Error('x'))).toBe(false);
    expect(isEnoent('ENOENT')).toBe(false);
  });

  it('sameOrigin compares origins and tolerates unparseable URLs', () => {
    expect(sameOrigin('https://a.example/x', 'https://a.example/y')).toBe(true);
    expect(sameOrigin('https://b.example/x', 'https://a.example/y')).toBe(false);
    expect(sameOrigin('not a url', 'https://a.example/')).toBe(true);
  });

  it('sumRequestBytes totals finite sizes and counts NaN as 0 instead of poisoning the sum', () => {
    const requests = [
      { bytes: 100, resourceType: 'Script' },
      { bytes: Number.NaN, resourceType: 'Script' },
      { bytes: 50, resourceType: 'Image' },
    ];
    expect(sumRequestBytes(requests)).toBe(150);
    expect(sumRequestBytes(requests, 'script')).toBe(100);
  });

  it('plural and truncate spell counts and cuts the one way', () => {
    expect(plural(1, 'run')).toBe('1 run');
    expect(plural(3, 'run')).toBe('3 runs');
    expect(plural(2, 'entry', 'entries')).toBe('2 entries');
    expect(truncate('short', 10)).toBe('short');
    expect(truncate('a very long string', 8)).toBe('a very…');
  });
});

describe('file helpers', () => {
  it('writeJsonFile creates parents, ends with a newline, and reads back', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-util-'));
    try {
      const file = path.join(dir, 'nested', 'value.json');
      await writeJsonFile(file, { a: 1 });
      expect(await readFile(file, 'utf8')).toBe('{\n  "a": 1\n}\n');
      expect(await readJsonFile(file)).toEqual({ a: 1 });
      expect(await readTextIfPresent(file)).toContain('"a"');
      expect(await readTextIfPresent(path.join(dir, 'missing.txt'))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
