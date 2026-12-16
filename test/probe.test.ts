import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareProbeResult, compareResult } from '../src/compare.js';
import {
  diagnoseProbe,
  metricsFromMarks,
  parseJsonMetrics,
  parseJsonlMarks,
  pickMedianProbeSample,
  runProbeAudit,
} from '../src/probe.js';
import { resolveProbeTargets } from '../src/config.js';
import type { AuditResult, ProbeResult, ResolvedProbeTarget } from '../src/types.js';
import { auditMetrics } from '../src/metrics.js';
import { tmpdir } from 'node:os';

const TRACE = { prefix: 'OLANTIS-TRACE ', format: 'jsonl' as const };

function olantisTrace(spawnAt: number): string {
  const timeOrigin = spawnAt + 40;
  const line = (event: string, ms: number) =>
    `OLANTIS-TRACE ${JSON.stringify({ event, ms, at: timeOrigin + ms, timeOrigin })}`;
  return [
    line('main:module-loaded', 5),
    line('app:ready', 90),
    line('shell:window-created', 150),
    line('window:shown', 300),
    line('view:did-start-loading', 255),
    line('view:dom-ready', 460),
    line('view:revealed', 570),
    line('view:did-finish-load', 740),
  ].join('\n');
}

describe('probe trace parsing', () => {
  it('parses prefixed JSONL marks (Olantis-style)', () => {
    const marks = parseJsonlMarks(olantisTrace(1_000_000), TRACE);
    expect(marks.map((mark) => mark.event)).toContain('view:revealed');
    expect(marks[0]?.epochMs).toBe(1_000_045);
  });

  it('maps marks to spawn-relative probe metrics and derives loading-to-reveal', () => {
    const spawnAt = 1_000_000;
    const marks = parseJsonlMarks(olantisTrace(spawnAt), TRACE);
    const metrics = metricsFromMarks(marks, spawnAt, TRACE);

    expect(metrics.windowVisible).toBe(340);
    expect(metrics.viewLoading).toBe(295);
    expect(metrics.domReady).toBe(500);
    expect(metrics.revealed).toBe(610);
    expect(metrics.loadComplete).toBe(780);
    expect(metrics.loadingToReveal).toBe(315);
  });

  it('honours a custom marks mapping', () => {
    const text = [JSON.stringify({ event: 'win', ms: 10 }), JSON.stringify({ event: 'show', ms: 110 })].join(
      '\n',
    );
    const marks = parseJsonlMarks(text, { format: 'jsonl' });
    const metrics = metricsFromMarks(marks, 0, {
      format: 'jsonl',
      marks: { windowVisible: 'win', revealed: 'show' },
    });

    // No epoch/timeOrigin: relative to the earliest mark.
    expect(metrics.windowVisible).toBe(0);
    expect(metrics.revealed).toBe(100);
  });

  it('parses a flat JSON metrics object', () => {
    expect(parseJsonMetrics('{"revealed":570,"loadComplete":740}')).toEqual({
      revealed: 570,
      loadComplete: 740,
    });
    expect(parseJsonMetrics('{"metrics":{"windowVisible":300}}')).toEqual({ windowVisible: 300 });
    expect(parseJsonMetrics('not json')).toBeUndefined();
  });

  it('medians each metric over the values that were present', () => {
    expect(
      pickMedianProbeSample([{ revealed: 500 }, { revealed: 700, loadComplete: 900 }, {}]),
    ).toMatchObject({ revealed: 600, loadComplete: 900 });
  });
});

describe('probe diagnosis', () => {
  it('names the single-instance lock when only startup marks appear', () => {
    const diagnosis = diagnoseProbe({
      marksSeen: ['main:module-loaded'],
      present: [],
      exitCodes: [0],
      traceFound: true,
    });
    expect(diagnosis).toContain('single-instance lock');
    expect(diagnosis).toContain('main:module-loaded');
  });

  it('explains completely empty traces', () => {
    const diagnosis = diagnoseProbe({
      marksSeen: [],
      present: [],
      exitCodes: [1],
      traceFound: false,
    });
    expect(diagnosis).toContain('no trace marks');
  });

  it('names a non-zero exit even when marks were measured', () => {
    const diagnosis = diagnoseProbe({
      marksSeen: ['window:shown', 'view:revealed'],
      present: ['windowVisible', 'revealed'],
      exitCodes: [0, 1],
      traceFound: true,
    });
    expect(diagnosis).toContain('exited non-zero (1)');
  });

  it('stays silent when the only non-zero-looking exit was our own kill (null code)', () => {
    expect(
      diagnoseProbe({
        marksSeen: ['window:shown'],
        present: ['windowVisible'],
        exitCodes: [null, null],
        traceFound: true,
      }),
    ).toBeUndefined();
  });

  it('is silent when data was measured', () => {
    expect(
      diagnoseProbe({
        marksSeen: ['window:shown'],
        present: ['windowVisible'],
        exitCodes: [0],
        traceFound: true,
      }),
    ).toBeUndefined();
  });
});

