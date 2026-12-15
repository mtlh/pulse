import { z } from 'zod';
import {
  AUDIT_METRICS,
  API_METRICS,
  PROBE_METRICS,
  type BudgetMetricKey,
  type UnitParser,
} from './metrics.js';
import type {
  A11yBudget,
  ActionBudgetSet,
  ApiAction,
  ApiBudgetSet,
  ApiTarget,
  AuditResult,
  BudgetRule,
  BudgetSet,
  ConfigAction,
  HttpMethod,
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
import { DEFAULT_CONCURRENCY, DEFAULT_TIMEOUT_MS } from './util/defaults.js';
import { errorMessage, isEnoent } from './util/errors.js';
import { readJsonFile, writeJsonFile } from './util/files.js';
import { parseBytes, parseCount, parseDuration, parsePercent } from './util/units.js';

type MetricKey = BudgetMetricKey;

const METRIC_KEYS: MetricKey[] = AUDIT_METRICS.map((metric) => metric.key);

function metricBudgetSchema(parseMax: UnitParser) {
  return z
    .object({
      max: z.preprocess(parseMax, z.number().nonnegative()).optional(),
      regression: z.preprocess(parsePercent, z.number().nonnegative().max(100)).optional(),
      severity: z.enum(['error', 'warn']).optional(),
    })
    .strict()
    .refine((rule) => rule.max !== undefined || rule.regression !== undefined, {
      error: 'A budget rule must set max or regression.',
    });
}

const countSchema = z.preprocess(parseCount, z.number().int().nonnegative());

const impactBudgetSchema = z
  .object({
    critical: countSchema.optional(),
    serious: countSchema.optional(),
    moderate: countSchema.optional(),
    minor: countSchema.optional(),
  })
  .strict();

const a11yBudgetSchema = z
  .object({
    severity: z.enum(['error', 'warn']).optional(),
    maxViolations: countSchema.optional(),
    maxNew: countSchema.optional(),
    maxNewByImpact: impactBudgetSchema.optional(),
    ignoreRules: z.array(z.string()).optional(),
  })
  .strict()
  .refine(
    (rule) =>
      rule.maxViolations !== undefined ||
      rule.maxNew !== undefined ||
      (rule.maxNewByImpact !== undefined && Object.keys(rule.maxNewByImpact).length > 0),
    {
      error: 'An accessibility budget must set maxViolations, maxNew or maxNewByImpact.',
    },
  );

function metricBudgetShape(metrics: readonly { key: string; parse: UnitParser }[]): z.ZodRawShape {
  return Object.fromEntries(
    metrics.map((metric) => [metric.key, metricBudgetSchema(metric.parse).optional()]),
  );
}

const budgetsSchema = z
  .object({
    ...metricBudgetShape(AUDIT_METRICS),
    a11y: a11yBudgetSchema.optional(),
  })
  .strict() as unknown as z.ZodType<BudgetSet>;

const auditUrlSchema = z.url().refine((value) => /^https?:\/\//i.test(value), {
  error: 'URL must start with http:// or https://',
});

const authSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('bearer'),
      token: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('basic'),
      username: z.string().min(1),
      password: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('cookie'),
      header: z.string().min(1).optional(),
      cookies: z
        .array(
          z
            .object({
              name: z.string().min(1),
              value: z.string().min(1),
            })
            .strict(),
        )
        .min(1)
        .optional(),
    })
    .strict()
    .refine((auth) => auth.header !== undefined || (auth.cookies !== undefined && auth.cookies.length > 0), {
      error: 'Cookie auth must set header or a non-empty cookies list.',
    }),
]);

const apiBudgetsSchema = z
  .object(metricBudgetShape(API_METRICS))
  .strict() as unknown as z.ZodType<ApiBudgetSet>;

const probeBudgetsSchema = z
  .object(metricBudgetShape(PROBE_METRICS))
  .strict() as unknown as z.ZodType<ProbeBudgetSet>;

function defaultProbeBudgets(): ProbeBudgetSet {
  return {
    revealed: { regression: 20, severity: 'warn' },
    loadComplete: { regression: 20, severity: 'warn' },
    loadingToReveal: { regression: 20, severity: 'warn' },
  };
}

