import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { chromeAvailable, makeWorkspace, readReport, removeWorkspace, runCli } from './helpers.js';

const enabled = process.env.PULSE_E2E === '1';
const chrome = chromeAvailable();
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

describe.skipIf(!enabled || !chrome)('user flow: pulse audits its own CLI startup', () => {
  it('runs the actions-only self config and passes the startup budgets', async () => {
    const outDir = await makeWorkspace('pulse-self-audit-');
    try {
      const run = await runCli(['audit', '-c', path.join(repoRoot, '.pulse-self.json'), '--out', outDir], {
        cwd: repoRoot,
        env: { PULSE_CLI_BENCH_SAMPLES: '2' },
        timeout: 240_000,
      });
      expect(run.code, run.stderr).toBe(0);

      const report = await readReport(outDir, '.');
      expect(report.failed).toBe(0);
      expect(report.actionResults).toHaveLength(1);
      const metrics = report.actionResults?.[0]?.result.metrics ?? {};
      for (const metric of ['versionMs', 'helpMs', 'doctorMs', 'importMs', 'distBytes']) {
        expect(metrics[metric], metric).toBeGreaterThan(0);
      }
    } finally {
      await removeWorkspace(outDir);
    }
  });
});
