import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { baselineKey } from '../../src/baseline.js';
import type { BaselineFile } from '../../src/types.js';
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
const CANONICAL = 'https://prod.pulse.invalid/';

describe.skipIf(!enabled || !chrome)('user flow: page audit with --base-url and --require-baseline', () => {
  const flow = useFixture();

  it('audits the local build under canonical URLs and catches a regression in it', async () => {
    const dir = await flow.workspace();
    const origin = new URL(flow.site.url).origin;
    const config = passingConfig(CANONICAL, {
      urls: [
        {
          url: CANONICAL,
          expect: { finalUrl: CANONICAL, status: 200 },
        },
      ],
      budgets: {
        ...passingConfig(CANONICAL).budgets,
        a11y: { maxViolations: 10, maxNew: 0 },
      },
    });
    await writeConfig(dir, config);

    const seeded = await runCli(['audit', '--base-url', origin, '--update-baseline'], { cwd: dir });
    expect(seeded.code).toBe(0);

    const baseline = await readJson<BaselineFile>(path.join(dir, '.pulse/baseline.json'));
    expect(Object.keys(baseline.results)).toEqual([baselineKey('mobile', CANONICAL)]);
    const seededReport = await readReport(dir);
    expect(seededReport.results[0]?.url).toBe(CANONICAL);
    expect(seededReport.results[0]?.audit.finalUrl).toBe(CANONICAL);
    expect(seededReport.results[0]?.checks.find((check) => check.metric === 'intendedPage')?.status).toBe(
      'pass',
    );

    // The baseline found under the canonical key gates a new violation on the
    // locally served build; a missing baseline fails before Chrome launches.
    flow.site.state.extraViolation = true;
    const missing = await runCli(
      ['audit', '--base-url', origin, '--require-baseline', '--baseline', 'missing.json'],
      {
        cwd: dir,
      },
    );
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('Missing or unusable baseline');

    const regressed = await runCli(['audit', '--base-url', origin, '--require-baseline'], { cwd: dir });
    expect(regressed.code).toBe(1);
    const report = await readReport(dir);
    expect(report.results[0]?.baseline).not.toBeNull();
    expect(report.results[0]?.checks.find((check) => check.metric === 'a11yNew')?.status).toBe('fail');
  });
});