// API latency is environment-specific, so the defaults only gate regressions
// and stay warnings until a team opts into absolute maxima.
function defaultApiBudgets(): ApiBudgetSet {
  return {
    ttfb: { regression: 20, severity: 'warn' },
    duration: { regression: 20, severity: 'warn' },
  };
}

// Generic action metrics are mostly durations, but a consumer may budget a
// byte-sized metric (`format: "bytes"`); accept either unit spelling.
function parseActionMax(value: unknown): unknown {
  const duration = parseDuration(value);
  return duration === value ? parseBytes(value) : duration;
}

const actionBudgetRuleSchema = z
  .object({
    max: z.preprocess(parseActionMax, z.number().nonnegative()).optional(),
    regression: z.preprocess(parsePercent, z.number().nonnegative().max(100)).optional(),
    severity: z.enum(['error', 'warn']).optional(),
    label: z.string().min(1).optional(),
    format: z.enum(['ms', 'score', 'bytes', 'count']).optional(),
  })
  .strict()
  .refine((rule) => rule.max !== undefined || rule.regression !== undefined, {
    error: 'A budget rule must set max or regression.',
  });

const actionBudgetsSchema = z.record(
  z.string().min(1),
  actionBudgetRuleSchema,
) as unknown as z.ZodType<ActionBudgetSet>;

function defaultActionBudgets(): ActionBudgetSet {
  return {
    duration: { regression: 20, severity: 'warn' },
  };
}

const HTTP_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
] as const satisfies readonly HttpMethod[];

const statusCodeSchema = z.number().int().min(100).max(599);

const pageExpectationSchema = z
  .object({
    finalUrl: auditUrlSchema.optional(),
    finalPath: z.string().startsWith('/').optional(),
    notFinalPath: z.string().startsWith('/').optional(),
    textIncludes: z.string().min(1).optional(),
    status: z.union([statusCodeSchema, z.array(statusCodeSchema).min(1)]).optional(),
  })
  .strict()
  .refine(
    (expect) =>
      expect.finalUrl !== undefined ||
      expect.finalPath !== undefined ||
      expect.notFinalPath !== undefined ||
      expect.textIncludes !== undefined ||
      expect.status !== undefined,
    { error: 'An expect block must set at least one expectation.' },
  );

const probeTraceSchema = z
  .object({
    format: z.enum(['jsonl', 'json']).optional(),
    prefix: z.string().optional(),
    eventField: z.string().min(1).optional(),
    marks: z
      .object({
        windowVisible: z.string().min(1).optional(),
        viewLoading: z.string().min(1).optional(),
        domReady: z.string().min(1).optional(),
        revealed: z.string().min(1).optional(),
        loadComplete: z.string().min(1).optional(),
        loadingToReveal: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const probeTargetSchema = z
  .object({
    name: z.string().min(1).optional(),
    url: auditUrlSchema.optional(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().min(1).optional(),
    runs: z.number().int().min(1).max(20).optional(),
    timeoutMs: z.number().int().positive().optional(),
    freshProfile: z.boolean().optional(),
    trace: probeTraceSchema.optional(),
    waitForMarks: z.array(z.string().min(1)).min(1).optional(),
    budgets: probeBudgetsSchema.optional(),
  })
  .strict();

const apiTargetSchema = z
  .object({
    url: auditUrlSchema,
    method: z.enum(HTTP_METHODS).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    auth: authSchema.optional(),
    runs: z.number().int().min(1).max(10).optional(),
    timeoutMs: z.number().int().positive().optional(),
    expectStatus: z.union([statusCodeSchema, z.array(statusCodeSchema).min(1)]).optional(),
    budgets: apiBudgetsSchema.optional(),
  })
  .strict()
  .refine(
    (target) => {
      const method = target.method ?? 'GET';
      return target.body === undefined || (method !== 'GET' && method !== 'HEAD');
    },
    { error: 'GET and HEAD API targets cannot set a request body.', path: ['body'] },
  );

const pageTargetSchema = z
  .object({
    url: auditUrlSchema,
    preset: z.enum(['mobile', 'desktop']).optional(),
    runs: z.number().int().min(1).max(10).optional(),
    auth: authSchema.optional(),
    budgets: budgetsSchema.optional(),
    expect: pageExpectationSchema.optional(),
  })
  .strict();

const actionNameSchema = z
  .string()
  .min(1)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-_]*$/,
    'Action names must start alphanumeric and contain only letters, digits, "-" or "_".',
  );

const actionRunsSchema = z.number().int().min(1).max(20).optional();
const actionTimeoutSchema = z.number().int().positive().optional();
const metricNameSchema = z.string().min(1).optional();

const uiStepSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('navigate'),
      url: auditUrlSchema.optional(),
      waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle0']).optional(),
      metric: metricNameSchema,
    })
    .strict(),
  z.object({ action: z.literal('click'), selector: z.string().min(1), metric: metricNameSchema }).strict(),
  z
    .object({
      action: z.literal('fill'),
      selector: z.string().min(1),
      value: z.string(),
      metric: metricNameSchema,
    })
    .strict(),
  z.object({ action: z.literal('press'), key: z.string().min(1), metric: metricNameSchema }).strict(),
  z
    .object({
      action: z.literal('waitFor'),
      selector: z.string().min(1),
      timeoutMs: actionTimeoutSchema,
      metric: metricNameSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('waitForText'),
      text: z.string().min(1),
      timeoutMs: actionTimeoutSchema,
      metric: metricNameSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('waitForUrl'),
      includes: z.string().min(1),
      timeoutMs: actionTimeoutSchema,
      metric: metricNameSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('scroll'),
      selector: z.string().min(1).optional(),
      y: z.number().int().nonnegative().optional(),
      metric: metricNameSchema,
    })
    .strict()
    .refine((step) => step.selector !== undefined || step.y !== undefined, {
      error: 'A scroll step must set selector or y.',
    }),
  z
    .object({ action: z.literal('wait'), ms: z.number().int().nonnegative(), metric: metricNameSchema })
    .strict(),
]);

