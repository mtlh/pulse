import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  medianActionMetrics,
  parseActionMetricBag,
  presentActionMetrics,
  runCommandAction,
  runCustomAction,
  runUiAction,
  type UiActionDeps,
} from '../src/actions.js';
import {
  actionBaselineKey,
  comparableActionBaseline,
  mergeBaseline,
  pruneBaseline,
  readBaseline,
  writeBaseline,
} from '../src/baseline.js';
import { compareActionResult } from '../src/compare.js';
import {
  configSchema,
  resolveActions,
  resolveApiTargets,
  resolveProbeTargets,
  resolveTargets,
} from '../src/config.js';
import { buildReport } from '../src/report.js';
import type { ActionMetrics, ActionResult, BaselineFile, ResolvedAction } from '../src/types.js';

function actionResult(overrides: Partial<ActionResult> = {}): ActionResult {
  return {
    name: 'filter-products',
    label: 'filter-products',
    kind: 'ui',
    url: 'https://example.com/products',
    runs: 3,
    capturedAt: '2026-12-15T00:00:00.000Z',
    metrics: { duration: 900, filterApplied: 420 },
    samples: [
      { duration: 880, filterApplied: 400 },
      { duration: 900, filterApplied: 420 },
      { duration: 940, filterApplied: 460 },
    ],
    presentMetrics: ['duration', 'filterApplied'],
    ...overrides,
  };
}

function resolvedAction(overrides: Partial<ResolvedAction> = {}): ResolvedAction {
  return {
    name: 'filter-products',
    label: 'filter-products',
    kind: 'ui',
    url: 'https://example.com/products',
    args: [],
    env: {},
    runs: 3,
    retries: 0,
    timeoutMs: 5_000,
    budgets: {},
    steps: [
      { action: 'click', selector: '#filter-btn', metric: 'filterApplied' },
      { action: 'waitForText', text: '12 results', metric: 'resultsVisible' },
    ],
    ...overrides,
  };
}

describe('action metric bags', () => {
  it('medians each metric over the values present and tracks present metrics in first-seen order', () => {
    const samples: ActionMetrics[] = [
      { duration: 100, coldStart: 10 },
      { duration: 300 },
      { duration: 200, coldStart: 30 },
    ];
    expect(medianActionMetrics(samples)).toEqual({ duration: 200, coldStart: 20 });
    expect(presentActionMetrics(samples)).toEqual(['duration', 'coldStart']);
  });

  it('parses flat and nested JSON metric bags, ignoring non-numeric entries', () => {
    expect(parseActionMetricBag('{"coldStart":412,"label":"x"}')).toEqual({ coldStart: 412 });
    expect(parseActionMetricBag('{"metrics":{"duration":80,"bad":-1}}')).toEqual({ duration: 80 });
    expect(parseActionMetricBag('not json')).toBeUndefined();
    expect(parseActionMetricBag('{"label":"x"}')).toBeUndefined();
  });
});

describe('runCustomAction', () => {
  it('runs N times, medians the bags and keeps the samples', async () => {
    const result = await runCustomAction({
      name: 'electron-launch',
      runs: 3,
      execute: async ({ runIndex }) => ({ duration: 100 * (runIndex + 1), windowVisible: 50 + runIndex }),
    });
    expect(result.metrics).toEqual({ duration: 200, windowVisible: 51 });
    expect(result.samples).toHaveLength(3);
    expect(result.kind).toBe('custom');
  });

  it('treats a bare number return as { duration }', async () => {
    const result = await runCustomAction({ name: 'sleepy', runs: 1, execute: async () => 42 });
    expect(result.metrics).toEqual({ duration: 42 });
  });

  it('retries a failed run before giving up', async () => {
    let attempts = 0;
    const result = await runCustomAction({
      name: 'flaky',
      runs: 1,
      retries: 1,
      execute: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('boom');
        return { duration: 10 };
      },
    });
    expect(attempts).toBe(2);
    expect(result.metrics.duration).toBe(10);
  });

  it('rejects invalid metric values instead of recording them', async () => {
    await expect(
      runCustomAction({ name: 'bad', runs: 1, execute: async () => ({ duration: Number.NaN }) }),
    ).rejects.toThrow(/invalid metric "duration"/);
  });

  it('enforces the action timeout', async () => {
    await expect(
      runCustomAction({
        name: 'slow',
        runs: 1,
        timeoutMs: 20,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return { duration: 250 };
        },
      }),
    ).rejects.toThrow(/timed out after 20ms/);
  });
});

