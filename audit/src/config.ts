import { createRequire } from 'node:module';
import {
  buildConfigSchema,
  defaultActionBudgets,
  defaultApiBudgets,
  defaultProbeBudgets,
  type ZodModule,
} from './config-schema.js';
import { AUDIT_METRICS, API_METRICS, PROBE_METRICS } from './metrics.js';
import type {
  A11yBudget,
  ActionBudgetSet,
  ApiAction,
  ApiBudgetSet,
  ApiTarget,
  AuditResult,
  BudgetRule,
  BudgetSet,
  PageAction,
  PageTarget,
  ProbeAction,
  ProbeBudgetSet,
  ProbeTarget,
  PulseConfig,
  ResolvedAction,
  ResolvedApiTarget,
  ResolvedPageConfig,
  ResolvedProbeTarget,
} from './types.js';
import { DEFAULT_CONCURRENCY, DEFAULT_RETRIES, DEFAULT_TIMEOUT_MS } from './util/defaults.js';
import { errorMessage, isEnoent } from './util/errors.js';
import { readJsonFile, writeJsonFile } from './util/files.js';

const METRIC_KEYS = AUDIT_METRICS.map((metric) => metric.key);

type ConfigSchema = ReturnType<typeof buildConfigSchema>;

let cachedConfigSchema: ConfigSchema | undefined;
let pendingConfigSchema: Promise<ConfigSchema> | undefined;

/**
 * Loads zod synchronously, for the synchronous `configSchema` export. Only
 * the first touch pays; Node caches the module afterwards. `loadConfig`
 * prefers the async loader below so CLI paths never block on it.
 */
function loadConfigSchemaSync(): ConfigSchema {
  if (!cachedConfigSchema) {
    const zodModule: ZodModule = createRequire(import.meta.url)('zod') as ZodModule;
    cachedConfigSchema = buildConfigSchema(zodModule);
  }
  return cachedConfigSchema;
}

function loadConfigSchema(): Promise<ConfigSchema> {
  if (cachedConfigSchema) return Promise.resolve(cachedConfigSchema);
  // A rejected load must not poison a long-lived process: clear the cache so
  // the next caller retries the import instead of re-throwing the old failure.
  pendingConfigSchema ??= import('zod')
    .then((zodModule) => {
      cachedConfigSchema = buildConfigSchema(zodModule);
      return cachedConfigSchema;
    })
    .catch((error: unknown) => {
      pendingConfigSchema = undefined;
      throw error;
    });
  return pendingConfigSchema;
}

/**
 * The config schema, built on first use instead of at import time.
 *
 * Importing zod costs ~140 ms, which made every `import '@mtlh/pulse-audit'`
 * pay for config validation most callers never run. The proxy forwards every
 * access to the real schema once it exists (building it synchronously via
 * `require('zod')`), so `configSchema.parse(...)`, `instanceof` checks and
 * property reads behave exactly as they did on the eager schema.
 */
export const configSchema: ConfigSchema = new Proxy(Object.create(null) as ConfigSchema, {
  get(_target, property) {
    const schema = loadConfigSchemaSync();
    const value: unknown = Reflect.get(schema, property, schema);
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(schema) : value;
  },
  set(_target, property, value) {
    const schema = loadConfigSchemaSync();
    return Reflect.set(schema, property, value, schema);
  },
  has(_target, property) {
    return Reflect.has(loadConfigSchemaSync(), property);
  },
  ownKeys() {
    return Reflect.ownKeys(loadConfigSchemaSync());
  },
  getOwnPropertyDescriptor(_target, property) {
    return Reflect.getOwnPropertyDescriptor(loadConfigSchemaSync(), property);
  },
  getPrototypeOf() {
    return Reflect.getPrototypeOf(loadConfigSchemaSync());
  },
});

export class PulseConfigError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message);
    this.name = 'PulseConfigError';
  }
}

