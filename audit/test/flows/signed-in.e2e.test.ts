import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BaselineFile, PulseConfig } from '../../src/types.js';
import {
  chromeAvailable,
  passingConfig,
  readJson,
  readReport,
  runCli,
  useFixture,
  writeConfig,
} from './helpers.js';

const enabled = process.env.PULSE_E2E === '1';
const chrome = chromeAvailable();

const FAKE_ELECTRON = `
const fs = require('node:fs');
const file = process.env.PULSE_PROBE_TRACE_FILE;
const t0 = Date.now();
const write = (event, ms) =>
  fs.appendFileSync(file, 'OLANTIS-TRACE ' + JSON.stringify({ event, ms, at: t0 + 40 + ms, timeOrigin: t0 + 40 }) + '\\n');
write('main:module-loaded', 5);
write('window:shown', 300);
write('view:did-start-loading', 255);
write('view:dom-ready', 460);
write('view:revealed', 570);
write('view:did-finish-load', 740);
setTimeout(() => process.exit(0), 4000);
`;

const LOCKED_ELECTRON = `
const fs = require('node:fs');
fs.appendFileSync(
  process.env.PULSE_PROBE_TRACE_FILE,
  'OLANTIS-TRACE ' + JSON.stringify({ event: 'main:module-loaded', ms: 5, at: Date.now(), timeOrigin: Date.now() }) + '\\n',
);
process.exit(0);
`;

function probeConfig(scriptPath: string, extra: Partial<PulseConfig> = {}): PulseConfig {
  return {
    preset: 'mobile',
    runs: 3,
    strict: false,
    retries: 0,
    timeoutMs: 30_000,
    urls: [],
    budgets: {},
    probe: [
      {
        name: 'fake-electron',
        url: 'https://olantis.vercel.app',
        command: process.execPath,
        args: [scriptPath],
        runs: 3,
        timeoutMs: 15_000,
        freshProfile: true,
        trace: { format: 'jsonl', prefix: 'OLANTIS-TRACE ' },
        waitForMarks: ['view:did-finish-load'],
        budgets: {
          windowVisible: { max: 5000 },
          revealed: { max: 5000 },
          loadComplete: { max: 5000 },
          loadingToReveal: { max: 5000 },
        },
      },
    ],
    probeBudgets: {},
    report: { outDir: '.pulse' },
    ...extra,
  };
}

describe.skipIf(!enabled || !chrome)('user flow: cookie-gated signed-in page', () => {
  const flow = useFixture();

  function dashboardConfig(origin: string): PulseConfig {
    return passingConfig(`${origin}/dashboard`, {
      urls: [
        {
          url: `${origin}/dashboard`,
          auth: { type: 'cookie', cookies: [{ name: 'pulse_demo', value: '${PULSE_DEMO_VALUE}' }] },
          expect: { finalPath: '/dashboard', textIncludes: 'Signed-in workspace' },
        },
      ],
    });
  }

  it('audits the signed-in dashboard with a cookie and passes the intended-page guard', async () => {
    const dir = await flow.workspace();
    const origin = new URL(flow.site.url).origin;
    await writeConfig(dir, dashboardConfig(origin));

    const result = await runCli(['audit', '--summary', 'summary.md'], {
      cwd: dir,
      env: { PULSE_DEMO_VALUE: '1' },
      timeout: 240_000,
    });
    expect(result.code).toBe(0);

    const report = await readReport(dir);
    const entry = report.results[0];
    expect(entry.audit.finalUrl).toContain('/dashboard');
    expect(entry.checks.find((check) => check.metric === 'intendedPage')?.status).toBe('pass');
    expect(report.failed).toBe(0);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('pulse_demo');
    expect(serialized).not.toContain('PULSE_DEMO_VALUE');

    const summary = await readFile(path.join(dir, 'summary.md'), 'utf8');
    expect(summary).toContain('Intended page');
  }, 240_000);

  it('fails loudly when the cookie is missing and the audit lands on sign-in', async () => {
    const dir = await flow.workspace();
    const origin = new URL(flow.site.url).origin;
    const config = dashboardConfig(origin);
    // No auth at all: the dashboard redirects to /login, which is fast and
    // clean-looking — the guard is what has to fail.
    (config.urls[0] as { auth?: unknown }).auth = undefined;
    await writeConfig(dir, config);

    const result = await runCli(['audit'], { cwd: dir, timeout: 240_000 });
    expect(result.code).toBe(1);

    const report = await readReport(dir);
    const guard = report.results[0]?.checks.find((check) => check.metric === 'intendedPage');
    expect(guard?.status).toBe('fail');
    expect(guard?.reason).toContain('/login');
    expect(report.failed).toBeGreaterThan(0);
  }, 240_000);
});