function probeResult(overrides: Partial<ProbeResult> = {}): ProbeResult {
  return {
    name: 'electron-shell',
    url: 'https://olantis.vercel.app',
    runs: 3,
    capturedAt: '2026-12-15T00:00:00.000Z',
    metrics: {
      windowVisible: 340,
      viewLoading: 295,
      domReady: 500,
      revealed: 610,
      loadComplete: 780,
      loadingToReveal: 315,
    },
    presentMetrics: [
      'windowVisible',
      'viewLoading',
      'domReady',
      'revealed',
      'loadComplete',
      'loadingToReveal',
    ],
    marksSeen: ['main:module-loaded', 'window:shown'],
    ...overrides,
  };
}

describe('compareProbeResult', () => {
  it('passes measured milestones inside their budgets', () => {
    const checks = compareProbeResult(probeResult(), null, {
      revealed: { max: 1000 },
      loadComplete: { max: 1500 },
    });
    expect(checks.find((check) => check.metric === 'revealed')?.status).toBe('pass');
    expect(checks.find((check) => check.metric === 'probeData')?.status).toBe('pass');
  });

  it('fails empty probe data with the diagnosis, even with no budgets', () => {
    const checks = compareProbeResult(
      probeResult({
        metrics: {
          windowVisible: 0,
          viewLoading: 0,
          domReady: 0,
          revealed: 0,
          loadComplete: 0,
          loadingToReveal: 0,
        },
        presentMetrics: [],
        diagnosis: 'only startup marks seen; single-instance lock',
      }),
      null,
      {},
    );
    const data = checks.find((check) => check.metric === 'probeData');
    expect(data?.status).toBe('fail');
    expect(data?.reason).toContain('single-instance lock');
  });

  it('fails a budgeted metric that was never measured instead of passing on zero', () => {
    const checks = compareProbeResult(probeResult({ presentMetrics: ['windowVisible'] }), null, {
      revealed: { max: 1000 },
    });
    const revealed = checks.find((check) => check.metric === 'revealed');
    expect(revealed?.status).toBe('fail');
    expect(revealed?.formatted).toBe('no data');
  });
});

describe('intended-page guard', () => {
  function auditResult(overrides: Partial<AuditResult> = {}): AuditResult {
    return {
      url: 'https://app.example.com/dashboard',
      finalUrl: 'https://app.example.com/login',
      mainDocumentStatus: 200,
      preset: 'mobile',
      runs: 1,
      capturedAt: '2026-12-15T00:00:00.000Z',
      metrics: auditMetrics({ lcp: 900 }),
      heaviest: [],
      violations: [],
      ...overrides,
    };
  }

  const config = {
    preset: 'mobile' as const,
    runs: 1,
    urls: ['https://app.example.com/dashboard'],
    budgets: { lcp: { max: 2500 } },
    report: { outDir: '.pulse' },
    expect: { finalPath: '/dashboard', textIncludes: 'Signed-in workspace' },
  };

  it('fails when a gated route redirected to sign-in, even though LCP is fine', () => {
    const checks = compareResult(
      auditResult({ contentMatched: false, documentTitle: 'Sign in' }),
      null,
      config,
    );
    const guard = checks.find((check) => check.metric === 'intendedPage');
    expect(guard?.status).toBe('fail');
    expect(guard?.reason).toContain('/dashboard');
    expect(guard?.reason).toContain('/login');
  });

  it('passes on the intended page', () => {
    const checks = compareResult(
      auditResult({
        finalUrl: 'https://app.example.com/dashboard',
        contentMatched: true,
      }),
      null,
      config,
    );
    expect(checks.find((check) => check.metric === 'intendedPage')?.status).toBe('pass');
  });

  it('fails when the content expectation was never checked', () => {
    const checks = compareResult(
      auditResult({ finalUrl: 'https://app.example.com/dashboard' }),
      null,
      config,
    );
    const guard = checks.find((check) => check.metric === 'intendedPage');
    expect(guard?.status).toBe('fail');
    expect(guard?.reason).toContain('was not checked');
  });

  it('emits no guard check without expectations', () => {
    const checks = compareResult(auditResult(), null, { ...config, expect: undefined });
    expect(checks.some((check) => check.metric === 'intendedPage')).toBe(false);
  });
});