export async function loadConfig(path = '.pulse.json'): Promise<PulseConfig> {
  let raw: unknown;
  try {
    raw = await readJsonFile(path);
  } catch (error) {
    if (isEnoent(error)) {
      throw new PulseConfigError(`No config found at ${path}. Run "pulse init" first.`, path);
    }
    throw new PulseConfigError(`Could not read ${path}: ${errorMessage(error)}`, path);
  }

  const parsed = (await loadConfigSchema()).safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new PulseConfigError(`Invalid config at ${path}:\n${issues}`, path);
  }

  return parsed.data;
}

function definedEntries<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

function mergeBudgetRule(base?: BudgetRule, override?: BudgetRule): BudgetRule | undefined {
  if (!base) return override;
  if (!override) return base;
  return { ...base, ...definedEntries(override) };
}

function mergeA11yBudget(base?: A11yBudget, override?: A11yBudget): A11yBudget | undefined {
  if (!base) return override;
  if (!override) return base;

  const merged: A11yBudget = { ...base, ...definedEntries(override) };
  const impacts = {
    ...(base.maxNewByImpact ?? {}),
    ...(override.maxNewByImpact ?? {}),
  };
  if (Object.keys(impacts).length > 0) merged.maxNewByImpact = impacts;
  return merged;
}

/** Merges one registry's budget rules; the shapes differ, the deep-merge does not. */
function mergeMetricBudgets<B extends object>(
  base: B | undefined,
  override: Partial<B> | undefined,
  keys: readonly string[],
): B {
  const merged = { ...(base ?? {}) } as Record<string, BudgetRule | undefined>;
  const baseRules = (base ?? {}) as Record<string, BudgetRule | undefined>;
  const overrideRules = (override ?? {}) as Record<string, BudgetRule | undefined>;
  if (!override) return merged as B;
  for (const key of keys) {
    const rule = mergeBudgetRule(baseRules[key], overrideRules[key]);
    if (rule) merged[key] = rule;
  }
  return merged as B;
}

function mergeBudgets(base: BudgetSet, override?: Partial<BudgetSet>): BudgetSet {
  const merged = mergeMetricBudgets(base, override, METRIC_KEYS);

  if (override?.a11y !== undefined) {
    const a11y = mergeA11yBudget(base.a11y, override.a11y);
    if (a11y) merged.a11y = a11y;
  }

  return merged;
}

function mergeProbeBudgets(base?: ProbeBudgetSet, override?: Partial<ProbeBudgetSet>): ProbeBudgetSet {
  return mergeMetricBudgets(
    base,
    override,
    PROBE_METRICS.map((metric) => metric.key),
  );
}

function mergeApiBudgets(base?: ApiBudgetSet, override?: Partial<ApiBudgetSet>): ApiBudgetSet {
  return mergeMetricBudgets(
    base,
    override,
    API_METRICS.map((metric) => metric.key),
  );
}

/** Apply one URL's page-level overrides on top of the global config. */
export function resolvePageConfig(config: PulseConfig, target: string | PageTarget): ResolvedPageConfig {
  const page: PageTarget = typeof target === 'string' ? { url: target } : target;

  return {
    ...config,
    preset: page.preset ?? config.preset,
    runs: page.runs ?? config.runs,
    timeoutMs: page.timeoutMs ?? config.timeoutMs,
    auth: page.auth,
    // A page-level guard replaces the global one; without either, no guard.
    expect: page.expect ?? config.expect,
    urls: [page.url],
    budgets: page.budgets ? mergeBudgets(config.budgets, page.budgets) : { ...config.budgets },
  };
}

function mergeActionBudgets(base: ActionBudgetSet | undefined, override?: ActionBudgetSet): ActionBudgetSet {
  const merged: ActionBudgetSet = { ...(base ?? {}) };
  if (!override) return merged;

  for (const [key, rule] of Object.entries(override)) {
    // mergeBudgetRule's definedEntries spread already carries label/format.
    const mergedRule = mergeBudgetRule(base?.[key], rule);
    if (mergedRule) merged[key] = mergedRule;
  }
  return merged;
}

/**
 * Page actions are aliases for URL targets: they resolve into the same list
 * (and therefore the same `preset::url` baselines) as `urls` entries.
 */