describe('runCommandAction', () => {
  it('times the command and harvests the metrics file it writes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-action-test-'));
    try {
      const script = path.join(dir, 'bench.cjs');
      await writeFile(
        script,
        [
          "const fs = require('node:fs');",
          'const index = Number(process.env.PULSE_ACTION_INDEX);',
          'fs.writeFileSync(process.env.PULSE_ACTION_METRICS_FILE, JSON.stringify({ coldStart: 100 + index }));',
        ].join('\n'),
        'utf8',
      );
      const result = await runCommandAction(
        resolvedAction({
          kind: 'command',
          name: 'native-launch',
          label: 'native-launch',
          url: undefined,
          steps: undefined,
          command: process.execPath,
          args: [script],
        }),
      );
      expect(result.metrics.coldStart).toBe(101);
      expect(result.metrics.duration).toBeGreaterThanOrEqual(0);
      expect(result.presentMetrics).toContain('coldStart');
      expect(result.samples).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails loudly when the command exits non-zero', async () => {
    await expect(
      runCommandAction(
        resolvedAction({
          kind: 'command',
          name: 'broken',
          label: 'broken',
          url: undefined,
          steps: undefined,
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
        }),
      ),
    ).rejects.toThrow(/exited with code 3/);
  });
});

describe('runUiAction', () => {
  const calls: string[] = [];

  function fakeDeps(): UiActionDeps {
    calls.length = 0;
    const page = {
      async setViewport(): Promise<void> {
        calls.push('viewport');
      },
      async setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> {
        calls.push(`headers:${Object.keys(headers).join(',')}`);
      },
      async goto(url: string): Promise<{ status: () => number }> {
        calls.push(`goto:${url}`);
        return { status: () => 200 };
      },
      async click(selector: string): Promise<void> {
        calls.push(`click:${selector}`);
      },
      async type(selector: string, text: string): Promise<void> {
        calls.push(`type:${selector}=${text}`);
      },
      keyboard: {
        async press(key: string): Promise<void> {
          calls.push(`press:${key}`);
        },
      },
      async waitForSelector(selector: string): Promise<void> {
        calls.push(`waitFor:${selector}`);
      },
      async waitForFunction(predicate: string): Promise<void> {
        calls.push(`waitForFunction:${predicate}`);
      },
      async evaluate(expression: string): Promise<unknown> {
        calls.push(`evaluate:${expression}`);
        return '12 results';
      },
      url(): string {
        return 'https://example.com/products';
      },
      async close(): Promise<void> {
        calls.push('close');
      },
    };
    return {
      launchChrome: async () => ({
        port: 9222,
        kill: async () => undefined,
      }),
      loadPuppeteer: async () => ({
        connect: async () => ({
          newPage: async () => page,
          disconnect: () => undefined,
        }),
      }),
    };
  }

  it('navigates implicitly, times each named step and records a total duration', async () => {
    const result = await runUiAction(resolvedAction(), {}, fakeDeps());
    expect(result.metrics.navigation).toBeGreaterThanOrEqual(0);
    expect(result.metrics.filterApplied).toBeGreaterThanOrEqual(0);
    expect(result.metrics.resultsVisible).toBeGreaterThanOrEqual(0);
    expect(result.metrics.duration).toBeGreaterThanOrEqual(0);
    expect(result.samples).toHaveLength(3);
    expect(calls).toContain('goto:https://example.com/products');
    expect(calls).toContain('click:#filter-btn');
    expect(calls.some((call) => call.includes('12 results'))).toBe(true);
  });

  it('fails when the expect guard does not match the landed page', async () => {
    await expect(
      runUiAction(resolvedAction({ expect: { finalPath: '/checkout' } }), {}, fakeDeps()),
    ).rejects.toThrow(/did not land on the intended page/);
  });

  it('expands env values in fill steps and sends auth headers', async () => {
    const result = await runUiAction(
      resolvedAction({
        auth: { type: 'bearer', token: '${PULSE_TOKEN}' },
        steps: [{ action: 'fill', selector: '#query', value: '${PULSE_QUERY}' }],
      }),
      { PULSE_TOKEN: 'secret-token', PULSE_QUERY: 'shoes' },
      fakeDeps(),
    );
    expect(result.metrics.fill).toBeGreaterThanOrEqual(0);
    expect(calls).toContain('type:#query=shoes');
    expect(calls.some((call) => call.startsWith('headers:Authorization'))).toBe(true);
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
});

describe('compareActionResult', () => {
  it('passes within budgets and fails over them, with labels and formats from the rule', () => {
    const checks = compareActionResult(actionResult(), null, {
      budgets: {
        duration: { max: 1000, label: 'Filter flow' },
        filterApplied: { max: 300, format: 'count' },
      },
    });
    const duration = checks.find((check) => check.metric === 'duration');
    const filter = checks.find((check) => check.metric === 'filterApplied');
    expect(duration?.status).toBe('pass');
    expect(duration?.label).toBe('Filter flow');
    expect(filter?.status).toBe('fail');
    expect(filter?.reason).toContain('over max');
  });

  it('fails a regression against a comparable baseline and a metric that was never produced', () => {
    const baseline = actionResult({ metrics: { duration: 500, filterApplied: 420 } });
    const checks = compareActionResult(actionResult(), baseline, {
      budgets: {
        duration: { regression: 20 },
        neverRan: { max: 10 },
      },
    });
    expect(checks.find((check) => check.metric === 'duration')?.status).toBe('fail');
    const missing = checks.find((check) => check.metric === 'neverRan');
    expect(missing?.status).toBe('fail');
    expect(missing?.reason).toContain('no data');
  });

  it('always fails an action that produced no metrics at all', () => {
    const empty = actionResult({
      metrics: {},
      presentMetrics: [],
      diagnosis: 'executor returned nothing',
    });
    const checks = compareActionResult(empty, null, { budgets: {} });
    const data = checks.find((check) => check.metric === 'actionData');
    expect(data?.status).toBe('fail');
    expect(data?.reason).toContain('executor returned nothing');
  });
});

describe('actions config', () => {
  const base = { preset: 'mobile', runs: 3, urls: [] as string[], budgets: {} };

  it('accepts an actions-only config and resolves ui defaults', () => {
    const config = configSchema.parse({
      ...base,
      actions: [
        {
          name: 'filter-products',
          kind: 'ui',
          url: 'https://example.com/products',
          steps: [{ action: 'click', selector: '#filter-btn', metric: 'filterApplied' }],
          budgets: { filterApplied: { max: '500ms', label: 'Filter applied' } },
        },
      ],
    });
    const [action] = resolveActions(config);
    expect(action.kind).toBe('ui');
    expect(action.runs).toBe(3);
    expect(action.preset).toBe('mobile');
    expect(action.budgets.filterApplied).toEqual({ max: 500, label: 'Filter applied' });
    expect(action.budgets.duration).toEqual({ regression: 20, severity: 'warn' });
  });

  it('resolves page/api/probe actions into the existing target lists', () => {
    const config = configSchema.parse({
      preset: 'mobile',
      runs: 3,
      urls: ['https://example.com/'],
      budgets: {},
      actions: [
        { name: 'home', kind: 'page', url: 'https://example.com/home', preset: 'desktop' },
        {
          name: 'search',
          kind: 'api',
          url: 'https://api.example.com/search',
          budgets: { duration: { max: '800ms' } },
        },
        { name: 'shell', kind: 'probe', command: 'electron', budgets: { revealed: { max: '1.2s' } } },
      ],
    });
    expect(resolveTargets(config).map((page) => page.urls[0])).toEqual([
      'https://example.com/',
      'https://example.com/home',
    ]);
    expect(resolveTargets(config)[1]?.preset).toBe('desktop');
    expect(resolveApiTargets(config).map((target) => target.url)).toEqual(['https://api.example.com/search']);
    expect(resolveApiTargets(config)[0]?.budgets.duration).toEqual({
      max: 800,
      regression: 20,
      severity: 'warn',
    });
    expect(resolveProbeTargets(config).map((target) => target.name)).toEqual(['shell']);
    expect(resolveProbeTargets(config)[0]?.budgets.revealed).toEqual({
      max: 1200,
      regression: 20,
      severity: 'warn',
    });
    expect(resolveActions(config)).toEqual([]);
  });

  it('rejects duplicate action names and malformed ui steps', () => {
    const duplicate = configSchema.safeParse({
      ...base,
      actions: [
        { name: 'same', kind: 'command', command: 'true' },
        { name: 'same', kind: 'command', command: 'true' },
      ],
    });
    expect(duplicate.success).toBe(false);

    const badStep = configSchema.safeParse({
      ...base,
      actions: [
        {
          name: 'scroll-only',
          kind: 'ui',
          url: 'https://example.com/',
          steps: [{ action: 'scroll' }],
        },
      ],
    });
    expect(badStep.success).toBe(false);
  });
});

describe('docs examples', () => {
  it('keeps the shipped example configs valid against the schema', async () => {
    for (const name of ['olantis.pulse.json', 'portfolio.pulse.json']) {
      const text = await readFile(new URL(`../docs/examples/${name}`, import.meta.url), 'utf8');
      const parsed = configSchema.safeParse(JSON.parse(text) as unknown);
      expect(parsed.success, name).toBe(true);
    }
  });
});

describe('action baselines and reports', () => {
  it('round-trips action results through the baseline file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pulse-action-baseline-'));
    try {
      const file = path.join(dir, 'baseline.json');
      const baseline: BaselineFile = {
        version: 3,
        results: {},
        actionResults: { [actionBaselineKey('filter-products')]: actionResult() },
      };
      await writeBaseline(file, baseline);
      const read = await readBaseline(file);
      expect(read.actionResults?.[actionBaselineKey('filter-products')]?.metrics.duration).toBe(900);

      const merged = mergeBaseline(read, [], [], [], [actionResult({ name: 'other', label: 'other' })]);
      expect(Object.keys(merged.actionResults ?? {})).toHaveLength(2);

      const pruned = pruneBaseline(
        merged,
        new Set(),
        new Set(),
        new Set(),
        new Set([actionBaselineKey('other')]),
      );
      expect(Object.keys(pruned.actionResults ?? {})).toEqual([actionBaselineKey('other')]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('only compares baselines with matching name, kind and run count', () => {
    expect(comparableActionBaseline(actionResult(), actionResult())).not.toBeNull();
    expect(comparableActionBaseline(actionResult({ runs: 5 }), actionResult())).toBeNull();
    expect(comparableActionBaseline(actionResult({ kind: 'command' }), actionResult())).toBeNull();
  });

  it('folds action checks into the report totals', () => {
    const report = buildReport(
      [],
      [],
      [],
      [
        {
          result: actionResult(),
          baseline: null,
          budgets: { duration: { max: 100 } },
        },
      ],
    );
    expect(report.version).toBe('6');
    expect(report.actionResults).toHaveLength(1);
    expect(report.failed).toBe(1);
    expect(report.runs).toBe(3);
  });
});
