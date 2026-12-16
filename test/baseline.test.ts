import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  apiBaselineKey,
  baselineEntryCount,
  baselineKey,
  comparableApiBaseline,
  comparableBaseline,
  comparableProbeBaseline,
  parseBaseline,
  probeBaselineKey,
  mergeBaseline,
  pruneBaseline,
  readBaseline,
} from '../src/baseline.js';
import { probeMetrics } from '../src/metrics.js';
import type { ApiResult, AuditMetrics, AuditResult, BaselineFile, ProbeResult } from '../src/types.js';

function metrics(overrides: Partial<AuditMetrics> = {}): AuditMetrics {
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

function result(overrides: Partial<AuditResult> = {}): AuditResult {
  return {
    url: 'https://example.com/',
    preset: 'mobile',
    runs: 3,
    capturedAt: '2026-11-02T00:00:00.000Z',
    lighthouseVersion: '12.6.0',
    metrics: metrics(),
    heaviest: [],
    violations: [],
    ...overrides,
  };
}

function probeResult(overrides: Partial<ProbeResult> = {}): ProbeResult {
  return {
    name: 'electron-shell',
    runs: 3,
    capturedAt: '2026-11-02T00:00:00.000Z',
    metrics: probeMetrics({ revealed: 500 }),
    presentMetrics: ['revealed'],
    ...overrides,
  };
}

function apiResult(overrides: Partial<ApiResult> = {}): ApiResult {
  return {
    url: 'https://api.example.com/items',
    method: 'GET',
    runs: 3,
    capturedAt: '2026-11-02T00:00:00.000Z',
    metrics: { ttfb: 120, duration: 300, bytes: 2048, status: 200 },
    ...overrides,
  };
}

async function withTempFile(
  name: string,
  contents: unknown,
  run: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-baseline-'));
  try {
    const path = join(dir, name);
    await writeFile(path, `${JSON.stringify(contents, null, 2)}\n`, 'utf8');
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('baseline', () => {
  it('migrates a v1 file to v3 keys using each result preset', async () => {
    const desktop = result({ preset: 'desktop' });
    const fallback = { ...result({ url: 'https://example.com/legacy' }), preset: undefined };

    const v1 = {
      version: 1,
      results: {
        'https://example.com/': desktop,
        'https://example.com/legacy': fallback,
      },
    };

    await withTempFile('baseline.json', v1, async (path) => {
      const file = await readBaseline(path);
      expect(file.version).toBe(3);
      expect(Object.keys(file.results).sort()).toEqual([
        baselineKey('desktop', 'https://example.com/'),
        baselineKey('mobile', 'https://example.com/legacy'),
      ]);
      expect(file.results[baselineKey('desktop', 'https://example.com/')].preset).toBe('desktop');
      expect(file.results[baselineKey('mobile', 'https://example.com/legacy')].url).toBe(
        'https://example.com/legacy',
      );
    });
  });

  it('rejects an unsupported baseline version', async () => {
    await withTempFile('baseline.json', { version: 4, results: {} }, async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(/Unsupported baseline format/);
    });
  });

  it('keeps mobile and desktop keys side by side after merge', () => {
    const file: BaselineFile = { version: 3, results: {} };
    const mobile = result({ preset: 'mobile' });
    const desktop = result({ preset: 'desktop' });

    const merged = mergeBaseline(file, [mobile, desktop]);

    expect(merged.version).toBe(3);
    expect(Object.keys(merged.results).sort()).toEqual([
      baselineKey('desktop', 'https://example.com/'),
      baselineKey('mobile', 'https://example.com/'),
    ]);
    expect(merged.results[baselineKey('mobile', 'https://example.com/')].preset).toBe('mobile');
    expect(merged.results[baselineKey('desktop', 'https://example.com/')].preset).toBe('desktop');
  });

  it('prunes to only the requested keys without mutating the input', () => {
    const mobileKey = baselineKey('mobile', 'https://example.com/');
    const desktopKey = baselineKey('desktop', 'https://example.com/');
    const file: BaselineFile = {
      version: 3,
      results: {
        [mobileKey]: result({ preset: 'mobile' }),
        [desktopKey]: result({ preset: 'desktop' }),
        [baselineKey('mobile', 'https://example.com/other')]: result({
          url: 'https://example.com/other',
        }),
      },
    };

    const pruned = pruneBaseline(file, new Set([mobileKey]));

    expect(Object.keys(pruned.results)).toEqual([mobileKey]);
    expect(pruned.results[mobileKey].preset).toBe('mobile');
    expect(Object.keys(file.results)).toHaveLength(3);
  });

  it('rejects a different preset or run count', () => {
    const baseline = result({ preset: 'mobile', runs: 3 });

    expect(comparableBaseline(baseline, result({ preset: 'desktop', runs: 3 }))).toBeNull();
    expect(comparableBaseline(baseline, result({ preset: 'mobile', runs: 5 }))).toBeNull();
  });

  it('accepts a different Lighthouse patch but rejects a different major', () => {
    const baseline = result({ lighthouseVersion: '12.6.0' });

    expect(comparableBaseline(baseline, result({ lighthouseVersion: '12.9.1' }))).toBe(baseline);
    expect(comparableBaseline(baseline, result({ lighthouseVersion: '13.0.0' }))).toBeNull();
    expect(comparableBaseline(baseline, result({ lighthouseVersion: '11.9.0' }))).toBeNull();
  });

  it('reads a v2 file as v3 with an empty API side', async () => {
    const v2 = {
      version: 2,
      results: { [baselineKey('mobile', 'https://example.com/')]: result() },
    };

    await withTempFile('baseline.json', v2, async (path) => {
      const file = await readBaseline(path);
      expect(file.version).toBe(3);
      expect(file.apiResults).toEqual({});
      expect(Object.keys(file.results)).toHaveLength(1);
    });
  });

  it('keeps API and UI entries side by side after merge', () => {
    const file: BaselineFile = { version: 3, results: {} };
    const api = apiResult();

    const merged = mergeBaseline(file, [result()], [api]);

    expect(merged.version).toBe(3);
    expect(merged.results[baselineKey('mobile', 'https://example.com/')]).toBeDefined();
    expect(merged.apiResults?.[apiBaselineKey('GET', api.url)]).toBe(api);
  });

  it('preserves API entries when a caller prunes only UI keys', () => {
    const apiKey = apiBaselineKey('GET', 'https://api.example.com/items');
    const file: BaselineFile = {
      version: 3,
      results: {},
      apiResults: { [apiKey]: apiResult() },
    };

    expect(pruneBaseline(file, new Set()).apiResults?.[apiKey]).toBeDefined();
    expect(pruneBaseline(file, new Set(), new Set()).apiResults).toBeUndefined();
  });

  it('rejects an API baseline with a different method or run count', () => {
    const baseline = apiResult({ method: 'GET', runs: 3 });

    expect(comparableApiBaseline(baseline, apiResult({ method: 'POST', runs: 3 }))).toBeNull();
    expect(comparableApiBaseline(baseline, apiResult({ method: 'GET', runs: 5 }))).toBeNull();
    expect(comparableApiBaseline(baseline, apiResult({ method: 'GET', runs: 3 }))).toBe(baseline);
  });
});

describe('baseline validation', () => {
  const key = baselineKey('mobile', 'https://example.com/');

  function file(entry: unknown, extra: Record<string, unknown> = {}): unknown {
    return { version: 3, results: { [key]: entry }, ...extra };
  }

  it('rejects a metric that is not a finite number', async () => {
    const entry = { ...result(), metrics: { ...metrics(), lcp: '1500' } };

    await withTempFile('baseline.json', file(entry), async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(/metrics\.lcp must be a finite number/);
    });
  });

  it('rejects a negative metric', async () => {
    const entry = { ...result(), metrics: { ...metrics(), lcp: -1 } };

    await withTempFile('baseline.json', file(entry), async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(/metrics\.lcp must not be negative/);
    });
  });

  it('rejects violations that are not an array', async () => {
    const entry = { ...result(), violations: null };

    await withTempFile('baseline.json', file(entry), async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(/violations must be an array/);
    });
  });

  it('rejects a violation node with a non-string selector', async () => {
    const entry = {
      ...result(),
      violations: [{ id: 'image-alt', title: 'Image alt', impact: 'serious', nodes: [{ selector: 42 }] }],
    };

    await withTempFile('baseline.json', file(entry), async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(
        /violations\[0\]\.nodes\[0\]\.selector must be a string/,
      );
    });
  });

  it('rejects an API metric that is not a number', async () => {
    const entry = { ...apiResult(), metrics: { ...apiResult().metrics, status: '200' } };

    await withTempFile(
      'baseline.json',
      { version: 3, results: {}, apiResults: { [apiBaselineKey('GET', entry.url)]: entry } },
      async (path) => {
        await expect(readBaseline(path)).rejects.toThrow(/metrics\.status must be a finite number/);
      },
    );
  });

  it('normalises missing legacy collections instead of trusting them', async () => {
    const legacy: Record<string, unknown> = { ...result() };
    delete legacy.violations;
    delete legacy.heaviest;

    await withTempFile('baseline.json', file(legacy), async (path) => {
      const read = await readBaseline(path);
      expect(read.results[key].violations).toEqual([]);
      expect(read.results[key].heaviest).toEqual([]);
    });
  });

  it('tolerates metric keys this version does not know', async () => {
    const entry = { ...result(), metrics: { ...metrics(), futureMetric: 12 } };

    await withTempFile('baseline.json', file(entry), async (path) => {
      const read = await readBaseline(path);
      expect(read.results[key].metrics.lcp).toBe(1600);
    });
  });

  it('rejects a lighthouseVersion that is not a string', async () => {
    const entry = { ...result(), lighthouseVersion: 42 };

    await withTempFile('baseline.json', file(entry), async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(/lighthouseVersion must be a string/);
    });
  });

  it('rejects heaviest when it is not an array', async () => {
    const entry = { ...result(), heaviest: 'nope' };

    await withTempFile('baseline.json', file(entry), async (path) => {
      await expect(readBaseline(path)).rejects.toThrow(/heaviest must be an array/);
    });
  });

  it('keeps the v1 url and runs fallbacks for entries that predate them', async () => {
    const legacy = { preset: 'mobile', metrics: { lcp: 1500 } };
    const legacyKey = baselineKey('mobile', 'https://example.com/legacy');

    await withTempFile(
      'baseline.json',
      { version: 1, results: { 'https://example.com/legacy': legacy } },
      async (path) => {
        const read = await readBaseline(path);
        const entry = read.results[legacyKey];

        expect(entry.url).toBe('https://example.com/legacy');
        expect(entry.runs).toBe(0);
        // A missing run count is never comparable, so the entry is ignored
        // rather than treated as a match for a 3-run audit.
        expect(comparableBaseline(entry, result({ runs: 3 }))).toBeNull();
      },
    );
  });

  it('round-trips probe entries through merge and prune, and rejects run-count changes', () => {
    const entry = probeResult();
    const file: BaselineFile = { version: 3, results: {}, apiResults: {} };

    const merged = mergeBaseline(file, [], [], [entry]);
    expect(merged.probeResults?.[probeBaselineKey('electron-shell')]).toEqual(entry);
    expect(pruneBaseline(merged, new Set(), new Set(), new Set()).probeResults).toBeUndefined();
    expect(comparableProbeBaseline(entry, probeResult())).toEqual(entry);
    expect(comparableProbeBaseline(entry, probeResult({ runs: 5 }))).toBeNull();
    expect(comparableProbeBaseline(entry, probeResult({ name: 'other' }))).toBeNull();
  });

  it('validates probe samples like action bags', () => {
    const bad = probeResult({ samples: [{ revealed: 'soon' }] } as unknown as Partial<ProbeResult>);
    expect(() =>
      parseBaseline(
        { version: 3, results: {}, probeResults: { 'probe::electron-shell': bad } },
        'baseline.json',
      ),
    ).toThrow(/samples\[0\]\.revealed must be a finite number/);
  });

  it('rejects a present-but-malformed section instead of silently emptying it', () => {
    expect(() => parseBaseline({ version: 3, results: {}, apiResults: 'nope' }, 'baseline.json')).toThrow(
      /apiResults must be an object/,
    );
    expect(() => parseBaseline({ version: 3, results: {}, actionResults: [] }, 'baseline.json')).toThrow(
      /actionResults must be an object/,
    );
  });

  it('baselineEntryCount sums every section, actions included', () => {
    const file: BaselineFile = {
      version: 3,
      results: { a: result() },
      apiResults: { b: apiResult() },
      probeResults: { c: probeResult() },
      actionResults: { d: { name: 'a', label: 'a', kind: 'command', runs: 1, capturedAt: '', metrics: {} } },
    };
    expect(baselineEntryCount(file)).toBe(4);
    expect(baselineEntryCount({ version: 3, results: {}, apiResults: {} })).toBe(0);
  });
});
