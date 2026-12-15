import type { z as ZodTypes } from 'zod';
import { AUDIT_METRICS, API_METRICS, PROBE_METRICS, type UnitParser } from './metrics.js';
import type {
  ActionBudgetSet,
  ApiBudgetSet,
  BudgetSet,
  ConfigAction,
  HttpMethod,
  ProbeBudgetSet,
} from './types.js';
import { DEFAULT_CONCURRENCY, DEFAULT_TIMEOUT_MS } from './util/defaults.js';
import { parseBytes, parseCount, parseDuration, parsePercent } from './util/units.js';

/**
 * The zod-backed config schema, kept out of `config.ts` on purpose.
 *
 * Importing zod costs roughly 140 ms of process startup, which every library
 * consumer and every fast CLI path used to pay even when they never validated
 * a config. `config.ts` therefore builds this schema lazily: `loadConfig`
 * awaits the zod import, and the synchronous `configSchema` export builds it
 * on first access. This module never imports zod itself; the caller passes
 * the module in, so importing this file stays cheap.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports -- the builder receives the zod module as a value so this file never imports it at runtime.
export type ZodModule = typeof import('zod');

export function defaultProbeBudgets(): ProbeBudgetSet {
  return {
    revealed: { regression: 20, severity: 'warn' },
    loadComplete: { regression: 20, severity: 'warn' },
    loadingToReveal: { regression: 20, severity: 'warn' },
  };
}

// API latency is environment-specific, so the defaults only gate regressions
// and stay warnings until a team opts into absolute maxima.
export function defaultApiBudgets(): ApiBudgetSet {
  return {
    ttfb: { regression: 20, severity: 'warn' },
    duration: { regression: 20, severity: 'warn' },
  };
}

export function defaultActionBudgets(): ActionBudgetSet {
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

export function buildConfigSchema(z: ZodModule) {
  const metricBudgetSchema = (parseMax: UnitParser) =>
    z
      .object({
        max: z.preprocess(parseMax, z.number().nonnegative()).optional(),
        regression: z.preprocess(parsePercent, z.number().nonnegative().max(100)).optional(),
        severity: z.enum(['error', 'warn']).optional(),
      })
      .strict()
      .refine((rule) => rule.max !== undefined || rule.regression !== undefined, {
        error: 'A budget rule must set max or regression.',
      });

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

  function metricBudgetShape(metrics: readonly { key: string; parse: UnitParser }[]): ZodTypes.ZodRawShape {
    return Object.fromEntries(
      metrics.map((metric) => [metric.key, metricBudgetSchema(metric.parse).optional()]),
    );
  }

  const budgetsSchema = z
    .object({
      ...metricBudgetShape(AUDIT_METRICS),
      a11y: a11yBudgetSchema.optional(),
    })
    .strict() as unknown as ZodTypes.ZodType<BudgetSet>;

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
      .refine(
        (auth) => auth.header !== undefined || (auth.cookies !== undefined && auth.cookies.length > 0),
        {
          error: 'Cookie auth must set header or a non-empty cookies list.',
        },
      ),
  ]);

  const apiBudgetsSchema = z
    .object(metricBudgetShape(API_METRICS))
    .strict() as unknown as ZodTypes.ZodType<ApiBudgetSet>;

  const probeBudgetsSchema = z
    .object(metricBudgetShape(PROBE_METRICS))
    .strict() as unknown as ZodTypes.ZodType<ProbeBudgetSet>;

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
  ) as unknown as ZodTypes.ZodType<ActionBudgetSet>;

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
  ]) as unknown as ZodTypes.ZodType<ConfigAction>;

  return z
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
        config.urls.length > 0 ||
        config.api.length > 0 ||
        config.probe.length > 0 ||
        config.actions.length > 0,
      {
        error: 'Set at least one page URL, API endpoint, probe target or action.',
        path: ['urls'],
      },
    )
    .refine((config) => new Set(config.actions.map((action) => action.name)).size === config.actions.length, {
      error: 'Action names must be unique.',
      path: ['actions'],
    });
}
