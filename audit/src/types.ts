/** The one preset list: validation, baselines and the CLI all read it. */
export const PRESETS = ['mobile', 'desktop'] as const;
export type Preset = (typeof PRESETS)[number];
/**
 * How to warm the browser before the measured runs:
 * - `navigate` loads the page once in a plain Chrome tab (default, cheapest),
 * - `full` runs and discards a complete Lighthouse audit (legacy behaviour),
 * - `none` starts measuring on a cold browser.
 */
export type WarmupMode = 'full' | 'navigate' | 'none';
/** How a page result was produced. `fast` is the opt-in cheap pre-check. */
export type AuditMethod = 'lighthouse' | 'fast';
export type Severity = 'error' | 'warn';
export type Status = 'pass' | 'fail' | 'warn';
export type A11yImpact = 'critical' | 'serious' | 'moderate' | 'minor';
/** The one HTTP method list: validation, baselines and the schema all read it. */
export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export type ApiMetricKey = 'ttfb' | 'duration' | 'bytes';
export type ProbeMetricKey =
  'windowVisible' | 'viewLoading' | 'revealed' | 'loadComplete' | 'loadingToReveal' | 'domReady';

export interface BearerAuth {
  type: 'bearer';
  token: string;
}

export interface BasicAuth {
  type: 'basic';
  username: string;
  password: string;
}

export interface CookieSpec {
  name: string;
  value: string;
}

/**
 * Cookie auth for signed-in surfaces that authenticate with a cookie rather
 * than an `Authorization` header (for example a demo-mode or session cookie).
 * Either a raw Cookie header value (`header: "session=…; theme=…"`) or a list
 * of individual cookies is accepted; values support the same `${ENV_VAR}`
 * expansion and allowlist discipline as bearer/basic auth. The resolved value
 * is sent as a `Cookie` header and is never written to a report or baseline.
 */
export interface CookieAuth {
  type: 'cookie';
  header?: string;
  cookies?: CookieSpec[];
}

/** Auth is resolved from the environment at run time; it is never written to a report. */
export type AuthConfig = BearerAuth | BasicAuth | CookieAuth;

/**
 * What the page target must actually turn out to be. Without this a gated
 * route that redirects to a sign-in page can audit the login page and look
 * green. Expectations are checked against the final URL Lighthouse reports,
 * the main-document status, and (when `textIncludes` is set) the body text of
 * one pre-run navigation in the same browser.
 */
export interface PageExpectation {
  /** Exact final URL after redirects, e.g. `https://app.example.com/dashboard`. */
  finalUrl?: string;
  /** Exact final pathname, e.g. `/dashboard`. */
  finalPath?: string;
  /** Final pathname must not be this, e.g. `/login`. */
  notFinalPath?: string;
  /** Substring that must appear in the page's visible body text. */
  textIncludes?: string;
  /** Main-document HTTP status, one code or a list of codes. */
  status?: number | number[];
}

export interface BudgetRule {
  /** Absolute ceiling. Fails when exceeded (unless it is not also a regression). */
  max?: number;
  /** Percentage change versus baseline that is allowed before failing. */
  regression?: number;
  severity?: Severity;
}

export interface ApiBudgetSet {
  ttfb?: BudgetRule;
  duration?: BudgetRule;
  bytes?: BudgetRule;
}

export interface A11yBudget {
  severity?: Severity;
  /** Maximum total violation nodes. */
  maxViolations?: number;
  /** Maximum violation nodes that were not present in the baseline. */
  maxNew?: number;
  /** Maximum new violation nodes per axe impact level. */
  maxNewByImpact?: Partial<Record<A11yImpact, number>>;
  /** axe rule ids to remove before comparing. */
  ignoreRules?: string[];
}