describe('runProbeAudit with a fake trace-writing command', () => {
  const fakeScript = `
const fs = require('node:fs');
const file = process.env.PULSE_PROBE_TRACE_FILE;
const t0 = Date.now();
const marks = [
  ['main:module-loaded', 5],
  ['window:shown', 300],
  ['view:did-start-loading', 255],
  ['view:revealed', 570],
  ['view:did-finish-load', 740],
];
for (const [event, ms] of marks) {
  fs.appendFileSync(file, 'OLANTIS-TRACE ' + JSON.stringify({ event, ms, at: t0 + 40 + ms, timeOrigin: t0 + 40 }) + '\\n');
}
setTimeout(() => process.exit(0), 4000);
`;

  function target(command: string, args: string[]): ResolvedProbeTarget {
    return resolveProbeTargets({
      preset: 'mobile',
      runs: 3,
      strict: false,
      retries: 0,
      timeoutMs: 15_000,
      warmup: 'navigate',
      concurrency: 1,
      urls: [],
      budgets: {},
      probe: [
        {
          name: 'fake-electron',
          url: 'https://olantis.vercel.app',
          command,
          args,
          env: { FAKE_TRACE: '1' },
          runs: 3,
          timeoutMs: 15_000,
          freshProfile: true,
          trace: { format: 'jsonl', prefix: 'OLANTIS-TRACE ' },
          waitForMarks: ['view:did-finish-load'],
          budgets: { revealed: { max: 5000 } },
        },
      ],
      probeBudgets: {},
      report: { outDir: '.pulse' },
    })[0];
  }

  it('launches the command per run, kills it on completion, and medians the marks', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-probe-test-'));
    const scriptPath = path.join(dir, 'fake-electron.cjs');
    await writeFile(scriptPath, fakeScript, 'utf8');

    const result = await runProbeAudit(target(process.execPath, [scriptPath]));
    expect(result.runs).toBe(3);
    expect(result.samples).toHaveLength(3);
    expect(result.presentMetrics).toContain('revealed');
    // Marks are written 40ms after spawn in the fake, so revealed lands ~610ms.
    expect(result.metrics.revealed).toBeGreaterThan(550);
    expect(result.metrics.revealed).toBeLessThan(900);
    expect(result.metrics.loadComplete).toBeGreaterThan(result.metrics.revealed);
    expect(result.diagnosis).toBeUndefined();
  }, 60_000);

  it('reports a lock-style empty trace instead of inventing fast numbers', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-probe-test-'));
    const scriptPath = path.join(dir, 'locked.cjs');
    await writeFile(
      scriptPath,
      `const fs = require('node:fs');
fs.appendFileSync(process.env.PULSE_PROBE_TRACE_FILE, 'OLANTIS-TRACE ' + JSON.stringify({ event: 'main:module-loaded', ms: 5, at: Date.now(), timeOrigin: Date.now() }) + '\\n');
process.exit(0);
`,
      'utf8',
    );

    const locked = target(process.execPath, [scriptPath]);
    locked.runs = 2;
    const result = await runProbeAudit(locked);
    expect(result.presentMetrics).toEqual([]);
    expect(result.metrics.revealed).toBe(0);
    expect(result.diagnosis).toContain('single-instance lock');

    const checks = compareProbeResult(result, null, { revealed: { max: 5000 } });
    expect(checks.find((check) => check.metric === 'probeData')?.status).toBe('fail');
    expect(checks.find((check) => check.metric === 'revealed')?.status).toBe('fail');
  }, 60_000);
});
