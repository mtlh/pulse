import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expandEnv, resolveAuthHeaders } from './auth.js';
import { findChromeBinary } from './chrome.js';
import { launchChromeWithFallback, type ChromeInstance } from './runner.js';
import type { ActionMetrics, ActionResult, PageExpectation, ResolvedAction, UiStep } from './types.js';
import { errorMessage } from './util/errors.js';
import { isRecord } from './util/guards.js';
import { median } from './util/median.js';

/**
 * Consumer-defined actions (`ui`, `command`, and programmatic `custom`).
 *
 * The consumer declares what to run; Pulse owns everything around it: N
 * sequential runs with retries, per-metric medians, present-metric tracking,
 * baselines, budgets, reporting and exit codes (see `compare.ts`,
 * `baseline.ts` and `report.ts`). A run returns a bag of named numbers —
 * step timings for a UI sequence, `duration` plus whatever a command
 * reported, or anything a custom executor measures with its own driver
 * (Playwright, an Electron launcher, a native bench binary, …). Pulse never
 * interprets the numbers; budgets in the config give them meaning.
 */

export interface CustomActionContext {
  name: string;
  /** Zero-based measured-run index. */
  runIndex: number;
  /** Zero-based attempt within the run (retries re-run the same index). */
  attempt: number;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

/** A programmatic action. `execute` returns a metric bag, or one number for `{ duration }`. */
export interface CustomActionDefinition {
  name: string;
  label?: string;
  kind?: 'custom';
  runs: number;
  timeoutMs?: number;
  retries?: number;
  execute: (context: CustomActionContext) => Promise<ActionMetrics | number>;
}

const DEFAULT_CUSTOM_TIMEOUT_MS = 30_000;

/** Keeps only finite, non-negative numeric entries; anything else is a definition error. */
function sanitizeMetrics(raw: ActionMetrics, name: string): ActionMetrics {
  const metrics: ActionMetrics = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`action "${name}" returned invalid metric "${key}": must be a finite number >= 0`);
    }
    metrics[key] = value;
  }
  return metrics;
}

/** Metric keys present in at least one sample, in first-seen order. */
export function presentActionMetrics(samples: readonly ActionMetrics[]): string[] {
  const present: string[] = [];
  for (const sample of samples) {
    for (const key of Object.keys(sample)) {
      if (!present.includes(key)) present.push(key);
    }
  }
  return present;
}

/** Median of the present values per metric; metrics missing from a sample do not count as 0. */
export function medianActionMetrics(samples: readonly ActionMetrics[]): ActionMetrics {
  const metrics: ActionMetrics = {};
  for (const key of presentActionMetrics(samples)) {
    metrics[key] = median(samples.flatMap((sample) => (Object.hasOwn(sample, key) ? [sample[key]] : [])));
  }
  return metrics;
}

/**
 * Parses a JSON metric bag: a flat `{ coldStart: 412 }` object or
 * `{ metrics: { … } }`. Non-numeric entries are ignored; returns undefined
 * when the text is not a JSON object with at least one usable metric.
 */
export function parseActionMetricBag(text: string): ActionMetrics | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const source = isRecord(parsed.metrics) ? parsed.metrics : parsed;
  const metrics: ActionMetrics = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) metrics[key] = value;
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

interface BenchmarkSpec {
  name: string;
  label: string;
  kind: ActionResult['kind'];
  url?: string;
  runs: number;
  retries: number;
  timeoutMs: number;
  execute: (runIndex: number, attempt: number) => Promise<ActionMetrics>;
}

/**
 * Runs one action `runs` times (sequentially, like every other Pulse target),
 * retrying a failed run up to `retries` extra attempts, and reduces the
 * samples to per-metric medians. A run that cannot produce metrics at all
 * throws, so the caller reports an audit error rather than a fast fake result.
 */