export interface BudgetSet {
  lcp?: BudgetRule;
  cls?: BudgetRule;
  tbt?: BudgetRule;
  fcp?: BudgetRule;
  ttfb?: BudgetRule;
  js?: BudgetRule;
  css?: BudgetRule;
  fonts?: BudgetRule;
  images?: BudgetRule;
  total?: BudgetRule;
  requests?: BudgetRule;
  failedRequests?: BudgetRule;
  thirdPartyBytes?: BudgetRule;
  thirdPartyRequests?: BudgetRule;
  longTasks?: BudgetRule;
  thirdPartyMainThread?: BudgetRule;
  consoleErrors?: BudgetRule;
  a11y?: A11yBudget;
}

export interface ProbeBudgetSet {
  windowVisible?: BudgetRule;
  viewLoading?: BudgetRule;
  domReady?: BudgetRule;
  revealed?: BudgetRule;
  loadComplete?: BudgetRule;
  loadingToReveal?: BudgetRule;
}

export interface PageTarget {
  url: string;
  preset?: Preset;
  runs?: number;
  timeoutMs?: number;
  auth?: AuthConfig;
  budgets?: Partial<BudgetSet>;
  /** Guard that the audited page is the intended page, not a sign-in redirect. */
  expect?: PageExpectation;
}

/**
 * How Pulse reads a probe target's trace file. The probe command writes one
 * file per run (its path is substituted for `${PULSE_PROBE_TRACE_FILE}`);
 * `jsonl` marks are one JSON object per line, optionally prefixed, and
 * `marks` maps Pulse probe metrics to the trace event names that produced
 * them. `json` expects a flat `{ metric: number }` object (or `{ metrics }`).
 */
export interface ProbeTraceConfig {
  format?: 'jsonl' | 'json';
  /** Line prefix stripped before JSON parsing, e.g. `OLANTIS-TRACE `. */
  prefix?: string;
  /** Field holding the event name. Defaults to `event`. */
  eventField?: string;
  /** Probe metric -> trace event name. `loadingToReveal` is derived. */
  marks?: Partial<Record<ProbeMetricKey, string>>;
}

/**
 * A generic external probe: Pulse launches `command` `runs` times, collects
 * the trace file each run writes, and budgets the milestone timings through
 * the same registry as pages and APIs. Electron shells are the motivating
 * case (launch the app binary with tracing on and map its startup marks),
 * but any command that can emit a trace file works. Reserved placeholders
 * `${PULSE_PROBE_TRACE_FILE}`, `${PULSE_PROBE_PROFILE_DIR}` and
 * `${PULSE_PROBE_INDEX}` are substituted in `command`, `args` and `env`
 * before normal `${ENV_VAR}` expansion. Resolved values are never reported.
 */
export interface ProbeTarget {
  /** Stable baseline identity. Defaults to `probe-<index>` when omitted. */
  name?: string;
  /** The URL this probe loads, reported alongside the timings. */
  url?: string;
  /** Executable to launch. Quote paths with spaces when using `args`. */
  command: string;
  args?: string[];
  /** Extra environment for the command; values support `${ENV_VAR}` expansion. */
  env?: Record<string, string>;
  /** Working directory for the command. Defaults to the current directory. */
  cwd?: string;
  runs?: number;
  timeoutMs?: number;
  /** Give every run a brand-new profile directory (first-launch timings). */
  freshProfile?: boolean;
  trace?: ProbeTraceConfig;
  /** Trace event name(s) that mean "this run is complete"; polling stops then. */
  waitForMarks?: string[];
  budgets?: Partial<ProbeBudgetSet>;
}

export interface ApiTarget {
  url: string;
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  auth?: AuthConfig;
  runs?: number;
  timeoutMs?: number;
  /** Exact status code, or list of exact codes, that count as success. Defaults to 2xx–3xx. */
  expectStatus?: number | number[];
  budgets?: Partial<ApiBudgetSet>;
}