const pageActionSchema = z
  .object({
    ...pageTargetSchema.shape,
    name: actionNameSchema,
    label: z.string().min(1).optional(),
    kind: z.literal('page'),
    timeoutMs: actionTimeoutSchema,
  })
  .strict();

const apiActionSchema = z
  .object({
    ...apiTargetSchema.shape,
    name: actionNameSchema,
    label: z.string().min(1).optional(),
    kind: z.literal('api'),
  })
  .strict();

const probeActionSchema = z
  .object({
    ...probeTargetSchema.shape,
    name: actionNameSchema,
    label: z.string().min(1).optional(),
    kind: z.literal('probe'),
  })
  .strict();

const uiActionSchema = z
  .object({
    name: actionNameSchema,
    label: z.string().min(1).optional(),
    kind: z.literal('ui'),
    url: auditUrlSchema,
    preset: z.enum(['mobile', 'desktop']).optional(),
    auth: authSchema.optional(),
    expect: pageExpectationSchema.optional(),
    steps: z.array(uiStepSchema).min(1),
    runs: z.number().int().min(1).max(10).optional(),
    timeoutMs: actionTimeoutSchema,
    budgets: actionBudgetsSchema.optional(),
  })
  .strict();

const commandActionSchema = z
  .object({
    name: actionNameSchema,
    label: z.string().min(1).optional(),
    kind: z.literal('command'),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().min(1).optional(),
    runs: actionRunsSchema,
    timeoutMs: actionTimeoutSchema,
    budgets: actionBudgetsSchema.optional(),
  })
  .strict();

const configActionSchema = z.discriminatedUnion('kind', [
  pageActionSchema,
  apiActionSchema,
  probeActionSchema,
  uiActionSchema,
  commandActionSchema,
]) as unknown as z.ZodType<ConfigAction>;

