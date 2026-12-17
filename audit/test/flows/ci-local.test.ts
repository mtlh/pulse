import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BaselineFile, PulseConfig } from '../../src/types.js';
import { startFixture, type FixtureSite } from './fixture.js';
import { makeWorkspace, readJson, readReport, removeWorkspace, runCli, writeConfig } from './helpers.js';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return port;
}

const CANONICAL_API = 'https://api.pulse.invalid/api/bytes';

function apiOnlyConfig(url = CANONICAL_API): PulseConfig {
  return {
    preset: 'mobile',
    runs: 1,
    strict: false,
    retries: 0,
    timeoutMs: 30_000,
    urls: [],
    budgets: {},
    api: [
      {
        url,
        method: 'GET',
        runs: 1,
        expectStatus: [200],
        budgets: {
          ttfb: { max: 10_000, regression: 50 },
          duration: { max: 10_000, regression: 50 },
          bytes: { max: 100_000, regression: 50 },
        },
      },
    ],
    apiBudgets: {},
    report: { outDir: '.pulse' },
  };
}

describe('user flow: local CI flags (--base-url, --require-baseline, --start/--wait-for)', () => {
  let site: FixtureSite;
  const workspaces: string[] = [];

  beforeAll(async () => {
    site = await startFixture();
  }, 60_000);

  afterAll(async () => {
    await site.close();
    await Promise.all(workspaces.splice(0).map(removeWorkspace));
  });

  it('fetches APIs from --base-url while keeping the canonical URL as the baseline key', async () => {
    const dir = await makeWorkspace('pulse-base-url-');
    workspaces.push(dir);
    await writeConfig(dir, apiOnlyConfig());
    const origin = new URL(site.url).origin;

    const seeded = await runCli(['audit', '--base-url', origin, '--update-baseline'], { cwd: dir });
    expect(seeded.code).toBe(0);

    const baseline = await readJson<BaselineFile>(path.join(dir, '.pulse/baseline.json'));
    expect(Object.keys(baseline.apiResults ?? {})).toEqual([`api::GET::${CANONICAL_API}`]);
    const seededReport = await readReport(dir);
    expect(seededReport.apiResults?.[0]?.url).toBe(CANONICAL_API);
    expect(seededReport.apiResults?.[0]?.result.url).toBe(CANONICAL_API);

    // Seed check passes with the baseline present; deleting it must fail fast.
    const required = await runCli(['audit', '--base-url', origin, '--require-baseline'], { cwd: dir });
    expect(required.code).toBe(0);
    const report = await readReport(dir);
    expect(report.apiResults?.[0]?.baseline).not.toBeNull();
    expect(typeof report.apiResults?.[0]?.checks.find((check) => check.metric === 'duration')?.delta).toBe(
      'number',
    );

    const mismatched = await runCli(['audit', '--base-url', origin, '--require-baseline', '--runs', '2'], {
      cwd: dir,
    });
    expect(mismatched.code).toBe(2);
    expect(mismatched.stderr).toContain('Missing or unusable baseline');
    expect(mismatched.stderr).toContain('config expects GET, 2');
  }, 60_000);

  it('fails --require-baseline loudly before auditing when no baseline exists', async () => {
    const dir = await makeWorkspace('pulse-require-baseline-');
    workspaces.push(dir);
    await writeConfig(dir, apiOnlyConfig());

    const missing = await runCli(['audit', '--require-baseline'], { cwd: dir });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('Missing or unusable baseline');
    expect(missing.stderr).toContain(`api::GET::${CANONICAL_API}`);
    expect(existsSync(path.join(dir, '.pulse/report.json'))).toBe(false);

    const combined = await runCli(['audit', '--require-baseline', '--update-baseline'], { cwd: dir });
    expect(combined.code).toBe(2);
    expect(combined.stderr).toContain('--require-baseline cannot be combined with --update-baseline');
  }, 30_000);

  it('starts a server with --start, waits with --wait-for, audits it and stops it afterwards', async () => {
    const dir = await makeWorkspace('pulse-start-');
    workspaces.push(dir);
    const port = await freePort();
    await writeFile(
      path.join(dir, 'server.mjs'),
      `import { createServer } from 'node:http';
const port = Number(process.argv[2]);
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end('{"ok":true}');
});
server.listen(port, '127.0.0.1');
`,
      'utf8',
    );
    await writeConfig(dir, apiOnlyConfig());
    const origin = `http://127.0.0.1:${port}`;

    const result = await runCli(
      [
        'audit',
        '--base-url',
        origin,
        '--start',
        `node server.mjs ${port}`,
        '--wait-for',
        `${origin}/api/bytes`,
        '--update-baseline',
      ],
      { cwd: dir },
    );
    expect(result.code).toBe(0);
    const baseline = await readJson<BaselineFile>(path.join(dir, '.pulse/baseline.json'));
    expect(Object.keys(baseline.apiResults ?? {})).toEqual([`api::GET::${CANONICAL_API}`]);
    expect((await readReport(dir)).apiResults?.[0]?.url).toBe(CANONICAL_API);

    // The started server is stopped before the CLI exits.
    await expect(fetch(`${origin}/api/bytes`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();

    const noWait = await runCli(['audit', '--start', 'node server.mjs 1'], { cwd: dir });
    expect(noWait.code).toBe(2);
    expect(noWait.stderr).toContain('--start requires --wait-for');
  }, 60_000);

  it('rejects malformed --base-url values before doing any work', async () => {
    const dir = await makeWorkspace('pulse-base-url-invalid-');
    workspaces.push(dir);
    await writeConfig(dir, apiOnlyConfig());

    const result = await runCli(['audit', '--base-url', 'http://127.0.0.1:4173/app'], { cwd: dir });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--base-url must be a bare origin');
  }, 30_000);
});