/**
 * Consumer-defined actions: the consumer declares *what* to measure (a page
 * load, an API call, an Electron launch, a sequence of UI steps, a shell
 * command, or — programmatically — arbitrary code) and Pulse owns the rest:
 * N runs, the median, the baseline, budgets, reporting and the exit code.
 *
 * `page`, `api` and `probe` actions are aliases that resolve into the existing
 * `urls`/`api`/`probe` pipelines (so their baselines and reports are
 * unchanged). `ui` and `command` actions produce a generic numeric metric bag
 * that is budgeted through the same machinery. Programmatic consumers can
 * define a `custom` action (see `CustomActionDefinition`) for drivers Pulse
 * does not ship, such as Playwright's Electron launcher.
 */
export type ActionKind = 'page' | 'api' | 'probe' | 'ui' | 'command' | 'custom';
/** The generic kinds that produce a metric bag (the rest alias the page/api/probe pipelines). */
export type GenericActionKind = Extract<ActionKind, 'ui' | 'command' | 'custom'>;

/** Output format for a generic action metric, mirroring `ValueFormat`. */
export type ActionValueFormat = 'ms' | 'score' | 'bytes' | 'count';

export interface ActionBudgetRule extends BudgetRule {
  /** Display label for the metric. Defaults to the metric key. */
  label?: string;
  /** How to format values. Defaults to `ms` (action metrics are timings unless declared). */
  format?: ActionValueFormat;
}

/** Budgets for a generic action: metric name -> rule. Metric names are consumer-defined. */
export type ActionBudgetSet = Record<string, ActionBudgetRule>;

/**
 * One declarative UI step, executed in Chrome via Puppeteer. Each step's
 * duration is recorded under `metric` (default: the step's action name;
 * repeats of a default name overwrite, so name metrics you budget on).
 * `duration` for the whole run is always recorded.
 */
export type UiStep =
  | {
      action: 'navigate';
      url?: string;
      waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0';
      metric?: string;
    }
  | { action: 'click'; selector: string; metric?: string }
  | { action: 'fill'; selector: string; value: string; metric?: string }
  | { action: 'press'; key: string; metric?: string }
  | { action: 'waitFor'; selector: string; timeoutMs?: number; metric?: string }
  | { action: 'waitForText'; text: string; timeoutMs?: number; metric?: string }
  | { action: 'waitForUrl'; includes: string; timeoutMs?: number; metric?: string }
  | { action: 'scroll'; selector?: string; y?: number; metric?: string }
  | { action: 'wait'; ms: number; metric?: string };

/** Shared envelope for every config-declared action. */
interface ActionEnvelope {
  /** Stable identity: baseline key and report heading. Required and unique. */
  name: string;
  /** Human-readable label shown in reports. Defaults to `name`. */
  label?: string;
  runs?: number;
  timeoutMs?: number;
}

export interface PageAction extends ActionEnvelope {
  kind: 'page';
  url: string;
  preset?: Preset;
  auth?: AuthConfig;
  expect?: PageExpectation;
  budgets?: Partial<BudgetSet>;
}

export interface ApiAction extends ActionEnvelope {
  kind: 'api';
  url: string;
  method?: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  auth?: AuthConfig;
  expectStatus?: number | number[];
  budgets?: Partial<ApiBudgetSet>;
}

export interface ProbeAction extends ActionEnvelope, Omit<ProbeTarget, 'name' | 'budgets'> {
  kind: 'probe';
  budgets?: Partial<ProbeBudgetSet>;
}

export interface UiAction extends ActionEnvelope {
  kind: 'ui';
  /** Starting URL; a `navigate` step without `url` returns here. */
  url: string;
  preset?: Preset;
  auth?: AuthConfig;
  /** Guard checked after the steps finish (final URL / status / body text). */
  expect?: PageExpectation;
  steps: UiStep[];
  budgets?: ActionBudgetSet;
}