export function resolveTargets(config: PulseConfig): ResolvedPageConfig[] {
  const fromUrls = config.urls.map((target) => resolvePageConfig(config, target));
  const fromActions = (config.actions ?? [])
    .filter((action): action is PageAction => action.kind === 'page')
    .map((action) =>
      resolvePageConfig(config, {
        url: action.url,
        preset: action.preset,
        runs: action.runs,
        timeoutMs: action.timeoutMs,
        auth: action.auth,
        expect: action.expect,
        budgets: action.budgets,
      }),
    );
  return [...fromUrls, ...fromActions];
}

function toApiTarget(action: ApiAction): ApiTarget {
  return {
    url: action.url,
    method: action.method,
    headers: action.headers,
    body: action.body,
    auth: action.auth,
    runs: action.runs,
    timeoutMs: action.timeoutMs,
    expectStatus: action.expectStatus,
    budgets: action.budgets,
  };
}

/** One fully resolved target per API endpoint, in declaration order (including `api` actions). */
export function resolveApiTargets(config: PulseConfig): ResolvedApiTarget[] {
  const declared: ApiTarget[] = [
    ...(config.api ?? []),
    ...(config.actions ?? []).filter((action): action is ApiAction => action.kind === 'api').map(toApiTarget),
  ];
  return declared.map((target: ApiTarget) => ({
    url: target.url,
    method: target.method ?? 'GET',
    headers: target.headers,
    body: target.body,
    auth: target.auth,
    runs: target.runs ?? config.runs,
    retries: config.retries ?? DEFAULT_RETRIES,
    timeoutMs: target.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    expectStatus: target.expectStatus,
    budgets: mergeApiBudgets(config.apiBudgets, target.budgets),
  }));
}

/** One fully resolved target per probe, in declaration order (including `probe` actions). */
export function resolveProbeTargets(config: PulseConfig): ResolvedProbeTarget[] {
  const declared: ProbeTarget[] = [
    ...(config.probe ?? []),
    ...(config.actions ?? [])
      .filter((action): action is ProbeAction => action.kind === 'probe')
      .map((action): ProbeTarget => ({
        name: action.name,
        url: action.url,
        command: action.command,
        args: action.args,
        env: action.env,
        cwd: action.cwd,
        runs: action.runs,
        timeoutMs: action.timeoutMs,
        freshProfile: action.freshProfile,
        trace: action.trace,
        waitForMarks: action.waitForMarks,
        budgets: action.budgets,
      })),
  ];
  return declared.map((target: ProbeTarget, index) => ({
    name: target.name ?? `probe-${index + 1}`,
    url: target.url,
    command: target.command,
    args: target.args ?? [],
    env: target.env ?? {},
    cwd: target.cwd,
    runs: target.runs ?? config.runs,
    retries: config.retries ?? DEFAULT_RETRIES,
    timeoutMs: target.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    freshProfile: target.freshProfile ?? false,
    trace: { format: target.trace?.format ?? 'jsonl', ...target.trace },
    waitForMarks: target.waitForMarks ?? [],
    budgets: mergeProbeBudgets(config.probeBudgets, target.budgets),
  }));
}

/**
 * One fully resolved generic action (`ui`/`command`) per declaration, in
 * order. `page`/`api`/`probe` actions are not returned here: they resolve
 * into `resolveTargets`/`resolveApiTargets`/`resolveProbeTargets`.
 */
export function resolveActions(config: PulseConfig): ResolvedAction[] {
  const resolved: ResolvedAction[] = [];
  for (const action of config.actions ?? []) {
    if (action.kind === 'ui') {
      resolved.push({
        name: action.name,
        label: action.label ?? action.name,
        kind: 'ui',
        url: action.url,
        preset: action.preset ?? config.preset,
        auth: action.auth,
        expect: action.expect,
        steps: action.steps,
        args: [],
        env: {},
        runs: action.runs ?? config.runs,
        retries: config.retries ?? DEFAULT_RETRIES,
        timeoutMs: action.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        budgets: mergeActionBudgets(config.actionBudgets, action.budgets),
      });
    } else if (action.kind === 'command') {
      resolved.push({
        name: action.name,
        label: action.label ?? action.name,
        kind: 'command',
        command: action.command,
        args: action.args ?? [],
        env: action.env ?? {},
        cwd: action.cwd,
        runs: action.runs ?? config.runs,
        retries: config.retries ?? DEFAULT_RETRIES,
        timeoutMs: action.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        budgets: mergeActionBudgets(config.actionBudgets, action.budgets),
      });
    }
  }
  return resolved;
}