async function benchmarkAction(spec: BenchmarkSpec): Promise<ActionResult> {
  if (!Number.isInteger(spec.runs) || spec.runs < 1) {
    throw new Error(`action "${spec.name}" runs must be a positive integer, received ${spec.runs}`);
  }

  const samples: ActionMetrics[] = [];
  for (let runIndex = 0; runIndex < spec.runs; runIndex += 1) {
    let lastError: unknown;
    let sample: ActionMetrics | undefined;
    for (let attempt = 0; attempt <= spec.retries; attempt += 1) {
      try {
        const raw = await withTimeout(
          spec.execute(runIndex, attempt),
          spec.timeoutMs,
          `action "${spec.name}" run ${runIndex + 1}`,
        );
        sample = sanitizeMetrics(raw, spec.name);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!sample) {
      throw new Error(
        `action "${spec.name}" failed on run ${runIndex + 1} after ${spec.retries + 1} attempt(s): ${errorMessage(lastError)}`,
      );
    }
    samples.push(sample);
  }

  const presentMetrics = presentActionMetrics(samples);
  return {
    name: spec.name,
    label: spec.label,
    kind: spec.kind,
    ...(spec.url ? { url: spec.url } : {}),
    runs: spec.runs,
    capturedAt: new Date().toISOString(),
    metrics: medianActionMetrics(samples),
    samples,
    presentMetrics,
    ...(presentMetrics.length === 0
      ? {
          diagnosis: `action "${spec.name}" produced no metrics in any run; check the executor returns numbers`,
        }
      : {}),
  };
}

/** Runs a consumer-supplied executor `runs` times and medians the metric bags. */
export async function runCustomAction(
  definition: CustomActionDefinition,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ActionResult> {
  return benchmarkAction({
    name: definition.name,
    label: definition.label ?? definition.name,
    kind: 'custom',
    runs: definition.runs,
    retries: definition.retries ?? 0,
    timeoutMs: definition.timeoutMs ?? DEFAULT_CUSTOM_TIMEOUT_MS,
    execute: async (runIndex, attempt) =>
      normalizeBag(
        await definition.execute({
          name: definition.name,
          runIndex,
          attempt,
          timeoutMs: definition.timeoutMs ?? DEFAULT_CUSTOM_TIMEOUT_MS,
          env,
        }),
      ),
  });
}

function normalizeBag(raw: ActionMetrics | number): ActionMetrics {
  return typeof raw === 'number' ? { duration: raw } : raw;
}

// ---------------------------------------------------------------------------
// UI actions: declarative Puppeteer steps in headless Chrome.
// ---------------------------------------------------------------------------

/** Structural subset of a Puppeteer page; keeps the heavy types out of this module. */
interface UiPage {
  setViewport(viewport: { width: number; height: number }): Promise<void>;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  goto(
    url: string,
    options: { waitUntil: string; timeout: number },
  ): Promise<{ status?: () => number } | null>;
  click(selector: string, options: { timeout: number }): Promise<void>;
  type(selector: string, text: string, options: { timeout: number }): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  waitForFunction(predicate: string, options: { timeout: number }): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  url(): string;
  close(): Promise<void>;
}

interface UiBrowser {
  newPage(): Promise<UiPage>;
  disconnect(): void;
}

interface UiPuppeteerModule {
  connect(options: { browserURL: string }): Promise<UiBrowser>;
}

export interface UiActionDeps {
  launchChrome?: (chromePath: string) => Promise<ChromeInstance>;
  loadPuppeteer?: () => Promise<UiPuppeteerModule>;
}

function loadUiPuppeteer(): Promise<UiPuppeteerModule> {
  return import('puppeteer-core').then((module) => module.default as unknown as UiPuppeteerModule);
}

const DEFAULT_STEP_METRICS: Record<UiStep['action'], string> = {
  navigate: 'navigation',
  click: 'click',
  fill: 'fill',
  press: 'press',
  waitFor: 'waitFor',
  waitForText: 'waitForText',
  waitForUrl: 'waitForUrl',
  scroll: 'scroll',
  wait: 'wait',
};

function defaultMetricFor(step: UiStep): string {
  return DEFAULT_STEP_METRICS[step.action];
}

function viewportFor(preset: ResolvedAction['preset']): { width: number; height: number } {
  return preset === 'desktop' ? { width: 1280, height: 800 } : { width: 390, height: 844 };
}

function expectedStatusFor(status: number, expect: number | number[]): boolean {
  return (Array.isArray(expect) ? expect : [expect]).includes(status);
}

async function assertUiExpectation(
  target: ResolvedAction,
  page: UiPage,
  mainStatus: number | undefined,
): Promise<void> {
  const expect: PageExpectation | undefined = target.expect;
  if (!expect) return;

  const failures: string[] = [];
  const finalUrl = page.url();
  let finalPath: string | undefined;
  try {
    finalPath = new URL(finalUrl).pathname;
  } catch {
    finalPath = undefined;
  }

  if (expect.finalUrl !== undefined && finalUrl !== expect.finalUrl) {
    failures.push(`expected final URL ${expect.finalUrl}, got ${finalUrl}`);
  }
  if (expect.finalPath !== undefined && finalPath !== expect.finalPath) {
    failures.push(`expected final path ${expect.finalPath}, got ${finalPath ?? finalUrl}`);
  }
  if (expect.notFinalPath !== undefined && finalPath === expect.notFinalPath) {
    failures.push(`final path is ${expect.notFinalPath} (looks like a sign-in redirect)`);
  }
  if (expect.status !== undefined) {
    if (mainStatus === undefined) failures.push('main-document status was not reported');
    else if (!expectedStatusFor(mainStatus, expect.status)) {
      failures.push(`expected main-document status ${String(expect.status)}, got ${mainStatus}`);
    }
  }
  if (expect.textIncludes !== undefined) {
    const text = await page.evaluate(`document.body ? document.body.innerText : ''`).catch(() => '');
    if (typeof text !== 'string' || !text.includes(expect.textIncludes)) {
      failures.push(`body text does not include "${expect.textIncludes}"`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`ui action "${target.name}" did not land on the intended page: ${failures.join('; ')}`);
  }
}

/** Executes one step; returns the main-document status for a navigate step. */
async function runUiStep(
  step: UiStep,
  page: UiPage,
  target: ResolvedAction,
  env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
  const stepTimeout = target.timeoutMs;
  switch (step.action) {
    case 'navigate': {
      const url = step.url ?? target.url;
      if (!url) throw new Error(`ui action "${target.name}" has a navigate step with no URL`);
      const response = await page.goto(url, {
        waitUntil: step.waitUntil ?? 'load',
        timeout: stepTimeout,
      });
      return response?.status?.();
    }
    case 'click':
      await page.click(step.selector, { timeout: stepTimeout });
      return;
    case 'fill':
      await page.click(step.selector, { timeout: stepTimeout }).catch(() => undefined);
      await page.type(step.selector, expandEnv(step.value, env), { timeout: stepTimeout });
      return;
    case 'press':
      await page.keyboard.press(step.key);
      return;
    case 'waitFor':
      await page.waitForSelector(step.selector, { timeout: step.timeoutMs ?? stepTimeout });
      return;
    case 'waitForText':
      await page.waitForFunction(
        `document.body && document.body.innerText.includes(${JSON.stringify(step.text)})`,
        {
          timeout: step.timeoutMs ?? stepTimeout,
        },
      );
      return;
    case 'waitForUrl':
      await page.waitForFunction(`location.href.includes(${JSON.stringify(step.includes)})`, {
        timeout: step.timeoutMs ?? stepTimeout,
      });
      return;
    case 'scroll':
      if (step.selector) {
        await page.evaluate(`document.querySelector(${JSON.stringify(step.selector)})?.scrollIntoView()`);
      } else {
        await page.evaluate(`window.scrollTo(0, ${Math.round(step.y ?? 0)})`);
      }
      return;
    case 'wait':
      await new Promise((resolve) => {
        setTimeout(resolve, step.ms);
      });
      return;
    default:
      throw new Error(`unknown ui step action: ${JSON.stringify(step)}`);
  }
}

/**
 * Runs a declarative UI action: launch Chrome once, then for each measured
 * run open a fresh page, apply auth headers, execute the steps in order and
 * time every step. An implicit `navigate` to the target URL runs first
 * unless the first step is itself a navigation.
 */
export async function runUiAction(
  target: ResolvedAction,
  env: NodeJS.ProcessEnv = process.env,
  deps: UiActionDeps = {},
): Promise<ActionResult> {
  const binary = findChromeBinary();
  if (!binary.path) throw new Error(binary.detail);
  const launch = deps.launchChrome ?? ((chromePath: string) => launchChromeWithFallback(chromePath));
  const loadPuppeteer = deps.loadPuppeteer ?? loadUiPuppeteer;

  const headers = target.auth ? resolveAuthHeaders(target.auth, env) : undefined;
  // Resolve secrets before launching anything, like the page runner does.
  const stepsResolved = target.steps ?? [];
  for (const step of stepsResolved) {
    if (step.action === 'fill') expandEnv(step.value, env);
  }

  const chrome = await launch(binary.path).catch((error: unknown) => {
    throw new Error(
      `Could not launch Chrome at ${binary.path} for ui action "${target.name}": ${errorMessage(error)}`,
    );
  });
  try {
    const puppeteer = await loadPuppeteer();
    const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${chrome.port}` });
    try {
      return await benchmarkAction({
        name: target.name,
        label: target.label,
        kind: 'ui',
        url: target.url,
        runs: target.runs,
        retries: target.retries,
        timeoutMs: target.timeoutMs,
        execute: async () => {
          const page = await browser.newPage();
          const metrics: ActionMetrics = {};
          let mainStatus: number | undefined;
          const started = performance.now();
          try {
            await page.setViewport(viewportFor(target.preset));
            if (headers) await page.setExtraHTTPHeaders(headers);

            const implicitNavigate = stepsResolved[0]?.action !== 'navigate';
            const steps: UiStep[] = implicitNavigate
              ? [{ action: 'navigate', url: target.url }, ...stepsResolved]
              : stepsResolved;

            for (const step of steps) {
              const stepStart = performance.now();
              const status = await runUiStep(step, page, target, env);
              if (status !== undefined) mainStatus = status;
              metrics[step.metric ?? defaultMetricFor(step)] = performance.now() - stepStart;
            }

            if (target.expect) {
              await assertUiExpectation(target, page, mainStatus);
            }
          } finally {
            await page.close().catch(() => undefined);
          }
          metrics.duration = performance.now() - started;
          return metrics;
        },
      });
    } finally {
      browser.disconnect();
    }
  } finally {
    try {
      await chrome.kill();
    } catch {
      // The browser is gone either way; a kill failure must not mask the result.
    }
  }
}

// ---------------------------------------------------------------------------
// Command actions: run a shell command, time it, harvest a JSON metric bag.
// ---------------------------------------------------------------------------

function substituteActionPlaceholders(
  value: string,
  substitutions: Record<string, string>,
  env: NodeJS.ProcessEnv,
): string {
  let result = value;
  for (const [name, replacement] of Object.entries(substitutions)) {
    result = result.split(`\${${name}}`).join(replacement);
  }
  return expandEnv(result, env);
}

function killCommandTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('error', () => child.kill('SIGKILL'));
  } else {
    child.kill('SIGKILL');
  }
}

function metricBagFromStdout(stdout: string): ActionMetrics | undefined {
  const whole = parseActionMetricBag(stdout.trim());
  if (whole) return whole;
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = parseActionMetricBag(lines[index] ?? '');
    if (parsed) return parsed;
  }
  return undefined;
}

async function runCommandOnce(
  target: ResolvedAction,
  metricsFile: string,
  runIndex: number,
  env: NodeJS.ProcessEnv,
): Promise<ActionMetrics> {
  const substitutions = {
    PULSE_ACTION_METRICS_FILE: metricsFile,
    PULSE_ACTION_INDEX: String(runIndex),
  };
  const command = substituteActionPlaceholders(target.command ?? '', substitutions, env);
  const args = target.args.map((arg) => substituteActionPlaceholders(arg, substitutions, env));
  const extraEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(target.env)) {
    extraEnv[name] = substituteActionPlaceholders(value, substitutions, env);
  }
  const cwd = target.cwd ? substituteActionPlaceholders(target.cwd, substitutions, env) : undefined;

  await writeFile(metricsFile, '', 'utf8');
  const started = performance.now();
  const child = spawn(command, args, {
    cwd,
    env: {
      ...env,
      ...extraEnv,
      PULSE_ACTION_METRICS_FILE: metricsFile,
      PULSE_ACTION_INDEX: String(runIndex),
    },
    shell: false,
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-100_000);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-1000);
  });

  const outcome = await new Promise<{ code: number | string | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      killCommandTree(child);
      reject(new Error(`command action "${target.name}" timed out after ${target.timeoutMs}ms`));
    }, target.timeoutMs);
    timer.unref();
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(
        new Error(`command action "${target.name}" could not launch ${command}: ${errorMessage(error)}`),
      );
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });

  const duration = performance.now() - started;
  if (outcome.code !== 0) {
    throw new Error(
      `command action "${target.name}" exited with code ${String(outcome.code)}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`,
    );
  }

  let metrics: ActionMetrics | undefined;
  try {
    const text = await readFile(metricsFile, 'utf8');
    if (text.trim()) metrics = parseActionMetricBag(text);
  } catch {
    metrics = undefined;
  }
  metrics ??= metricBagFromStdout(stdout);

  return { ...(metrics ?? {}), duration };
}

/** Runs a command action `runs` times, harvesting `duration` plus any reported metrics. */
export async function runCommandAction(
  target: ResolvedAction,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ActionResult> {
  const sessionDir = await mkdtemp(path.join(tmpdir(), 'pulse-action-'));
  try {
    return await benchmarkAction({
      name: target.name,
      label: target.label,
      kind: 'command',
      url: target.url,
      runs: target.runs,
      retries: target.retries,
      timeoutMs: target.timeoutMs,
      execute: async (runIndex) =>
        runCommandOnce(target, path.join(sessionDir, `run-${runIndex}.json`), runIndex, env),
    });
  } finally {
    await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