/**
 * A shell command run `runs` times. Wall-clock `duration` is always recorded;
 * the command may also emit a JSON metric bag (`{ "coldStart": 412 }` or
 * `{ "metrics": { … } }`) to `${PULSE_ACTION_METRICS_FILE}` (also exported in
 * the environment) or as a JSON object on stdout. Placeholders in
 * `command`/`args`/`env`: `${PULSE_ACTION_METRICS_FILE}`,
 * `${PULSE_ACTION_INDEX}`; other values support `${ENV_VAR}` expansion.
 */
export interface CommandAction extends ActionEnvelope {
  kind: 'command';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  budgets?: ActionBudgetSet;
}

/** An action as declared in `.pulse.json`. `custom` actions are programmatic only. */
export type ConfigAction = PageAction | ApiAction | ProbeAction | UiAction | CommandAction;

/** A generic (ui/command/custom) action after global runs/timeout/budgets are applied. */
export interface ResolvedAction {
  name: string;
  label: string;
  kind: GenericActionKind;
  url?: string;
  preset?: Preset;
  auth?: AuthConfig;
  expect?: PageExpectation;
  steps?: UiStep[];
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  runs: number;
  retries: number;
  timeoutMs: number;
  budgets: ActionBudgetSet;
}

/** One measured run of a generic action: consumer-named metric -> value. */
export type ActionMetrics = Record<string, number>;

export interface ActionResult {
  name: string;
  label: string;
  kind: GenericActionKind;
  /** URL the action started from, when it has one. */
  url?: string;
  runs: number;
  capturedAt: string;
  /** Median of the present values per metric. */
  metrics: ActionMetrics;
  /** One entry per measured run. */
  samples?: ActionMetrics[];
  /** Metrics present in at least one sample. */
  presentMetrics?: string[];
  /** Why the data is missing or thin, when it is. Always shown as a check note. */
  diagnosis?: string;
}

export interface PulseConfig {
  preset: Preset;
  runs: number;
  /** When true an absolute max breach fails even if the metric improved. */
  strict?: boolean;
  /** Extra attempts after a failed Lighthouse run. */
  retries?: number;
  /** Lighthouse maxWaitForLoad, in milliseconds. */
  timeoutMs?: number;
  /** Browser warm-up before the measured runs. Defaults to `navigate`. */
  warmup?: WarmupMode;
  /** Maximum number of page URLs audited at once. Runs for one URL stay sequential. */
  concurrency?: number;
  /** Intended-page guard, resolved per page target (see PageTarget). */
  expect?: PageExpectation;
  urls: (string | PageTarget)[];
  budgets: BudgetSet;
  /** External probes (for example an Electron shell) measured via a trace file. */
  probe?: ProbeTarget[];
  /** Defaults for every probe target; per-target budgets deep-merge over this block. */
  probeBudgets?: ProbeBudgetSet;
  /** Authenticated API endpoints measured with fetch instead of Lighthouse. */
  api?: ApiTarget[];
  /** Defaults for every API endpoint; per-target budgets deep-merge over this block. */
  apiBudgets?: ApiBudgetSet;
  /**
   * Consumer-defined actions. `page`/`api`/`probe` kinds resolve into the
   * lists above; `ui`/`command` kinds run here and share one generic
   * median/baseline/budget pipeline. A config needs at least one target of
   * any kind (page URL, API endpoint, probe or action).
   */
  actions?: ConfigAction[];
  /** Defaults for every generic action budget; per-action budgets merge over this block. */
  actionBudgets?: ActionBudgetSet;
  report: {
    outDir: string;
  };
}

/** A page target after global preset/runs/budgets and its auth block are applied. */
export interface ResolvedPageConfig extends PulseConfig {
  auth?: AuthConfig;
  expect?: PageExpectation;
}

/** A probe target after global runs/timeout and budget defaults are applied. */
export interface ResolvedProbeTarget {
  name: string;
  url?: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  runs: number;
  retries: number;
  timeoutMs: number;
  freshProfile: boolean;
  trace: Required<Pick<ProbeTraceConfig, 'format'>> & ProbeTraceConfig;
  waitForMarks: string[];
  budgets: ProbeBudgetSet;
}