describe.skipIf(!enabled)('user flow: electron-style probe target', () => {
  const flow = useFixture();

  it('measures launch milestones, medians them and writes a probe baseline', async () => {
    const dir = await flow.workspace();
    const scriptPath = path.join(dir, 'fake-electron.cjs');
    await writeFile(scriptPath, FAKE_ELECTRON, 'utf8');
    await writeConfig(dir, probeConfig(scriptPath));

    const seeded = await runCli(['audit', '--update-baseline', '--summary', 'summary.md'], {
      cwd: dir,
      timeout: 120_000,
    });
    expect(seeded.code).toBe(0);
    expect(seeded.stderr).toContain('auditing probe fake-electron');

    const report = await readReport(dir);
    expect(report.results).toEqual([]);
    expect(report.probeResults).toHaveLength(1);
    expect(report.failed).toBe(0);

    const probe = (report.probeResults ?? [])[0];
    expect(probe.result.samples).toHaveLength(3);
    expect(probe.result.metrics.revealed).toBeGreaterThan(550);
    expect(probe.result.metrics.revealed).toBeLessThan(900);
    expect(probe.result.metrics.loadComplete).toBeGreaterThan(probe.result.metrics.revealed);
    expect(probe.checks.find((check) => check.metric === 'probeData')?.status).toBe('pass');

    const baseline = await readJson<BaselineFile>(path.join(dir, '.pulse/baseline.json'));
    expect(baseline.probeResults?.['probe::fake-electron']).toBeDefined();

    const html = await readFile(path.join(dir, '.pulse/report.html'), 'utf8');
    expect(html).toContain('Probes');
    expect(html).toContain('fake-electron');
    expect(html).toContain('→ window visible');

    const summary = await readFile(path.join(dir, 'summary.md'), 'utf8');
    expect(summary).toContain('## Probes');
    expect(summary).toContain('→ app revealed');

    const compared = await runCli(['audit'], { cwd: dir, timeout: 120_000 });
    expect(compared.code).toBe(0);
    expect((await readReport(dir)).probeResults?.[0]?.baseline).not.toBeNull();

    const shown = await runCli(['baseline', 'show'], { cwd: dir });
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain('fake-electron');
    expect(shown.stdout).toContain('revealed');
  }, 180_000);

  it('fails with a single-instance-lock diagnosis when the probe quits at startup', async () => {
    const dir = await flow.workspace();
    const scriptPath = path.join(dir, 'locked-electron.cjs');
    await writeFile(scriptPath, LOCKED_ELECTRON, 'utf8');

    const config = probeConfig(scriptPath);
    config.probe = config.probe?.map((target) => ({ ...target, name: 'locked-electron', runs: 2 }));
    config.runs = 2;
    await writeConfig(dir, config);

    const result = await runCli(['audit'], { cwd: dir, timeout: 120_000 });
    expect(result.code).toBe(1);

    const report = await readReport(dir);
    const probe = (report.probeResults ?? [])[0];
    expect(probe.result.diagnosis).toContain('single-instance lock');
    expect(probe.checks.find((check) => check.metric === 'probeData')?.status).toBe('fail');
    expect(probe.checks.find((check) => check.metric === 'revealed')?.status).toBe('fail');
    expect(report.failed).toBeGreaterThan(0);
  }, 180_000);
});
