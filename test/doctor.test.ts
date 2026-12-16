import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDoctor } from '../src/doctor.js';

const URL = 'https://example.com/';

describe('doctor', () => {
  const workspaces: string[] = [];

  afterEach(async () => {
    await Promise.all(workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function workspace(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-doctor-'));
    workspaces.push(dir);
    return dir;
  }

  async function writeConfig(dir: string, overrides: Record<string, unknown> = {}): Promise<string> {
    const configPath = path.join(dir, '.pulse.json');
    await writeFile(
      configPath,
      JSON.stringify({
        preset: 'mobile',
        runs: 3,
        strict: false,
        retries: 1,
        timeoutMs: 120_000,
        urls: [URL],
        report: { outDir: path.join(dir, '.pulse') },
        ...overrides,
      }),
      'utf8',
    );
    return configPath;
  }

  it('fails when the config is missing', async () => {
    const dir = await workspace();
    const result = await runDoctor({
      configPath: path.join(dir, '.pulse.json'),
      skipNetwork: true,
    });

    expect(result.ok).toBe(false);
    const config = result.checks.find((check) => check.name === 'config');
    expect(config?.status).toBe('fail');
    expect(config?.detail).toContain('No config found');
  });

  it('passes config and report checks and always reports the Chrome check', async () => {
    const dir = await workspace();
    const configPath = await writeConfig(dir);

    const result = await runDoctor({ configPath, skipNetwork: true });

    expect(result.checks.find((check) => check.name === 'config')?.status).toBe('pass');
    expect(result.checks.find((check) => check.name === 'report')?.status).toBe('pass');

    // Chrome may be absent in CI; the check must be present but need not pass.
    const chrome = result.checks.find((check) => check.name === 'chrome');
    expect(chrome).toBeDefined();
    expect(['pass', 'warn', 'fail']).toContain(chrome?.status);

    // Whether the sandbox is available depends on the machine; it is reported
    // as a warning, never a failure.
    const sandbox = result.checks.find((check) => check.name === 'chrome sandbox');
    expect(sandbox).toBeDefined();
    expect(['pass', 'warn']).toContain(sandbox?.status);

    // No baseline is a warning, not a failure.
    const baseline = result.checks.find((check) => check.name === 'baseline');
    expect(baseline?.status).toBe('warn');
  });

  it('surfaces a Chrome warning without failing the whole doctor run', async () => {
    const dir = await workspace();
    const configPath = await writeConfig(dir);

    const result = await runDoctor({
      configPath,
      skipNetwork: true,
      checkChrome: async () => ({
        ok: true,
        detail: 'CHROME_PATH points to a Windows chrome.exe',
        warning: true,
      }),
    });

    const chrome = result.checks.find((check) => check.name === 'chrome');
    expect(chrome?.status).toBe('warn');
    expect(chrome?.detail).toContain('Windows chrome.exe');
    expect(result.ok).toBe(true);
  });

  it('reads a version 1 baseline through the migration path', async () => {
    const dir = await workspace();
    const configPath = await writeConfig(dir);
    const baselinePath = path.join(dir, '.pulse/baseline.json');
    await mkdir(path.dirname(baselinePath), { recursive: true });
    await writeFile(
      baselinePath,
      JSON.stringify({
        version: 1,
        results: {
          [URL]: {
            url: URL,
            preset: 'mobile',
            runs: 3,
            capturedAt: '2026-11-02T00:00:00.000Z',
            metrics: { lcp: 1500 },
          },
        },
      }),
      'utf8',
    );

    const result = await runDoctor({ configPath, baselinePath, skipNetwork: true });

    const baseline = result.checks.find((check) => check.name === 'baseline');
    expect(baseline?.status).toBe('pass');
    expect(baseline?.detail).toContain('version 1');
    expect(baseline?.detail).toContain('migrated');

    const target = result.checks.find((check) => check.name === `baseline mobile ${URL}`);
    expect(target?.status).toBe('pass');
  });

  it('fails an incompatible baseline entry instead of comparing it', async () => {
    const dir = await workspace();
    const configPath = await writeConfig(dir);
    const baselinePath = path.join(dir, '.pulse/baseline.json');
    await mkdir(path.dirname(baselinePath), { recursive: true });
    await writeFile(
      baselinePath,
      JSON.stringify({
        version: 2,
        results: {
          [`mobile::${URL}`]: {
            url: URL,
            preset: 'mobile',
            runs: 1,
            capturedAt: '2026-11-02T00:00:00.000Z',
            metrics: { lcp: 1500 },
          },
        },
      }),
      'utf8',
    );

    const result = await runDoctor({ configPath, baselinePath, skipNetwork: true });

    const target = result.checks.find((check) => check.name === `baseline mobile ${URL}`);
    expect(target?.status).toBe('fail');
    expect(target?.detail).toContain('1 run');
    expect(result.ok).toBe(false);
  });

  it('checks an API baseline by method and run count', async () => {
    const dir = await workspace();
    const apiUrl = 'https://api.example.com/items';
    const configPath = await writeConfig(dir, {
      api: [{ url: apiUrl, runs: 2 }],
    });
    const baselinePath = path.join(dir, '.pulse/baseline.json');
    await mkdir(path.dirname(baselinePath), { recursive: true });
    await writeFile(
      baselinePath,
      JSON.stringify({
        version: 3,
        results: {},
        apiResults: {
          [`api::GET::${apiUrl}`]: {
            url: apiUrl,
            method: 'GET',
            runs: 2,
            capturedAt: '2026-11-02T00:00:00.000Z',
            metrics: { ttfb: 100, duration: 200, bytes: 1024, status: 200 },
          },
        },
      }),
      'utf8',
    );

    const matched = await runDoctor({ configPath, baselinePath, skipNetwork: true });
    const pass = matched.checks.find((check) => check.name === `baseline api GET ${apiUrl}`);
    expect(pass?.status).toBe('pass');
    expect(matched.checks.find((check) => check.name === 'baseline')?.detail).toContain('1 API');
  });

  it('fails an API baseline with a different run count', async () => {
    const dir = await workspace();
    const apiUrl = 'https://api.example.com/items';
    const configPath = await writeConfig(dir, {
      api: [{ url: apiUrl, runs: 3 }],
    });
    const baselinePath = path.join(dir, '.pulse/baseline.json');
    await mkdir(path.dirname(baselinePath), { recursive: true });
    await writeFile(
      baselinePath,
      JSON.stringify({
        version: 3,
        results: {},
        apiResults: {
          [`api::GET::${apiUrl}`]: {
            url: apiUrl,
            method: 'GET',
            runs: 2,
            capturedAt: '2026-11-02T00:00:00.000Z',
            metrics: { ttfb: 100, duration: 200, bytes: 1024, status: 200 },
          },
        },
      }),
      'utf8',
    );

    const result = await runDoctor({ configPath, baselinePath, skipNetwork: true });
    const target = result.checks.find((check) => check.name === `baseline api GET ${apiUrl}`);
    expect(target?.status).toBe('fail');
    expect(target?.detail).toContain('2 runs');
    expect(result.ok).toBe(false);
  });

  it('checks probe and action baselines, and counts action entries in the baseline total', async () => {
    const dir = await workspace();
    const configPath = await writeConfig(dir, {
      probe: [{ name: 'shell', command: 'echo', runs: 2 }],
      actions: [{ kind: 'command', name: 'build', command: 'echo', runs: 1 }],
    });
    const baselinePath = path.join(dir, '.pulse/baseline.json');
    await mkdir(path.dirname(baselinePath), { recursive: true });
    await writeFile(
      baselinePath,
      JSON.stringify({
        version: 3,
        results: {},
        apiResults: {},
        probeResults: {
          'probe::shell': {
            name: 'shell',
            runs: 5,
            capturedAt: '2026-11-02T00:00:00.000Z',
            metrics: {
              windowVisible: 0,
              viewLoading: 0,
              domReady: 0,
              revealed: 400,
              loadComplete: 0,
              loadingToReveal: 0,
            },
          },
        },
        actionResults: {
          'action::build': {
            name: 'build',
            label: 'build',
            kind: 'command',
            runs: 1,
            capturedAt: '2026-11-02T00:00:00.000Z',
            metrics: { duration: 100 },
          },
        },
      }),
      'utf8',
    );

    const result = await runDoctor({ configPath, baselinePath, skipNetwork: true });

    const probe = result.checks.find((check) => check.name === 'baseline probe shell');
    expect(probe?.status).toBe('fail');
    expect(probe?.detail).toContain('5 runs');
    const action = result.checks.find((check) => check.name === 'baseline action build');
    expect(action?.status).toBe('pass');
    const baselineCheck = result.checks.find((check) => check.name === 'baseline');
    expect(baselineCheck?.detail).toContain('2 entries');
    expect(baselineCheck?.detail).toContain('1 action');
  });

  it('fails a baseline captured with a different Lighthouse major', async () => {
    const dir = await workspace();
    const configPath = await writeConfig(dir);
    const baselinePath = path.join(dir, '.pulse/baseline.json');
    await mkdir(path.dirname(baselinePath), { recursive: true });
    await writeFile(
      baselinePath,
      JSON.stringify({
        version: 2,
        results: {
          [`mobile::${URL}`]: {
            url: URL,
            preset: 'mobile',
            runs: 3,
            capturedAt: '2026-11-02T00:00:00.000Z',
            lighthouseVersion: '1.0.0',
            metrics: { lcp: 1500 },
          },
        },
      }),
      'utf8',
    );

    const result = await runDoctor({ configPath, baselinePath, skipNetwork: true });

    const target = result.checks.find((check) => check.name === `baseline mobile ${URL}`);
    expect(target?.status).toBe('fail');
    expect(target?.detail).toContain('Lighthouse 1.0.0');
    expect(target?.detail).toContain('ignored');
    expect(result.ok).toBe(false);
  });

  it('checks every page URL and reports them in config order', async () => {
    const dir = await workspace();
    const urls = ['https://one.example.com/', 'https://two.example.com/', 'https://three.example.com/'];
    const configPath = await writeConfig(dir, { urls });
    const seen: string[] = [];

    const result = await runDoctor({
      configPath,
      checkChrome: async () => ({ ok: true, detail: 'stub chrome' }),
      checkUrl: async (url) => {
        seen.push(url);
        return { ok: true, detail: '200 OK' };
      },
    });

    expect([...seen].sort()).toEqual([...urls].sort());
    const checked = result.checks.filter((check) => check.name.startsWith('url '));
    expect(checked.map((check) => check.name)).toEqual(urls.map((url) => `url ${url}`));
    expect(checked.every((check) => check.status === 'pass')).toBe(true);
    expect(checked.every((check) => check.detail === '200 OK')).toBe(true);
  });

  it('checks every API target after the page checks, in config order', async () => {
    const dir = await workspace();
    const apiUrls = [
      'https://api.example.com/one',
      'https://api.example.com/two',
      'https://api.example.com/three',
    ];
    const configPath = await writeConfig(dir, {
      urls: [URL],
      api: apiUrls.map((url) => ({ url, runs: 2 })),
    });
    const seenPages: string[] = [];
    const seenApis: string[] = [];

    const result = await runDoctor({
      configPath,
      checkChrome: async () => ({ ok: true, detail: 'stub chrome' }),
      checkUrl: async (url) => {
        seenPages.push(url);
        return { ok: true, detail: '200 OK' };
      },
      checkApi: async (target) => {
        seenApis.push(target.url);
        return { ok: false, detail: '503 Service Unavailable' };
      },
    });

    expect(seenPages).toEqual([URL]);
    expect([...seenApis].sort()).toEqual([...apiUrls].sort());

    const networkChecks = result.checks
      .filter((check) => check.name.startsWith('url ') || check.name.startsWith('api '))
      .map((check) => check.name);
    expect(networkChecks).toEqual([`url ${URL}`, ...apiUrls.map((url) => `api GET ${url}`)]);
    expect(result.checks.find((check) => check.name === `api GET ${apiUrls[0]}`)?.status).toBe('fail');
  });

  it('overlaps independent network checks instead of running them one by one', async () => {
    const dir = await workspace();
    const urls = [
      'https://one.example.com/',
      'https://two.example.com/',
      'https://three.example.com/',
      'https://four.example.com/',
    ];
    const configPath = await writeConfig(dir, { urls });
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    const begin = Date.now();
    await runDoctor({
      configPath,
      checkChrome: async () => ({ ok: true, detail: 'stub chrome' }),
      checkUrl: async (url) => {
        started.push(url);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active -= 1;
        return { ok: true, detail: '200 OK' };
      },
    });
    const elapsed = Date.now() - begin;

    expect(started).toHaveLength(urls.length);
    expect([...started].sort()).toEqual([...urls].sort());
    expect(maxActive).toBeGreaterThan(1);
    // Four sequential 100ms checks would need at least 400ms.
    expect(elapsed).toBeLessThan(urls.length * 100);
  });
});