/** An API target after global runs/timeout/auth and budget defaults are applied. */
export interface ResolvedApiTarget {
  url: string;
  method: HttpMethod;
  headers?: Record<string, string>;
  body?: string;
  auth?: AuthConfig;
  runs: number;
  retries: number;
  timeoutMs: number;
  expectStatus?: number | number[];
  budgets: ApiBudgetSet;
}

export interface A11yNode {
  selector: string;
  snippet?: string;
  impact?: A11yImpact;
  failureSummary?: string;
}

export interface A11yViolation {
  id: string;
  title: string;
  impact: A11yImpact;
  nodes: A11yNode[];
}

export interface RequestSummary {
  url: string;
  resourceType: string;
  bytes: number;
  thirdParty: boolean;
  /** HTTP status code, when the browser reported one. */
  statusCode?: number;
  /** True for a 4xx/5xx response or a transport failure. */
  failed?: boolean;
}

export interface LcpElement {
  selector: string;
  url?: string;
  snippet?: string;
}

export interface LongTaskDetail {
  /** Script URL the task was attributed to, when Lighthouse could resolve one. */
  url?: string;
  startTime: number;
  duration: number;
}

export interface ThirdPartyCpu {
  entity: string;
  mainThreadTime: number;
  transferSize: number;
}

/** One unique browser console error, as reported by Lighthouse. */
export interface ConsoleError {
  description: string;
  url?: string;
  /** Zero-indexed, as reported by Lighthouse. */
  line?: number;
  /** Zero-indexed, as reported by Lighthouse. */
  column?: number;
}

export interface AuditMetrics {
  lcp: number;
  cls: number;
  tbt: number;
  fcp: number;
  ttfb: number;
  js: number;
  css: number;
  fonts: number;
  images: number;
  total: number;
  requests: number;
  failedRequests: number;
  thirdPartyBytes: number;
  thirdPartyRequests: number;
  /** Main-thread tasks of at least 50 ms. */
  longTasks: number;
  /** Main-thread CPU time attributed to third parties, in milliseconds. */
  thirdPartyMainThread: number;
  consoleErrors: number;
  violations: number;
}

export interface ProbeMetrics {
  /** Spawn -> window visible, ms. 0 when the mark was never seen. */
  windowVisible: number;
  /** Spawn -> embedded view starts loading, ms. */
  viewLoading: number;
  /** Spawn -> embedded view DOM ready, ms. */
  domReady: number;
  /** Spawn -> app content revealed, ms. */
  revealed: number;
  /** Spawn -> load complete, ms. */
  loadComplete: number;
  /** View loading -> revealed, ms (derived per sample). */
  loadingToReveal: number;
}

export interface ProbeResult {
  name: string;
  /** URL the probe loads, when the target declares one. */
  url?: string;
  runs: number;
  capturedAt: string;
  /** Median of the present values per metric; missing metrics stay 0. */
  metrics: ProbeMetrics;
  /** One entry per measured run; only metrics measured in that run are set. */
  samples?: Partial<ProbeMetrics>[];
  /** Metrics present in at least one sample. */
  presentMetrics?: ProbeMetricKey[];
  /** Trace event names seen across runs, in first-seen order. */
  marksSeen?: string[];
  /** Why the data is missing or thin, when it is. Always shown as a check note. */
  diagnosis?: string;
  /** Per-run process exit codes, when the command exited on its own. */
  exitCodes?: (number | string | null)[];
}

