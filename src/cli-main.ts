import { access, appendFile } from 'node:fs/promises';
import { Command } from 'commander';
import pc from 'picocolors';
import type { DoctorCheck } from './doctor.js';
import type { ActionReportInput, ApiReportInput, ProbeReportInput, ReportInput } from './report.js';
import type { AuditProgressEvent, AuditSession, AuditTargetSpec } from './runner.js';
import type {
  ActionResult,
  ApiResult,
  AuditResult,
  Preset,
  ProbeResult,
  PulseConfig,
  WarmupMode,
} from './types.js';
import { PRESETS } from './types.js';
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from './util/defaults.js';
import { errorMessage } from './util/errors.js';
import { eventLoopDrains, flushStream } from './util/exit.js';
import { formatGithubOutputs } from './util/github.js';
import { padRight } from './util/text.js';
import { VERSION } from './version.js';

type FailOn = 'error' | 'warn' | 'none';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Config errors are matched by name so the fast paths (--version, --help) never
 * have to import ./config.js, which pulls in zod.
 */
function isConfigError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'PulseConfigError';
}

/**
 * Baseline files are user-editable JSON, so a missing key is a real case even
 * though the record type describes stored entries.
 */
function baselineEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function parseInteger(value: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  // Digits only: Number('') is 0 and Number('0x10') is 16, neither of which
  // is what a user typing an empty or hex flag value meant.
  if (!/^\d+$/.test(value)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(value);
  if (parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseRuns(value: string | undefined): number | undefined {
  return parseInteger(value, '--runs', 1, 10);
}

function parseRetries(value: string | undefined): number | undefined {
  return parseInteger(value, '--retries', 0, 10);
}

function parseTimeout(value: string | undefined): number | undefined {
  return parseInteger(value, '--timeout', 1, MAX_TIMEOUT_MS);
}

function parseConcurrency(value: string | undefined): number | undefined {
  return parseInteger(value, '--concurrency', 1, 8);
}

function parsePreset(value: string | undefined): Preset | undefined {
  if (value === undefined) return undefined;
  if (!(PRESETS as readonly string[]).includes(value)) {
    throw new Error('--preset must be "mobile" or "desktop"');
  }
  return value as Preset;
}

function parseWarmup(value: string | undefined): WarmupMode | undefined {
  if (value === undefined) return undefined;
  if (value !== 'full' && value !== 'navigate' && value !== 'none') {
    throw new Error('--warmup must be "full", "navigate" or "none"');
  }
  return value;
}

/** The positional audit URL bypasses config validation, so check it here too. */
function assertHttpUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`"${value}" is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`"${value}" must use http:// or https://`);
  }
}

function parseFailOn(value: string | undefined, noFail: boolean | undefined): FailOn {
  if (noFail === false) return 'none';
  if (value === undefined) return 'error';
  if (value !== 'error' && value !== 'warn' && value !== 'none') {
    throw new Error('--fail-on must be one of: error, warn, none');
  }
  return value;
}

function metricRow(label: string, measured: string, budget: string): string {
  return `  ${padRight(label, 22)}${padRight(measured, 12)}${budget}`;
}

function formatElapsed(durationMs: number | undefined): string {
  if (durationMs === undefined) return '';
  return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${Math.round(durationMs)}ms`;
}

/** One dim line per phase, so a slow run is visible in the CI log as it happens. */
function auditProgressLine(event: AuditProgressEvent, includeUrl = false): string | undefined {
  const prefix = includeUrl && event.url ? `${event.url} ` : '';
  if (event.phase === 'warmup') {
    return event.status === 'done' ? `${prefix}warm-up ${formatElapsed(event.durationMs)}` : undefined;
  }
  const run = `${event.run}/${event.runs}`;
  if (event.status === 'start') return `${prefix}run ${run}…`;
  if (event.status === 'failed') {
    return `${prefix}run ${run} failed after ${formatElapsed(event.durationMs)}`;
  }
  return `${prefix}run ${run} ${formatElapsed(event.durationMs)}`;
}

const program = new Command();

program
  .name('pulse')
  .description('Performance, accessibility and page-weight budgets that survive CI.')
  .version(VERSION);

program
  .command('init')
  .description('Create a .pulse.json config')
  .argument('[urls...]', 'URLs to audit')
  .option('--from <url>', 'measure this URL and derive the initial budgets')
  .option('--out <path>', 'config path', '.pulse.json')
  .option('--force', 'overwrite an existing config')
  .action(async (urls: string[], options: { from?: string; out: string; force?: boolean }) => {
    const list = urls.length > 0 ? urls : options.from ? [options.from] : [];
    if (list.length === 0) {
      throw new Error('Provide at least one URL, for example: pulse init https://example.com');
    }

    if (!options.force && (await exists(options.out))) {
      throw new Error(`${options.out} already exists. Use --force to overwrite it.`);
    }

    for (const url of list) assertHttpUrl(url);
    if (options.from) assertHttpUrl(options.from);
    if (options.from && urls.length > 0) {
      // Budgets would be measured from --from but written against the
      // positional URLs; refuse the combination instead of mislabelling them.
      throw new Error('Use either positional URLs or --from, not both.');
    }

    const { budgetsFromResult, configSchema, defaultConfig, writeConfig } = await import('./config.js');
    const { formatValue } = await import('./format.js');
    const { AUDIT_METRICS, A11Y_METRIC_LABEL } = await import('./metrics.js');
    const { runAudit } = await import('./runner.js');

    let config = configSchema.parse(defaultConfig(list)) as PulseConfig;

    if (options.from) {
      const measured = await runAudit(options.from, {
        preset: config.preset,
        runs: config.runs,
        retries: config.retries,
        timeoutMs: config.timeoutMs,
        warmup: config.warmup,
      });
      config = { ...config, budgets: budgetsFromResult(measured) };

      const budgets = config.budgets;
      const metrics = measured.metrics;
      const rows = [
        ...AUDIT_METRICS.map((metric) => ({
          label: metric.label,
          value: metrics[metric.key],
          max: budgets[metric.key]?.max,
          format: metric.format,
        })),
        {
          label: A11Y_METRIC_LABEL,
          value: metrics.violations,
          max: budgets.a11y?.maxViolations,
          format: 'count' as const,
        },
      ];

      console.error(
        pc.dim(
          `measured ${options.from} (${config.runs} run${config.runs === 1 ? '' : 's'}, ${config.warmup ?? 'navigate'} warm-up)`,
        ),
      );
      console.log('');
      console.log(pc.dim(`  ${padRight('metric', 22)}${padRight('measured', 12)}budget`));
      for (const row of rows) {
        console.log(
          metricRow(row.label, formatValue(row.value, row.format), formatValue(row.max ?? 0, row.format)),
        );
      }
      console.log('');
    }

    await writeConfig(options.out, config);

    console.log(`${pc.green('created')} ${options.out}`);
    console.log('');
    console.log('Next:');
    console.log(
      `  1. ${pc.bold('npx @mtlh/pulse-audit audit --update-baseline')}  (first run establishes the baseline)`,
    );
    console.log(`  2. Review ${pc.bold('.pulse/report.html')} and tighten the budgets`);
    console.log(`  3. Run ${pc.bold('npx @mtlh/pulse-audit audit')} in CI and keep the baseline`);
  });

program
  .command('audit')
  .description('Audit one or more URLs and compare against a baseline')
  .argument('[url]', 'override the URL from the config')
  .option('-c, --config <path>', 'config path', '.pulse.json')
  .option(
    '-r, --runs <n>',
    'measured runs; UI discards one warm-up, API runs exactly n and both report the median',
  )
  .option('--preset <preset>', 'mobile or desktop')
  .option('--baseline <path>', 'baseline file to compare against')
  .option('--out <dir>', 'report output directory')
  .option('--summary <path>', 'write a Markdown summary to this file (the pulse block is replaced)')
  .option('--retries <n>', 'extra attempts after a failed Lighthouse run or API request')
  .option(
    '--timeout <ms>',
    'Lighthouse maxWaitForLoad and API request timeout in milliseconds (default 45000)',
  )
  .option('--warmup <mode>', 'warm-up before measured runs: navigate, full or none')
  .option('--concurrency <n>', 'audit up to n page URLs at once; runs for one URL stay sequential')
  .option(
    '--base-url <origin>',
    'fetch page, API and UI targets from this origin while keeping canonical config URLs as baseline keys',
  )
  .option(
    '--require-baseline',
    'fail before auditing when a configured target has no comparable baseline entry',
  )
  .option(
    '--start <command>',
    'start a local server with this shell command before auditing and stop it afterwards',
  )
  .option(
    '--wait-for <url>',
    'wait for this URL to respond before auditing (required with --start; may be used alone for an external server)',
  )
  .option(
    '--fast',
    'cheap local pre-check: skip Lighthouse when a11y and size budgets are unchanged (never updates a baseline)',
  )
  .option('--github-output', 'write report-path and counts to $GITHUB_OUTPUT')
  .option('--update-baseline', 'write the audit result to the baseline file')
  .option('--json', 'print the report JSON to stdout; progress and paths go to stderr')
  .option('--quiet', 'suppress the table and paths')
  .option('--fail-on <level>', 'error, warn or none', 'error')
  .option('--no-fail', 'always exit 0, even when budgets fail')
  .action(
    async (
      url: string | undefined,
      options: {
        config: string;
        runs?: string;
        preset?: string;
        baseline?: string;
        out?: string;
        summary?: string;
        retries?: string;
        timeout?: string;
        warmup?: string;
        concurrency?: string;
        baseUrl?: string;
        requireBaseline?: boolean;
        start?: string;
        waitFor?: string;
        fast?: boolean;
        githubOutput?: boolean;
        updateBaseline?: boolean;
        json?: boolean;
        quiet?: boolean;
        failOn?: string;
        fail?: boolean;
      },
    ) => {
      // Load every lazily imported module together: they are independent
      // chunks, and awaiting them one by one serialised their file reads.
      const [
        { runCommandAction, runUiAction },
        { runApiAudit },
        { runProbeAudit },
        {
          actionBaselineKey,
          apiBaselineKey,
          baselineEntryCount,
          baselineKey,
          baselinePath,
          comparableActionBaseline,
          comparableApiBaseline,
          comparableBaseline,
          comparableProbeBaseline,
          lighthouseMajor,
          mergeBaseline,
          probeBaselineKey,
          readBaseline,
          writeBaseline,
        },
        { loadConfig, resolveActions, resolveApiTargets, resolveProbeTargets, resolveTargets, targetUrl },
        { buildReport },
        { writeHtmlReport },
        { writeJsonReport },
        { renderMarkdown, upsertSummary },
        { printReport },
        { auditTargets, createAuditSession },
        { decideFastPath, fastAuditResult, installedLighthouseVersion, measureFast },
        { canonicalizeFromBase, parseBaseUrl, rewriteUiActionForBaseUrl, rewriteUrlToBase },
        { startServer, waitForUrl },
      ] = await Promise.all([
        import('./actions.js'),
        import('./api.js'),
        import('./probe.js'),
        import('./baseline.js'),
        import('./config.js'),
        import('./report.js'),
        import('./reporters/html.js'),
        import('./reporters/json.js'),
        import('./reporters/summary.js'),
        import('./reporters/terminal.js'),
        import('./runner.js'),
        import('./fast.js'),
        import('./base-url.js'),
        import('./server.js'),
      ]);

      if (url !== undefined) assertHttpUrl(url);
      if (options.requireBaseline && options.updateBaseline) {
        throw new Error(
          '--require-baseline cannot be combined with --update-baseline: a job must not record the baseline it compares against.',
        );
      }
      if (options.start !== undefined && options.waitFor === undefined) {
        throw new Error('--start requires --wait-for <url> so Pulse knows when the server is ready.');
      }
      if (options.waitFor !== undefined) assertHttpUrl(options.waitFor);
      const baseUrl = options.baseUrl !== undefined ? parseBaseUrl(options.baseUrl) : undefined;
      const config: PulseConfig = await loadConfig(options.config);

      const runs = parseRuns(options.runs);
      const preset = parsePreset(options.preset);
      const retries = parseRetries(options.retries);
      const timeoutMs = parseTimeout(options.timeout);
      const warmup = parseWarmup(options.warmup);
      const concurrency = parseConcurrency(options.concurrency);
      const failOn = parseFailOn(options.failOn, options.fail);
      const useFast = options.fast === true;

      if (runs !== undefined) config.runs = runs;
      if (preset !== undefined) config.preset = preset;
      if (retries !== undefined) config.retries = retries;
      if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
      if (warmup !== undefined) config.warmup = warmup;
      if (concurrency !== undefined) config.concurrency = concurrency;
      if (options.out !== undefined) config.report.outDir = options.out;
      if (url !== undefined) {
        // Keep the page-level overrides when the override URL is already in the
        // config; a bare string would silently drop its budget block.
        const existing = config.urls.find(
          (target) => (typeof target === 'string' ? target : target.url) === url,
        );
        config.urls = [existing ?? url];
        // A page action for the same URL would resolve into a second audit
        // of it (same baseline key, no shared budgets); the override wins.
        config.actions = (config.actions ?? []).filter(
          (action) => !(action.kind === 'page' && action.url === url),
        );
      }

      const pages = resolveTargets(config);
      const apiTargets = resolveApiTargets(config);
      const probeTargets = resolveProbeTargets(config);
      const actionTargets = resolveActions(config);
      // An explicit CLI override is a global decision: it should win over a
      // page-level preset/runs entry too.
      if (runs !== undefined) {
        for (const page of pages) page.runs = runs;
        for (const target of apiTargets) target.runs = runs;
        for (const target of probeTargets) target.runs = runs;
        for (const target of actionTargets) target.runs = runs;
      }
      if (preset !== undefined) for (const page of pages) page.preset = preset;
      // Like --runs, an explicit CLI timeout is a global decision and wins
      // over per-target timeoutMs.
      if (timeoutMs !== undefined) {
        for (const page of pages) page.timeoutMs = timeoutMs;
        for (const target of apiTargets) target.timeoutMs = timeoutMs;
        for (const target of probeTargets) target.timeoutMs = timeoutMs;
        for (const target of actionTargets) target.timeoutMs = timeoutMs;
      }

      const quiet = options.quiet === true;
      const json = options.json === true;
      const progress = (text: string): void => {
        if (!quiet && !json) console.error(pc.dim(text));
      };
      const warn = (text: string): void => {
        if (!quiet) console.error(pc.yellow(text));
      };
      const writeInfo = (text: string): void => {
        if (quiet) return;
        if (json) console.error(text);
        else console.log(text);
      };

      const baselineFile = options.baseline ?? baselinePath(config.report.outDir);
      const baseline = await readBaseline(baselineFile);

      // A PR job that silently loses main's baseline degrades to absolute
      // budgets only and can pass while regressing. Check every target up
      // front, before any browser or --start server is launched.
      if (options.requireBaseline) {
        const unusable: string[] = [];
        const currentMajor = lighthouseMajor(installedLighthouseVersion());
        for (const page of pages) {
          const pageUrl = targetUrl(page);
          const key = baselineKey(page.preset, pageUrl);
          const entry = baselineEntry(baseline.results, key);
          if (!entry) {
            unusable.push(`page ${page.preset} ${pageUrl}: no baseline entry for "${key}"`);
            continue;
          }
          if (entry.preset !== page.preset || entry.runs !== page.runs) {
            unusable.push(
              `page ${page.preset} ${pageUrl}: baseline is ${entry.preset}, ${entry.runs} run${entry.runs === 1 ? '' : 's'}; config expects ${page.preset}, ${page.runs}`,
            );
            continue;
          }
          const entryMajor = lighthouseMajor(entry.lighthouseVersion);
          if (entryMajor !== null && currentMajor !== null && entryMajor !== currentMajor) {
            unusable.push(
              `page ${page.preset} ${pageUrl}: baseline was captured with Lighthouse ${entry.lighthouseVersion}; current Lighthouse is major ${currentMajor}, so it would be ignored`,
            );
          }
        }
        for (const target of apiTargets) {
          const key = apiBaselineKey(target.method, target.url);
          const entry = baseline.apiResults?.[key];
          if (!entry) {
            unusable.push(`api ${target.method} ${target.url}: no baseline entry for "${key}"`);
          } else if (entry.method !== target.method || entry.runs !== target.runs) {
            unusable.push(
              `api ${target.method} ${target.url}: baseline is ${entry.method}, ${entry.runs} run${entry.runs === 1 ? '' : 's'}; config expects ${target.method}, ${target.runs}`,
            );
          }
        }
        for (const target of probeTargets) {
          const key = probeBaselineKey(target.name);
          const entry = baseline.probeResults?.[key];
          if (!entry) {
            unusable.push(`probe ${target.name}: no baseline entry for "${key}"`);
          } else if (entry.runs !== target.runs) {
            unusable.push(
              `probe ${target.name}: baseline has ${entry.runs} run${entry.runs === 1 ? '' : 's'}; config expects ${target.runs}`,
            );
          }
        }
        for (const target of actionTargets) {
          const key = actionBaselineKey(target.name);
          const entry = baseline.actionResults?.[key];
          if (!entry) {
            unusable.push(`${target.kind} action ${target.name}: no baseline entry for "${key}"`);
          } else if (entry.kind !== target.kind || entry.runs !== target.runs) {
            unusable.push(
              `${target.kind} action ${target.name}: baseline is ${entry.kind}, ${entry.runs} run${entry.runs === 1 ? '' : 's'}; config expects ${target.kind}, ${target.runs}`,
            );
          }
        }
        if (unusable.length > 0) {
          throw new Error(
            `Missing or unusable baseline for --require-baseline (${baselineFile}):\n` +
              unusable.map((item) => `  - ${item}`).join('\n') +
              '\nRun "pulse audit --update-baseline" on the main branch and make that baseline available to this job (see docs/ci.md).',
          );
        }
      }

      if (baselineEntryCount(baseline) === 0) {
        warn(
          `No baseline at ${baselineFile}. Absolute budgets still apply; use --update-baseline to establish one.`,
        );
      }

      const inputs: ReportInput[] = [];
      const apiInputs: ApiReportInput[] = [];
      const probeInputs: ProbeReportInput[] = [];
      const actionInputs: ActionReportInput[] = [];
      const errors: { url: string; message: string }[] = [];

      if (useFast) {
        // Printed even under --quiet/--json: this mode deliberately does not
        // enforce every configured performance budget.
        console.error(
          pc.yellow(
            'warning: --fast runs a cheap pre-check. Performance budgets are not fully enforced; ' +
              'each URL escalates to Lighthouse when a budget is near its limit or cannot be compared. ' +
              '--fast never updates a baseline and is not for CI.',
          ),
        );
      }

      let effectiveConcurrency = Math.min(config.concurrency ?? 1, Math.max(1, pages.length));
      if (useFast && effectiveConcurrency > 1) {
        console.error(pc.yellow('note: --fast runs one URL at a time; ignoring --concurrency for this run.'));
        effectiveConcurrency = 1;
      }

      const includeUrlInProgress = pages.length > 1 || effectiveConcurrency > 1;
      const reportProgress = (event: AuditProgressEvent): void => {
        const line = auditProgressLine(event, includeUrlInProgress);
        if (line !== undefined) progress(line);
      };

      const pageTargets: AuditTargetSpec[] = pages.map((page) => {
        const pageUrl = targetUrl(page);
        const rawBaseline = baselineEntry(baseline.results, baselineKey(page.preset, pageUrl));
        const baseOptions = {
          preset: page.preset,
          runs: page.runs,
          retries: page.retries,
          timeoutMs: page.timeoutMs,
          auth: page.auth,
          expect: page.expect,
          warmup: page.warmup,
          ...(baseUrl !== undefined ? { baseUrl } : {}),
        };

        if (!useFast) {
          return { url: pageUrl, options: baseOptions };
        }

        return {
          url: pageUrl,
          audit: async (session: AuditSession) => {
            try {
              const fetchUrl = baseUrl !== undefined ? rewriteUrlToBase(pageUrl, baseUrl) : pageUrl;
              const precheck = await measureFast({
                url: fetchUrl,
                chromePort: session.port,
                auth: page.auth,
                timeoutMs: page.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
                expectTextIncludes: page.expect?.textIncludes,
              });
              const measurement =
                baseUrl !== undefined
                  ? {
                      ...precheck.measurement,
                      url: pageUrl,
                      ...(precheck.measurement.finalUrl
                        ? {
                            finalUrl: canonicalizeFromBase(precheck.measurement.finalUrl, baseUrl, pageUrl),
                          }
                        : {}),
                    }
                  : precheck.measurement;
              const decision = decideFastPath({
                measurement,
                baseline: rawBaseline ?? null,
                config: page,
                lighthouseVersion: installedLighthouseVersion(),
              });

              if (decision.useFast) {
                progress(`fast pre-check passed for ${pageUrl} (axe ${precheck.axeVersion})`);
                return {
                  result: fastAuditResult(measurement, page, decision.enforcedBudgets, rawBaseline ?? null),
                  method: 'fast' as const,
                  enforcedBudgets: decision.enforcedBudgets,
                };
              }

              progress(
                `fast pre-check for ${pageUrl} escalated to Lighthouse: ${decision.reasons.join('; ')}`,
              );
            } catch (error) {
              progress(
                `fast pre-check for ${pageUrl} failed (${errorMessage(error)}); falling back to Lighthouse`,
              );
            }

            const result = await session.auditTarget(pageUrl, {
              ...baseOptions,
              onProgress: reportProgress,
            });
            return { result, method: 'lighthouse' as const };
          },
        };
      });

      const abort = new AbortController();
      const isInterrupted = (): boolean => abort.signal.aborted;
      let session: AuditSession | undefined;
      let outcomes: Awaited<ReturnType<typeof auditTargets>> = [];

      const onSignal = (): void => {
        abort.abort();
        // Killing the browser makes an in-flight Lighthouse run reject, so the
        // normal finally blocks can finish instead of leaving Chrome behind.
        if (session) void session.close();
      };
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);

      let server: Awaited<ReturnType<typeof startServer>> | undefined;
      try {
        // Start (or wait for) the local server only after config validation and
        // the --require-baseline check, so those fail fast without a child
        // process. The outer finally always stops it, including on interrupt.
        if (options.start !== undefined) {
          progress(`starting local server: ${options.start}`);
          server = await startServer(options.start, options.waitFor ?? '', {
            cwd: process.cwd(),
            env: process.env,
            signal: abort.signal,
          });
          progress(`server ready: ${options.waitFor ?? ''}`);
        } else if (options.waitFor !== undefined) {
          progress(`waiting for ${options.waitFor}…`);
          await waitForUrl(options.waitFor, { signal: abort.signal });
        }

        try {
          if (pageTargets.length > 0) {
            if (effectiveConcurrency === 1) {
              try {
                session = await createAuditSession();
              } catch (error) {
                for (const page of pages) errors.push({ url: targetUrl(page), message: errorMessage(error) });
              }
            }

            if ((session || effectiveConcurrency > 1) && !abort.signal.aborted) {
              outcomes = await auditTargets(session, pageTargets, {
                concurrency: effectiveConcurrency,
                signal: abort.signal,
                onProgress: reportProgress,
                onTargetStart: (target) => {
                  const page = pages[pageTargets.indexOf(target)];
                  progress(
                    `auditing ${target.url} (${page.preset}, ${page.runs} run${page.runs === 1 ? '' : 's'}, ${page.warmup ?? 'navigate'} warm-up)…`,
                  );
                },
              });
            }
          }
        } finally {
          // The signal handlers stay registered after the page phase: an
          // interrupt during API/probe/action targets must also stop the
          // audit (checked between targets below) instead of dying abruptly
          // with no report and orphaned child processes.
          if (session) await session.close();
        }

        if (abort.signal.aborted) {
          console.error(pc.yellow('Audit interrupted; browsers closed.'));
          process.exitCode = 130;
          return;
        }

        for (let index = 0; index < outcomes.length; index += 1) {
          const outcome = outcomes[index];
          const page = pages[index];

          if (outcome.status === 'error') {
            errors.push({ url: outcome.url, message: outcome.error });
            continue;
          }

          const raw = baselineEntry(baseline.results, baselineKey(page.preset, outcome.url));
          const comparable = comparableBaseline(raw, outcome.result);
          if (raw && !comparable) {
            warn(
              `Ignoring baseline for ${outcome.url}: preset, run count or Lighthouse version changed (${page.preset}).`,
            );
          }

          inputs.push({
            result: outcome.result,
            baseline: comparable,
            config: page,
            method: outcome.method,
            enforcedBudgets: outcome.enforcedBudgets,
          });
        }

        for (const target of apiTargets) {
          if (isInterrupted()) break;
          const label = `${target.method} ${target.url}`;
          progress(`auditing API ${label} (${target.runs} run${target.runs === 1 ? '' : 's'})…`);

          try {
            const fetchTarget =
              baseUrl !== undefined ? { ...target, url: rewriteUrlToBase(target.url, baseUrl) } : target;
            const audited = await runApiAudit(fetchTarget);
            // Keep the canonical URL so reports and baseline keys stay
            // origin-independent.
            const result = baseUrl !== undefined ? { ...audited, url: target.url } : audited;
            const raw = baseline.apiResults?.[apiBaselineKey(target.method, target.url)];
            const comparable = comparableApiBaseline(raw, result);
            if (raw && !comparable) {
              warn(
                `Ignoring API baseline for ${label}: the measured run count changed (${raw.runs} -> ${result.runs}).`,
              );
            }

            apiInputs.push({
              result,
              baseline: comparable,
              budgets: target.budgets,
              strict: config.strict,
              expectStatus: target.expectStatus,
            });
          } catch (error) {
            errors.push({
              url: label,
              message: errorMessage(error),
            });
          }
        }

        for (const target of probeTargets) {
          if (isInterrupted()) break;
          const label = `probe ${target.name}`;
          progress(
            `auditing probe ${target.name}${target.url ? ` (${target.url})` : ''} (${target.runs} run${
              target.runs === 1 ? '' : 's'
            })…`,
          );

          try {
            const result = await runProbeAudit(target);
            const raw = baseline.probeResults?.[probeBaselineKey(target.name)];
            const comparable = comparableProbeBaseline(raw, result);
            if (raw && !comparable) {
              warn(
                `Ignoring probe baseline for ${label}: the measured run count changed (${raw.runs} -> ${result.runs}).`,
              );
            }

            probeInputs.push({
              result,
              baseline: comparable,
              budgets: target.budgets,
              strict: config.strict,
            });
          } catch (error) {
            errors.push({
              url: label,
              message: errorMessage(error),
            });
          }
        }

        for (const target of actionTargets) {
          if (isInterrupted()) break;
          const label = `${target.kind} action ${target.name}`;
          progress(
            `auditing ${label}${target.url ? ` (${target.url})` : ''} (${target.runs} run${
              target.runs === 1 ? '' : 's'
            })…`,
          );

          try {
            const runTarget = baseUrl !== undefined ? rewriteUiActionForBaseUrl(target, baseUrl) : target;
            const audited =
              runTarget.kind === 'ui' ? await runUiAction(runTarget) : await runCommandAction(runTarget);
            const result =
              baseUrl !== undefined && target.kind === 'ui' && target.url !== undefined
                ? { ...audited, url: target.url }
                : audited;
            const raw = baseline.actionResults?.[actionBaselineKey(target.name)];
            const comparable = comparableActionBaseline(raw, result);
            if (raw && !comparable) {
              warn(
                `Ignoring action baseline for ${label}: kind or measured run count changed (${raw.runs} -> ${result.runs}).`,
              );
            }

            actionInputs.push({
              result,
              baseline: comparable,
              budgets: target.budgets,
              strict: config.strict,
            });
          } catch (error) {
            errors.push({
              url: label,
              message: errorMessage(error),
            });
          }
        }

        if (isInterrupted()) {
          console.error(pc.yellow('Audit interrupted; browsers closed.'));
          process.exitCode = 130;
          return;
        }
      } finally {
        if (server) await server.stop();
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }

      const report = buildReport(inputs, apiInputs, probeInputs, actionInputs);
      const jsonPath = await writeJsonReport(report, config.report.outDir);
      const htmlPath = await writeHtmlReport(report, config.report.outDir);

      if (
        !json &&
        !quiet &&
        (inputs.length > 0 || apiInputs.length > 0 || probeInputs.length > 0 || actionInputs.length > 0)
      ) {
        printReport(report);
        console.log('');
      }

      writeInfo(`${pc.dim('json')}  ${jsonPath}`);
      writeInfo(`${pc.dim('html')}  ${htmlPath}`);

      if (options.updateBaseline) {
        if (useFast) {
          warn(
            'Baseline not updated: --fast never writes a baseline. Run the full audit without --fast to establish one.',
          );
        } else if (errors.length > 0) {
          warn('Baseline not updated: at least one URL failed to audit, and a partial baseline is unsafe.');
        } else {
          await writeBaseline(
            baselineFile,
            mergeBaseline(
              baseline,
              inputs.map((input) => input.result),
              apiInputs.map((input) => input.result),
              probeInputs.map((input) => input.result),
              actionInputs.map((input) => input.result),
            ),
          );
          writeInfo(`${pc.dim('baseline')} ${baselineFile}`);
        }
      }

      if (options.summary) {
        await upsertSummary(options.summary, renderMarkdown(report));
        writeInfo(`${pc.dim('summary')} ${options.summary}`);
      }

      if (options.githubOutput) {
        const outputPath = process.env.GITHUB_OUTPUT;
        if (!outputPath) {
          warn('--github-output was passed but GITHUB_OUTPUT is not set.');
        } else {
          const hasFailure = report.failed > 0 || errors.length > 0;
          await appendFile(
            outputPath,
            formatGithubOutputs([
              { name: 'report-path', value: htmlPath },
              { name: 'failed', value: String(hasFailure) },
              { name: 'failed-count', value: String(report.failed) },
              { name: 'warned-count', value: String(report.warned) },
              { name: 'audit-errors', value: String(errors.length) },
            ]),
            'utf8',
          );
        }
      }

      if (json) console.log(JSON.stringify(report, null, 2));

      if (errors.length > 0) {
        for (const error of errors) {
          console.error(pc.red(`could not audit ${error.url}: ${error.message}`));
        }
        console.error(pc.red(`${errors.length} URL${errors.length === 1 ? '' : 's'} could not be audited.`));
        process.exitCode = 2;
        return;
      }

      if (failOn === 'warn' && report.warned > 0) {
        console.error(
          pc.yellow(
            `${report.warned} check${report.warned === 1 ? '' : 's'} warned and --fail-on warn is set.`,
          ),
        );
        process.exitCode = 1;
        return;
      }

      if (failOn !== 'none' && report.failed > 0) {
        console.error(pc.red(`${report.failed} check${report.failed === 1 ? '' : 's'} failed.`));
        process.exitCode = 1;
      }
    },
  );

const baselineCommand = program.command('baseline').description('Inspect or prune the saved baseline');

baselineCommand
  .command('show')
  .description('Show what the baseline contains')
  .option('--baseline <path>', 'baseline file', '.pulse/baseline.json')
  .action(async (options: { baseline: string }) => {
    const { readBaseline } = await import('./baseline.js');
    const { formatValue } = await import('./format.js');

    const file = await readBaseline(options.baseline);
    // Persisted entries may predate fields added by a later schema version.
    const entries: [string, Partial<AuditResult>][] = Object.entries(file.results);
    const apiEntries: [string, Partial<ApiResult>][] = Object.entries(file.apiResults ?? {});
    const probeEntries: [string, Partial<ProbeResult>][] = Object.entries(file.probeResults ?? {});
    const actionEntries: [string, Partial<ActionResult>][] = Object.entries(file.actionResults ?? {});

    if (
      entries.length === 0 &&
      apiEntries.length === 0 &&
      probeEntries.length === 0 &&
      actionEntries.length === 0
    ) {
      console.log(`No baseline results in ${options.baseline}.`);
      console.log('Run "pulse audit --update-baseline" to establish one.');
      return;
    }

    for (const [key, result] of entries) {
      const lcp = typeof result.metrics?.lcp === 'number' ? formatValue(result.metrics.lcp, 'ms') : '—';
      console.log(pc.bold(result.url ?? key));
      console.log(`  ${padRight('preset', 12)}${result.preset ?? '—'}`);
      console.log(`  ${padRight('capturedAt', 12)}${result.capturedAt ?? '—'}`);
      console.log(`  ${padRight('runs', 12)}${result.runs ?? '—'}`);
      console.log(`  ${padRight('LCP', 12)}${lcp}`);
      console.log(`  ${padRight('Lighthouse', 12)}${result.lighthouseVersion ?? 'unknown'}`);
      console.log('');
    }

    for (const [key, result] of apiEntries) {
      const ttfb = typeof result.metrics?.ttfb === 'number' ? formatValue(result.metrics.ttfb, 'ms') : '—';
      const duration =
        typeof result.metrics?.duration === 'number' ? formatValue(result.metrics.duration, 'ms') : '—';
      const bytes =
        typeof result.metrics?.bytes === 'number' ? formatValue(result.metrics.bytes, 'bytes') : '—';
      console.log(pc.bold(`${result.method ?? 'GET'} ${result.url ?? key}`));
      console.log(`  ${padRight('method', 12)}${result.method ?? 'GET'}`);
      console.log(`  ${padRight('capturedAt', 12)}${result.capturedAt ?? '—'}`);
      console.log(`  ${padRight('runs', 12)}${result.runs ?? '—'}`);
      console.log(`  ${padRight('status', 12)}${result.metrics?.status ?? '—'}`);
      console.log(`  ${padRight('TTFB', 12)}${ttfb}`);
      console.log(`  ${padRight('duration', 12)}${duration}`);
      console.log(`  ${padRight('bytes', 12)}${bytes}`);
      console.log('');
    }

    for (const [key, result] of probeEntries) {
      const revealed =
        typeof result.metrics?.revealed === 'number' ? formatValue(result.metrics.revealed, 'ms') : '—';
      console.log(pc.bold(result.name ?? key));
      console.log(`  ${padRight('type', 12)}probe`);
      console.log(`  ${padRight('capturedAt', 12)}${result.capturedAt ?? '—'}`);
      console.log(`  ${padRight('runs', 12)}${result.runs ?? '—'}`);
      console.log(`  ${padRight('revealed', 12)}${revealed}`);
      console.log('');
    }

    for (const [key, result] of actionEntries) {
      const duration =
        typeof result.metrics?.duration === 'number' ? formatValue(result.metrics.duration, 'ms') : '—';
      console.log(pc.bold(result.name ?? key));
      console.log(`  ${padRight('type', 12)}${result.kind ?? 'action'}`);
      console.log(`  ${padRight('capturedAt', 12)}${result.capturedAt ?? '—'}`);
      console.log(`  ${padRight('runs', 12)}${result.runs ?? '—'}`);
      console.log(`  ${padRight('duration', 12)}${duration}`);
      console.log('');
    }
  });

baselineCommand
  .command('prune')
  .description('Remove baseline entries that are no longer in the config')
  .option('-c, --config <path>', 'config path', '.pulse.json')
  .option('--baseline <path>', 'baseline file (defaults to the config report outDir)')
  .option('--dry-run', 'show what would be removed without writing')
  .action(async (options: { config: string; baseline?: string; dryRun?: boolean }) => {
    const {
      actionBaselineKey,
      apiBaselineKey,
      baselineKey,
      baselinePath,
      probeBaselineKey,
      pruneBaseline,
      readBaseline,
      writeBaseline,
    } = await import('./baseline.js');
    const { loadConfig, resolveActions, resolveApiTargets, resolveProbeTargets, resolveTargets, targetUrl } =
      await import('./config.js');

    // Load the config first: a broken config must never authorise a prune.
    const config = await loadConfig(options.config);
    const file = options.baseline ?? baselinePath(config.report.outDir);
    const baseline = await readBaseline(file);

    const keep = new Set(resolveTargets(config).map((page) => baselineKey(page.preset, targetUrl(page))));
    const keepApi = new Set(
      resolveApiTargets(config).map((target) => apiBaselineKey(target.method, target.url)),
    );
    const keepProbe = new Set(resolveProbeTargets(config).map((target) => probeBaselineKey(target.name)));
    const keepAction = new Set(resolveActions(config).map((target) => actionBaselineKey(target.name)));
    const removed = [
      ...Object.keys(baseline.results).filter((key) => !keep.has(key)),
      ...Object.keys(baseline.apiResults ?? {}).filter((key) => !keepApi.has(key)),
      ...Object.keys(baseline.probeResults ?? {}).filter((key) => !keepProbe.has(key)),
      ...Object.keys(baseline.actionResults ?? {}).filter((key) => !keepAction.has(key)),
    ];

    if (removed.length === 0) {
      console.log(`No stale baseline entries in ${file}.`);
      return;
    }

    if (!options.dryRun) {
      await writeBaseline(file, pruneBaseline(baseline, keep, keepApi, keepProbe, keepAction));
    }

    console.log(
      options.dryRun
        ? `Would remove ${removed.length} entr${removed.length === 1 ? 'y' : 'ies'} from ${file}:`
        : `Removed ${removed.length} entr${removed.length === 1 ? 'y' : 'ies'} from ${file}:`,
    );
    for (const key of removed) console.log(`  ${key}`);
  });

program
  .command('doctor')
  .description('Check Node, Chrome, config, baseline, report directory and URLs')
  .option('-c, --config <path>', 'config path', '.pulse.json')
  .option('--baseline <path>', 'baseline file (defaults to the config report outDir)')
  .option('--skip-network', 'skip URL reachability checks')
  .action(async (options: { config: string; baseline?: string; skipNetwork?: boolean }) => {
    const { runDoctor } = await import('./doctor.js');

    const result = await runDoctor({
      configPath: options.config,
      baselinePath: options.baseline,
      skipNetwork: options.skipNetwork === true,
    });

    const marker: Record<DoctorCheck['status'], string> = {
      pass: pc.green('✓'),
      warn: pc.yellow('!'),
      fail: pc.red('✗'),
    };

    for (const check of result.checks) {
      console.log(`${marker[check.status]} ${padRight(check.name, 28)} ${pc.dim(check.detail)}`);
    }

    if (!result.ok) {
      console.error(pc.red('Doctor found problems that will prevent a trustworthy audit.'));
      process.exitCode = 1;
    } else if (result.checks.some((check) => check.status === 'warn')) {
      console.log(pc.yellow('Doctor checks passed with warnings.'));
    } else {
      console.log(pc.green('Doctor checks passed.'));
    }
  });

export async function runCli(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (isConfigError(error)) {
      console.error(pc.red(error.message));
    } else {
      console.error(pc.red(`pulse: ${errorMessage(error)}`));
    }
    process.exitCode = 2;
  }

  // Lighthouse leaves Chrome's ChildProcess and open CDP sockets behind, and
  // those handles keep Node's event loop alive for several seconds after the
  // action resolves. Flush the output streams first (CI pipes stdout/stderr),
  // then give the loop a short chance to drain. Commands that drain exit
  // naturally, which avoids interrupting an in-flight libuv close: calling
  // process.exit() while one is pending trips a Windows assertion
  // (UV_HANDLE_CLOSING). Only handles that will never close get forced out.
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  if (await eventLoopDrains()) return;

  // Never call process.exit from inside a write callback either; defer one
  // tick so the exit happens from a clean macrotask.
  setImmediate(() => {
    process.exit(process.exitCode ?? 0);
  });
}
