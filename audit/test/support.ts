import { probeMetrics } from '../src/metrics.js';
import type { ActionReportEntry, AuditMetrics, Check, ProbeReportEntry } from '../src/types.js';

export function metrics(overrides: Partial<AuditMetrics> = {}): AuditMetrics {
  return {
    lcp: 1600,
    cls: 0.01,
    tbt: 50,
    fcp: 1200,
    ttfb: 300,
    js: 100_000,
    css: 20_000,
    fonts: 30_000,
    images: 200_000,
    total: 400_000,
    requests: 3,
    failedRequests: 0,
    thirdPartyBytes: 0,
    thirdPartyRequests: 0,
    longTasks: 0,
    thirdPartyMainThread: 0,
    consoleErrors: 0,
    violations: 2,
    ...overrides,
  };
}

export function check(overrides: Partial<Check>): Check {
  return {
    metric: 'lcp',
    label: 'LCP',
    value: 1545,
    formatted: '1.55s',
    format: 'ms',
    max: 2500,
    status: 'pass',
    severity: 'error',
    reason: 'within budget',
    ...overrides,
  };
}

export function probeEntry(): ProbeReportEntry {
  return {
    name: 'electron-shell',
    result: {
      name: 'electron-shell',
      runs: 3,
      capturedAt: '2026-11-02T00:00:00.000Z',
      metrics: probeMetrics({ revealed: 150 }),
      samples: [{ revealed: 100 }, {}, { revealed: 200 }],
      presentMetrics: ['revealed'],
    },
    baseline: null,
    checks: [check({ metric: 'revealed', label: 'revealed', value: 150, formatted: '150ms' })],
  };
}

export function actionEntry(): ActionReportEntry {
  return {
    name: 'build',
    label: 'build',
    kind: 'command',
    result: {
      name: 'build',
      label: 'build',
      kind: 'command',
      runs: 2,
      capturedAt: '2026-11-02T00:00:00.000Z',
      metrics: { duration: 150 },
      samples: [{ duration: 100 }, { duration: 200 }],
      presentMetrics: ['duration'],
    },
    baseline: null,
    checks: [check({ metric: 'duration', label: 'Duration', value: 150, formatted: '150ms' })],
  };
}