export interface AuditResult {
  url: string;
  preset: Preset;
  runs: number;
  capturedAt: string;
  lighthouseVersion?: string;
  chromeVersion?: string;
  /** URL after redirects, as Lighthouse reported it. Missing on v1 baselines. */
  finalUrl?: string;
  /** Main-document HTTP status, when Lighthouse reported one. */
  mainDocumentStatus?: number;
  /** Document title from the pre-run navigation, when a text guard ran. */
  documentTitle?: string;
  /** Whether `expect.textIncludes` was found in the body text. */
  contentMatched?: boolean;
  metrics: AuditMetrics;
  lcpElement?: LcpElement;
  heaviest: RequestSummary[];
  violations: A11yViolation[];
  /** One entry per measured run, warm-up excluded. */
  samples?: AuditMetrics[];
  /** Top 10 third-party requests by bytes. */
  thirdPartyHeaviest?: RequestSummary[];
  /** Top 5 long tasks by duration. */
  longTaskDetails?: LongTaskDetail[];
  /** Up to 10 requests that returned 4xx/5xx or failed in transport. */
  failedRequestDetails?: RequestSummary[];
  /** Top 10 third-party entities by main-thread CPU time. */
  thirdPartyCpu?: ThirdPartyCpu[];
  /** Top 10 unique browser console errors. Absent when none were reported. */
  consoleErrorDetails?: ConsoleError[];
}

export interface ApiMetrics {
  /** Time until response headers arrived, in milliseconds. */
  ttfb: number;
  /** Time until the complete response body was read, in milliseconds. */
  duration: number;
  /** Response body size in bytes. */
  bytes: number;
  status: number;
}

export interface ApiResult {
  url: string;
  method: HttpMethod;
  runs: number;
  capturedAt: string;
  metrics: ApiMetrics;
  /** One entry per measured run. API runs are not warmed up. */
  samples?: ApiMetrics[];
}

export interface BaselineFile {
  version: 3;
  results: Record<string, AuditResult>;
  apiResults?: Record<string, ApiResult>;
  probeResults?: Record<string, ProbeResult>;
  /** Generic action results, keyed by `action::<name>`. */
  actionResults?: Record<string, ActionResult>;
}

export interface Check {
  metric: string;
  label: string;
  value: number;
  formatted: string;
  format: 'ms' | 'score' | 'bytes' | 'count';
  baseline?: number;
  baselineFormatted?: string;
  max?: number;
  delta?: number;
  deltaPct?: number;
  status: Status;
  severity: Severity;
  reason: string;
}

export interface ReportEntry {
  url: string;
  audit: AuditResult;
  baseline: AuditResult | null;
  checks: Check[];
  /** `fast` means Lighthouse was skipped by the opt-in pre-check. */
  method?: AuditMethod;
  /** Budget metrics the fast pre-check actually enforced. */
  enforcedBudgets?: string[];
  /** Axe rules removed before comparison, shown so suppression stays visible. */
  ignoredRules?: string[];
  /** Violation nodes removed by `ignoreRules`. */
  ignoredViolations?: number;
}

export interface ApiReportEntry {
  url: string;
  method: HttpMethod;
  result: ApiResult;
  baseline: ApiResult | null;
  checks: Check[];
}

export interface ProbeReportEntry {
  name: string;
  url?: string;
  result: ProbeResult;
  baseline: ProbeResult | null;
  checks: Check[];
}

export interface ActionReportEntry {
  name: string;
  label: string;
  kind: GenericActionKind;
  url?: string;
  result: ActionResult;
  baseline: ActionResult | null;
  checks: Check[];
}

export interface PulseReport {
  version: string;
  generatedAt: string;
  preset: Preset;
  presets: Preset[];
  runs: number;
  results: ReportEntry[];
  /** Authenticated API timings, kept separate from UI page checks. */
  apiResults?: ApiReportEntry[];
  /** External probe timings (for example an Electron shell), kept separate. */
  probeResults?: ProbeReportEntry[];
  /** Consumer-defined generic actions (ui/command/custom), kept separate. */
  actionResults?: ActionReportEntry[];
  failed: number;
  warned: number;
  passed: number;
}