/** The URL from a config that `resolveTargets` has reduced to one target. */
export function targetUrl(page: PulseConfig): string {
  const target = page.urls[0];
  return typeof target === 'string' ? target : target.url;
}

export function budgetsFromResult(result: AuditResult): BudgetSet {
  const roundUp = (value: number, step: number): number => Math.ceil(value / step) * step;
  const metrics = result.metrics;

  const thirdPartyBytes =
    metrics.thirdPartyBytes === 0
      ? { max: 0, regression: 10, severity: 'warn' as const }
      : {
          max: Math.max(300 * 1024, roundUp(metrics.thirdPartyBytes * 1.2, 1024)),
          regression: 15,
          severity: 'warn' as const,
        };

  const thirdPartyRequests =
    metrics.thirdPartyRequests === 0
      ? { max: 0, regression: 10, severity: 'warn' as const }
      : {
          max: Math.max(20, metrics.thirdPartyRequests + 10),
          regression: 20,
          severity: 'warn' as const,
        };

  return {
    lcp: { max: Math.max(1000, roundUp(metrics.lcp + 500, 100)), regression: 10 },
    cls: { max: Math.max(0.05, Math.ceil((metrics.cls + 0.02) * 1000) / 1000), regression: 20 },
    tbt: { max: Math.max(200, roundUp(metrics.tbt + 100, 50)), severity: 'warn' },
    fcp: { max: Math.max(1800, roundUp(metrics.fcp + 500, 100)), regression: 15 },
    ttfb: { max: Math.max(800, roundUp(metrics.ttfb + 200, 50)), regression: 20, severity: 'warn' },
    js: { max: Math.max(50_000, roundUp(metrics.js * 1.2, 1024)), regression: 10 },
    css: {
      max: Math.max(100 * 1024, roundUp(metrics.css * 1.2, 1024)),
      regression: 10,
      severity: 'warn',
    },
    fonts: {
      max: Math.max(300 * 1024, roundUp(metrics.fonts * 1.2, 1024)),
      regression: 10,
      severity: 'warn',
    },
    images: { max: Math.max(100_000, roundUp(metrics.images * 1.2, 1024)), regression: 10 },
    total: {
      max: Math.max(1.5 * 1024 * 1024, roundUp(metrics.total * 1.2, 1024)),
      regression: 10,
      severity: 'warn',
    },
    requests: { max: Math.max(20, metrics.requests + 10), regression: 10 },
    // Failed subresources are a correctness gate: inherited failures become the
    // ceiling and any increase fails, even when `max` is inherited debt.
    failedRequests: { max: metrics.failedRequests, regression: 0 },
    thirdPartyBytes,
    thirdPartyRequests,
    longTasks: { max: Math.max(10, metrics.longTasks + 2), regression: 20, severity: 'warn' },
    thirdPartyMainThread: {
      max: Math.max(200, Math.ceil((metrics.thirdPartyMainThread * 1.2) / 50) * 50),
      regression: 20,
      severity: 'warn',
    },
    // Any new console error is debt; inherited errors become the ceiling.
    consoleErrors: { max: metrics.consoleErrors, regression: 0 },
    // Existing debt becomes the ceiling; new debt is what a PR should block.
    a11y: {
      maxViolations: metrics.violations,
      maxNew: 0,
      maxNewByImpact: { critical: 0, serious: 0 },
    },
  };
}