export const configSchema = z
  .object({
    preset: z.enum(['mobile', 'desktop']).default('mobile'),
    runs: z.number().int().min(1).max(10).default(3),
    strict: z.boolean().default(false),
    retries: z.number().int().nonnegative().max(10).default(1),
    timeoutMs: z.number().int().positive().default(DEFAULT_TIMEOUT_MS),
    warmup: z.enum(['full', 'navigate', 'none']).default('navigate'),
    concurrency: z.number().int().min(1).max(8).default(DEFAULT_CONCURRENCY),
    urls: z.array(z.union([auditUrlSchema, pageTargetSchema])).default([]),
    budgets: budgetsSchema.default({}),
    probe: z.array(probeTargetSchema).default([]),
    probeBudgets: probeBudgetsSchema.default(defaultProbeBudgets),
    api: z.array(apiTargetSchema).default([]),
    apiBudgets: apiBudgetsSchema.default(defaultApiBudgets),
    actions: z.array(configActionSchema).default([]),
    actionBudgets: actionBudgetsSchema.default(defaultActionBudgets),
    report: z
      .object({
        outDir: z.string().min(1).default('.pulse'),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .refine(
    (config) =>
      config.urls.length > 0 || config.api.length > 0 || config.probe.length > 0 || config.actions.length > 0,
    {
      error: 'Set at least one page URL, API endpoint, probe target or action.',
      path: ['urls'],
    },
  )
  .refine((config) => new Set(config.actions.map((action) => action.name)).size === config.actions.length, {
    error: 'Action names must be unique.',
    path: ['actions'],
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

  const parsed = configSchema.safeParse(raw);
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

function mergeBudgets(base: BudgetSet, override?: Partial<BudgetSet>): BudgetSet {
  const merged: BudgetSet = { ...base };
  if (!override) return merged;

  for (const key of METRIC_KEYS) {
    const rule = mergeBudgetRule(base[key], override[key]);
    if (rule) merged[key] = rule;
  }

  if (override.a11y !== undefined) {
    const a11y = mergeA11yBudget(base.a11y, override.a11y);
    if (a11y) merged.a11y = a11y;
  }

  return merged;
}

function mergeProbeBudgets(base?: ProbeBudgetSet, override?: Partial<ProbeBudgetSet>): ProbeBudgetSet {
  const merged: ProbeBudgetSet = { ...(base ?? {}) };
  if (!override) return merged;

  for (const key of PROBE_METRICS.map((metric) => metric.key)) {
    const rule = mergeBudgetRule(base?.[key], override[key]);
    if (rule) merged[key] = rule;
  }

  return merged;
}

function mergeApiBudgets(base?: ApiBudgetSet, override?: Partial<ApiBudgetSet>): ApiBudgetSet {
  const merged: ApiBudgetSet = { ...(base ?? {}) };
  if (!override) return merged;

  for (const key of API_METRICS.map((metric) => metric.key)) {
    const rule = mergeBudgetRule(base?.[key], override[key]);
    if (rule) merged[key] = rule;
  }

  return merged;
}

/** Apply one URL's page-level overrides on top of the global config. */
export function resolvePageConfig(config: PulseConfig, target: string | PageTarget): ResolvedPageConfig {
  const page: PageTarget = typeof target === 'string' ? { url: target } : target;

  return {
    ...config,
    preset: page.preset ?? config.preset,
    runs: page.runs ?? config.runs,
    auth: page.auth,
    expect: page.expect,
    urls: [page.url],
    budgets: page.budgets ? mergeBudgets(config.budgets, page.budgets) : { ...config.budgets },
  };
}

function mergeActionBudgets(base: ActionBudgetSet | undefined, override?: ActionBudgetSet): ActionBudgetSet {
  const merged: ActionBudgetSet = { ...(base ?? {}) };
  if (!override) return merged;

  for (const [key, rule] of Object.entries(override)) {
    const mergedRule = mergeBudgetRule(base?.[key], rule);
    if (mergedRule) {
      merged[key] = {
        ...mergedRule,
        ...(rule.label !== undefined ? { label: rule.label } : {}),
        ...(rule.format !== undefined ? { format: rule.format } : {}),
      };
    }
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
    retries: config.retries ?? 1,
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
    retries: config.retries ?? 0,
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
        retries: config.retries ?? 1,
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
        retries: config.retries ?? 1,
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
  if (target.auth !== undefined) page.auth = target.auth;
  if (target.expect !== undefined) page.expect = target.expect;
  if (target.budgets !== undefined && Object.keys(target.budgets).length > 0) {
    page.budgets = target.budgets;
  }

  const hasOverrides =
    page.preset !== undefined ||
    page.runs !== undefined ||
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
