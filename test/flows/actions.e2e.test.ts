import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BaselineFile, PulseConfig } from '../../src/types.js';
import { chromeAvailable, passingConfig, readReport, runCli, useFixture, writeConfig } from './helpers.js';

const enabled = process.env.PULSE_E2E === '1';
const chrome = chromeAvailable();

describe.skipIf(!enabled || !chrome)('user flow: consumer-defined ui action', () => {
  const flow = useFixture();

  function uiConfig(origin: string, durationMax = 30_000): PulseConfig {
    return passingConfig(`${origin}/interactive`, {
      urls: [],
      runs: 2,
      actions: [
        {
          name: 'filter-products',
          label: 'Filter products',
          kind: 'ui',
          url: `${origin}/interactive`,
          runs: 2,
          timeoutMs: 60_000,
          steps: [
            { action: 'click', selector: '#filter-btn', metric: 'filterApplied' },
            { action: 'waitForText', text: '12 results', metric: 'resultsVisible' },
          ],
          budgets: {
            duration: { max: durationMax, severity: 'error' },
            filterApplied: { max: 30_000 },
            resultsVisible: { max: 30_000 },
          },
        },
      ],
    });
  }

  it('runs the steps, seeds a baseline and compares the next run against it', async () => {
    const dir = await flow.workspace();
    await writeConfig(dir, uiConfig(new URL(flow.site.url).origin));

    const seed = await runCli(['audit', '--update-baseline'], { cwd: dir });
    expect(seed.stdout, seed.stderr).toContain('Filter products');
    expect(seed.code, seed.stderr).toBe(0);

    const seeded = await readReport(dir);
    expect(seeded.actionResults).toHaveLength(1);
    const entry = seeded.actionResults?.[0];
    expect(entry?.name).toBe('filter-products');
    expect(entry?.kind).toBe('ui');
    expect(entry?.result.metrics.duration).toBeGreaterThan(0);
    expect(entry?.result.metrics.resultsVisible).toBeGreaterThanOrEqual(0);
    expect(entry?.result.presentMetrics).toContain('filterApplied');
    expect(entry?.result.samples).toHaveLength(2);
    expect(seeded.failed).toBe(0);

    const baseline = JSON.parse(
      await readFile(path.join(dir, '.pulse', 'baseline.json'), 'utf8'),
    ) as BaselineFile;
    expect(baseline.actionResults?.['action::filter-products']?.name).toBe('filter-products');

    const again = await runCli(['audit'], { cwd: dir });
    expect(again.code, again.stderr).toBe(0);
    const compared = await readReport(dir);
    expect(compared.actionResults?.[0]?.baseline?.name).toBe('filter-products');
    expect(compared.failed).toBe(0);
  });

  it('fails the run when an action budget is impossible', async () => {
    const dir = await flow.workspace();
    await writeConfig(dir, uiConfig(new URL(flow.site.url).origin, 1));

    const run = await runCli(['audit', '--runs', '1'], { cwd: dir });
    expect(run.code, run.stderr).toBe(1);

    const report = await readReport(dir);
    expect(report.failed).toBeGreaterThan(0);
    const duration = report.actionResults?.[0]?.checks.find((check) => check.metric === 'duration');
    expect(duration?.status).toBe('fail');
  });
});