export function defaultConfig(urls: string[]): PulseConfig {
  return {
    preset: 'mobile',
    runs: 3,
    strict: false,
    retries: 1,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    warmup: 'navigate',
    concurrency: DEFAULT_CONCURRENCY,
    urls,
    probe: [],
    probeBudgets: defaultProbeBudgets(),
    api: [],
    budgets: {
      lcp: { max: 2500, regression: 10 },
      cls: { max: 0.05, regression: 20 },
      tbt: { max: 200, severity: 'warn' },
      fcp: { max: 1800, regression: 15 },
      ttfb: { max: 800, regression: 20, severity: 'warn' },
      js: { max: 250_000, regression: 10 },
      css: { max: 100 * 1024, regression: 10, severity: 'warn' },
      fonts: { max: 300 * 1024, regression: 10, severity: 'warn' },
      images: { max: 600_000, regression: 10 },
      total: { max: 1.5 * 1024 * 1024, regression: 10, severity: 'warn' },
      requests: { max: 90, regression: 10 },
      failedRequests: { max: 0, regression: 0 },
      thirdPartyBytes: { max: 300 * 1024, regression: 15, severity: 'warn' },
      thirdPartyRequests: { max: 20, regression: 20, severity: 'warn' },
      longTasks: { max: 10, regression: 20, severity: 'warn' },
      thirdPartyMainThread: { max: 200, regression: 20, severity: 'warn' },
      consoleErrors: { max: 0, regression: 0 },
      a11y: {
        maxViolations: 0,
        maxNew: 0,
        maxNewByImpact: { critical: 0, serious: 0 },
      },
    },
    apiBudgets: defaultApiBudgets(),
    actions: [],
    actionBudgets: defaultActionBudgets(),
    report: { outDir: '.pulse' },
  };
}

function serializeTarget(target: string | PageTarget): string | PageTarget {
  if (typeof target === 'string') return target;

  const page: PageTarget = { url: target.url };
  if (target.preset !== undefined) page.preset = target.preset;
  if (target.runs !== undefined) page.runs = target.runs;
  if (target.timeoutMs !== undefined) page.timeoutMs = target.timeoutMs;
  if (target.auth !== undefined) page.auth = target.auth;
  if (target.expect !== undefined) page.expect = target.expect;
  if (target.budgets !== undefined && Object.keys(target.budgets).length > 0) {
    page.budgets = target.budgets;
  }

  const hasOverrides =
    page.preset !== undefined ||
    page.runs !== undefined ||
    page.timeoutMs !== undefined ||
    page.auth !== undefined ||
    page.expect !== undefined ||
    (page.budgets !== undefined && Object.keys(page.budgets).length > 0);

  return hasOverrides ? page : page.url;
}

function serializeApiTarget(target: ApiTarget): ApiTarget {
  const api: ApiTarget = { url: target.url };
  if (target.method !== undefined) api.method = target.method;
  if (target.headers !== undefined && Object.keys(target.headers).length > 0) api.headers = target.headers;
  if (target.body !== undefined) api.body = target.body;
  if (target.auth !== undefined) api.auth = target.auth;
  if (target.runs !== undefined) api.runs = target.runs;
  if (target.timeoutMs !== undefined) api.timeoutMs = target.timeoutMs;
  if (target.expectStatus !== undefined) api.expectStatus = target.expectStatus;
  if (target.budgets !== undefined && Object.keys(target.budgets).length > 0) {
    api.budgets = target.budgets;
  }
  return api;
}

export async function writeConfig(path: string, config: PulseConfig): Promise<void> {
  // JSON round-trip strips undefined keys so a page target with no overrides can
  // be written back as a plain URL string.
  const clean = JSON.parse(JSON.stringify(config)) as PulseConfig;
  const serializable: PulseConfig = {
    ...clean,
    urls: clean.urls.map(serializeTarget),
  };

  if (!clean.probe || clean.probe.length === 0) {
    delete serializable.probe;
    delete serializable.probeBudgets;
  }

  if (!clean.actions || clean.actions.length === 0) {
    delete serializable.actions;
    delete serializable.actionBudgets;
  }

  const api = (clean.api ?? []).map(serializeApiTarget);
  if (api.length > 0) {
    serializable.api = api;
    if (clean.apiBudgets) serializable.apiBudgets = clean.apiBudgets;
  } else {
    // Do not make every UI-only config look like it contains API settings.
    delete serializable.api;
    delete serializable.apiBudgets;
  }

  await writeJsonFile(path, serializable);
}
