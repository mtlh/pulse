import { describe, expect, it } from 'vitest';
import { auditMetrics } from '../src/metrics.js';
import type { Check } from '../src/types.js';
import {
  actionSpreadParts,
  actionSpreadRows,
  apiSpreadParts,
  apiSpreadRows,
  probeSpreadParts,
  probeSpreadRows,
  spreadParts,
  spreadRows,
} from '../src/reporters/spread.js';

const check = (metric: string, label = metric): Check => ({
  metric,
  label,
  value: 0,
  formatted: '0',
  format: 'ms',
  status: 'pass',
  severity: 'error',
  reason: 'within budget',
});

describe('spread rows', () => {
  it('page spreads come from the audit samples and skip flat metrics', () => {
    const rows = spreadRows({
      url: 'https://example.com/',
      audit: {
        url: 'https://example.com/',
        preset: 'mobile',
        runs: 2,
        capturedAt: '',
        heaviest: [],
        violations: [],
        metrics: auditMetrics({ lcp: 150 }),
        samples: [auditMetrics({ lcp: 100 }), auditMetrics({ lcp: 200 })],
      },
      checks: [check('lcp', 'LCP'), check('cls', 'CLS')],
    } as never);
    expect(rows.map((row) => row.check.metric)).toEqual(['lcp']);
    expect(rows[0].stat).toMatchObject({ min: 100, max: 200 });
  });

  it('returns no rows with fewer than two samples for every kind', () => {
    expect(
      apiSpreadRows({
        url: 'https://example.com/',
        method: 'GET',
        result: {
          url: 'https://example.com/',
          method: 'GET',
          runs: 1,
          capturedAt: '',
          metrics: { ttfb: 1, duration: 1, bytes: 1, status: 200 },
          samples: [{ ttfb: 1, duration: 1, bytes: 1, status: 200 }],
        },
        checks: [check('ttfb')],
      } as never),
    ).toEqual([]);
    expect(
      probeSpreadRows({
        name: 'p',
        result: {
          name: 'p',
          runs: 1,
          capturedAt: '',
          metrics: {
            windowVisible: 0,
            viewLoading: 0,
            domReady: 0,
            revealed: 5,
            loadComplete: 0,
            loadingToReveal: 0,
          },
          samples: [{ revealed: 5 }],
        },
        checks: [check('revealed')],
      } as never),
    ).toEqual([]);
    expect(
      actionSpreadRows({
        name: 'a',
        label: 'a',
        kind: 'command',
        result: {
          name: 'a',
          label: 'a',
          kind: 'command',
          runs: 1,
          capturedAt: '',
          metrics: { duration: 5 },
          samples: [{ duration: 5 }],
        },
        checks: [check('duration')],
      } as never),
    ).toEqual([]);
  });

  it('probe spreads ignore runs where the metric was absent (no fake zeros)', () => {
    const rows = probeSpreadRows({
      name: 'p',
      result: {
        name: 'p',
        runs: 3,
        capturedAt: '',
        metrics: {
          windowVisible: 0,
          viewLoading: 0,
          domReady: 0,
          revealed: 150,
          loadComplete: 0,
          loadingToReveal: 0,
        },
        samples: [{ revealed: 100 }, {}, { revealed: 200 }],
        presentMetrics: ['revealed'],
      },
      checks: [check('revealed')],
    } as never);
    expect(rows).toHaveLength(1);
    expect(rows[0].stat).toMatchObject({ min: 100, max: 200 });
    expect(
      probeSpreadParts({
        name: 'p',
        result: {
          name: 'p',
          runs: 3,
          capturedAt: '',
          metrics: {
            windowVisible: 0,
            viewLoading: 0,
            domReady: 0,
            revealed: 150,
            loadComplete: 0,
            loadingToReveal: 0,
          },
          samples: [{ revealed: 100 }, {}, { revealed: 200 }],
          presentMetrics: ['revealed'],
        },
        checks: [check('revealed', 'Revealed')],
      } as never),
    ).toEqual(['Revealed 100–200ms']);
  });

  it('api and action spreads use their registry/bag keys only', () => {
    const apiRows = apiSpreadRows({
      url: 'https://example.com/',
      method: 'GET',
      result: {
        url: 'https://example.com/',
        method: 'GET',
        runs: 2,
        capturedAt: '',
        metrics: { ttfb: 15, duration: 20, bytes: 0, status: 200 },
        samples: [
          { ttfb: 10, duration: 20, bytes: 0, status: 200 },
          { ttfb: 20, duration: 20, bytes: 0, status: 200 },
        ],
      },
      checks: [check('ttfb'), check('status')],
    } as never);
    expect(apiRows.map((row) => row.check.metric)).toEqual(['ttfb']);
    expect(
      apiSpreadParts({
        url: 'https://example.com/',
        method: 'GET',
        result: {
          url: 'https://example.com/',
          method: 'GET',
          runs: 2,
          capturedAt: '',
          metrics: { ttfb: 15, duration: 20, bytes: 0, status: 200 },
          samples: [
            { ttfb: 10, duration: 20, bytes: 0, status: 200 },
            { ttfb: 20, duration: 20, bytes: 0, status: 200 },
          ],
        },
        checks: [check('ttfb', 'TTFB')],
      } as never),
    ).toEqual(['TTFB 10–20ms']);

    const actionRows = actionSpreadRows({
      name: 'a',
      label: 'a',
      kind: 'ui',
      result: {
        name: 'a',
        label: 'a',
        kind: 'ui',
        runs: 3,
        capturedAt: '',
        metrics: { duration: 10 },
        samples: [{ duration: 5 }, { other: 1 }, { duration: 15 }],
      },
      checks: [check('duration')],
    } as never);
    expect(actionRows).toHaveLength(1);
    expect(actionRows[0].stat).toMatchObject({ min: 5, max: 15 });
    expect(
      actionSpreadParts({
        name: 'a',
        label: 'a',
        kind: 'ui',
        result: {
          name: 'a',
          label: 'a',
          kind: 'ui',
          runs: 1,
          capturedAt: '',
          metrics: {},
          samples: [{ duration: 5 }],
        },
        checks: [check('duration')],
      } as never),
    ).toEqual([]);
    expect(spreadParts({ url: 'https://example.com/', audit: { samples: [] }, checks: [] } as never)).toEqual(
      [],
    );
  });
});
