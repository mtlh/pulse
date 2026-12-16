import { countViolationNodes } from './compare.js';
import { auditMetrics } from './metrics.js';
import type {
  A11yImpact,
  A11yNode,
  A11yViolation,
  AuditResult,
  ConsoleError,
  LcpElement,
  LongTaskDetail,
  Preset,
  RequestSummary,
  ThirdPartyCpu,
} from './types.js';
import { IMPACT_ORDER, isA11yImpact } from './util/a11y.js';
import { finiteNumber, isNonNegativeFinite } from './util/guards.js';
import { sameOrigin, sumRequestBytes } from './util/requests.js';

/** A JSON object from an untrusted/versioned payload. */
type JsonObject = Record<string, unknown>;

interface LhrDetails {
  [key: string]: unknown;
  items?: unknown;
  debugData?: unknown;
}

interface LhrAudit {
  [key: string]: unknown;
  id?: unknown;
  title?: unknown;
  score?: unknown;
  scoreDisplayMode?: unknown;
  numericValue?: unknown;
  details?: LhrDetails;
}

interface Lhr {
  [key: string]: unknown;
  audits?: Record<string, LhrAudit | undefined>;
  categories?: { accessibility?: { auditRefs?: unknown } };
  lighthouseVersion?: unknown;
  environment?: { hostUserAgent?: unknown };
  finalDisplayedUrl?: unknown;
  finalUrl?: unknown;
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null ? (value as JsonObject) : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Lighthouse's LHR is enormous and changes shape between minor versions.
 * Keep every access defensive and verify the audit IDs against the installed
 * Lighthouse version before changing anything here.
 */
/** Worst (most severe) impact, defaulting to `serious` like axe/Lighthouse. */
export function worstImpact(impacts: (A11yImpact | undefined)[]): A11yImpact {
  for (const impact of IMPACT_ORDER) {
    if (impacts.includes(impact)) return impact;
  }
  return 'serious';
}

function numeric(lhr: Lhr, auditId: string): number {
  return finiteNumber(lhr.audits?.[auditId]?.numericValue) ?? 0;
}

/** Lighthouse's long-task threshold; sub-50 ms tasks are not "long". */
const LONG_TASK_THRESHOLD_MS = 50;
const LONG_TASK_DETAIL_LIMIT = 5;

/**
 * Counts main-thread tasks of at least 50 ms. Lighthouse's `long-tasks` audit
 * has no `numericValue`, so the count comes from the task list itself. The
 * `debugData.tasks` list is complete and carries `urlIndex` into
 * `debugData.urls`; `details.items` is only the top 20 and is kept as a
 * fallback for older LHR shapes.
 */
function extractLongTasks(lhr: Lhr): { count: number; details: LongTaskDetail[] } {
  const details = lhr.audits?.['long-tasks']?.details;
  const debugData = asObject(details?.debugData);
  const urls = asArray(debugData?.urls);
  const debugTasks = asArray(debugData?.tasks);
  const itemTasks = asArray(details?.items);
  // Prefer the complete list; fall back when a stored/older LHR has only items.
  const rawTasks = debugTasks.length > 0 ? debugTasks : itemTasks;

  const tasks: LongTaskDetail[] = [];
  for (const rawTask of rawTasks) {
    const task = asObject(rawTask);
    if (!task) continue;

    const duration = finiteNumber(task.duration);
    if (duration === undefined || duration < LONG_TASK_THRESHOLD_MS) continue;

    const urlIndex = finiteNumber(task.urlIndex);
    const indexedUrl = urlIndex === undefined ? undefined : urls[urlIndex];
    const taskUrl = asString(task.url);
    const attributed =
      taskUrl !== undefined && taskUrl.length > 0
        ? taskUrl
        : typeof indexedUrl === 'string' && indexedUrl.length > 0
          ? indexedUrl
          : undefined;

    tasks.push({
      url: attributed,
      startTime: finiteNumber(task.startTime) ?? 0,
      duration,
    });
  }

  return {
    count: tasks.length,
    details: [...tasks].sort((a, b) => b.duration - a.duration).slice(0, LONG_TASK_DETAIL_LIMIT),
  };
}

function extractRequests(lhr: Lhr, pageUrl: string): RequestSummary[] {
  const requests: RequestSummary[] = [];
  for (const rawItem of asArray(lhr.audits?.['network-requests']?.details?.items)) {
    const item = asObject(rawItem);
    const url = item === undefined ? undefined : asString(item.url);
    if (item === undefined || url === undefined) continue;

    const statusCode = typeof item.statusCode === 'number' ? item.statusCode : undefined;
    requests.push({
      url,
      resourceType: asString(item.resourceType) ?? 'Other',
      // A non-numeric size must degrade to 0, never NaN: NaN would poison
      // every byte total and (before budgets failed closed) pass silently.
      bytes: isNonNegativeFinite(item.transferSize)
        ? item.transferSize
        : isNonNegativeFinite(item.resourceSize)
          ? item.resourceSize
          : 0,
      thirdParty: typeof item.thirdParty === 'boolean' ? item.thirdParty : !sameOrigin(url, pageUrl),
      statusCode,
      // Redirects are not failures; only an error response or a request that
      // never finished counts as a failed subresource.
      failed: (statusCode !== undefined && statusCode >= 400) || item.finished === false,
    });
  }
  return requests;
}

function isFailedRequest(request: RequestSummary): boolean {
  return request.failed === true;
}

function extractLcpElement(lhr: Lhr): LcpElement | undefined {
  // Lighthouse 13 exposes the element as a node item in the lcp-breakdown
  // insight list. Lighthouse 12 used a dedicated audit instead, kept here so
  // older LHR fixtures and stored reports still resolve.
  const insightItems = asArray(lhr.audits?.['lcp-breakdown-insight']?.details?.items);
  const insightNode = insightItems.map(asObject).find((item) => item?.type === 'node');

  // Shape in Lighthouse 12: details.items[0].items[0].node
  const legacyItems = asArray(lhr.audits?.['largest-contentful-paint-element']?.details?.items);
  const firstLegacyItem = asObject(legacyItems[0]);
  const nestedItems = asArray(firstLegacyItem?.items);
  const nested = asObject(asObject(nestedItems[0])?.node);
  const flat = asObject(firstLegacyItem?.node);
  const node = insightNode ?? nested ?? flat;
  if (!node) return undefined;

  const selector = asString(node.selector) ?? asString(node.nodeLabel) ?? '';
  if (!selector) return undefined;

  return {
    selector,
    url: asString(node.url),
    snippet: asString(node.snippet),
  };
}

function entityName(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const entity = value as Record<string, unknown>;
    if (typeof entity.text === 'string') return entity.text;
    if (typeof entity.name === 'string') return entity.name;
    if (typeof entity.url === 'string') return entity.url;
  }
  return '';
}

/**
 * Lighthouse 13 reports third-party CPU in the `third-parties-insight` table.
 * Older and stored LHRs use `third-party-summary`, which also carries a
 * blocking time for entities without a main-thread measurement.
 */
function thirdPartyCpuItems(lhr: Lhr): ThirdPartyCpu[] | undefined {
  const insightItems = lhr.audits?.['third-parties-insight']?.details?.items;
  if (Array.isArray(insightItems)) {
    return insightItems.map((rawItem) => {
      const item = asObject(rawItem);
      return {
        entity: entityName(item?.entity),
        mainThreadTime: finiteNumber(item?.mainThreadTime) ?? 0,
        transferSize: finiteNumber(item?.transferSize) ?? 0,
      };
    });
  }

  const fallbackItems = lhr.audits?.['third-party-summary']?.details?.items;
  if (!Array.isArray(fallbackItems)) return undefined;
  return fallbackItems.map((rawItem) => {
    const item = asObject(rawItem);
    return {
      entity: entityName(item?.entity),
      mainThreadTime: finiteNumber(item?.mainThreadTime) ?? finiteNumber(item?.blockingTime) ?? 0,
      transferSize: finiteNumber(item?.transferSize) ?? 0,
    };
  });
}

function normalizeConsoleDescription(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Lighthouse reports one table row per console error, so the same message can
 * repeat when a script fails in a loop. Pulse counts unique normalized
 * descriptions and keeps the first source location it saw for each.
 */
export function extractConsoleErrors(lhr: Lhr): ConsoleError[] {
  const audit = lhr.audits?.['errors-in-console'];
  if (!audit || audit.scoreDisplayMode === 'notApplicable') return [];

  const seen = new Set<string>();
  const errors: ConsoleError[] = [];

  for (const rawItem of asArray(audit.details?.items)) {
    const item = asObject(rawItem);
    const description = normalizeConsoleDescription(item?.description);
    if (!description || seen.has(description)) continue;
    seen.add(description);

    const location = asObject(item?.sourceLocation);
    errors.push({
      description,
      url: asString(location?.url),
      line: typeof location?.line === 'number' ? location.line : undefined,
      column: typeof location?.column === 'number' ? location.column : undefined,
    });
  }

  return errors;
}

function extractViolations(lhr: Lhr): A11yViolation[] {
  const refs = asArray(lhr.categories?.accessibility?.auditRefs);
  const violations: A11yViolation[] = [];

  for (const rawRef of refs) {
    const ref = asObject(rawRef);
    const refId = asString(ref?.id);
    if (ref === undefined || refId === undefined) continue;

    const audit = lhr.audits?.[refId];
    if (!audit) continue;
    if (['notApplicable', 'manual', 'informative'].includes(asString(audit.scoreDisplayMode) ?? '')) continue;
    if (typeof audit.score !== 'number' || audit.score >= 1) continue;

    const nodes: A11yNode[] = asArray(audit.details?.items)
      .map((rawItem) => {
        const item = asObject(rawItem);
        const node = asObject(item?.node);
        const rawImpact = node?.impact ?? item?.impact;
        const failureSummary = node?.failureSummary ?? item?.failureSummary;
        return {
          selector: asString(node?.selector) ?? asString(item?.selector) ?? '',
          snippet: asString(node?.snippet) ?? asString(item?.snippet),
          impact: isA11yImpact(rawImpact) ? rawImpact : undefined,
          failureSummary:
            typeof failureSummary === 'string' && failureSummary.trim().length > 0
              ? failureSummary
              : undefined,
        };
      })
      .filter((node) => node.selector.length > 0);

    violations.push({
      id: asString(audit.id) ?? refId,
      title: asString(audit.title) ?? refId,
      impact: worstImpact(nodes.map((node) => node.impact)),
      nodes,
    });
  }

  return violations;
}

export function extractResult(lhr: Lhr, url: string, preset: Preset, runs: number): AuditResult {
  const requests = extractRequests(lhr, url);
  const violations = extractViolations(lhr);
  const thirdPartyRequests = requests.filter((request) => request.thirdParty);
  const longTasks = extractLongTasks(lhr);
  const failedRequests = requests.filter(isFailedRequest);
  const thirdPartyCpuAll = thirdPartyCpuItems(lhr) ?? [];
  const thirdPartyMainThread = thirdPartyCpuAll.reduce((total, item) => total + item.mainThreadTime, 0);
  const consoleErrors = extractConsoleErrors(lhr);

  const finalUrl = asString(lhr.finalDisplayedUrl) ?? asString(lhr.finalUrl);
  const documentRequest = requests.find(
    (request) => request.resourceType === 'Document' || request.url === (finalUrl ?? url),
  );
  const mainDocumentStatus = documentRequest?.statusCode;

  return {
    url,
    preset,
    runs,
    ...(finalUrl ? { finalUrl } : {}),
    ...(mainDocumentStatus !== undefined ? { mainDocumentStatus } : {}),
    capturedAt: new Date().toISOString(),
    lighthouseVersion: typeof lhr.lighthouseVersion === 'string' ? lhr.lighthouseVersion : undefined,
    chromeVersion:
      typeof lhr.environment?.hostUserAgent === 'string' ? lhr.environment.hostUserAgent : undefined,
    metrics: auditMetrics({
      lcp: numeric(lhr, 'largest-contentful-paint'),
      cls: numeric(lhr, 'cumulative-layout-shift'),
      tbt: numeric(lhr, 'total-blocking-time'),
      fcp: numeric(lhr, 'first-contentful-paint'),
      ttfb: numeric(lhr, 'server-response-time'),
      js: sumRequestBytes(requests, 'Script'),
      css: sumRequestBytes(requests, 'Stylesheet'),
      fonts: sumRequestBytes(requests, 'Font'),
      images: sumRequestBytes(requests, 'Image'),
      total: sumRequestBytes(requests),
      requests: requests.length,
      failedRequests: failedRequests.length,
      thirdPartyBytes: sumRequestBytes(thirdPartyRequests),
      thirdPartyRequests: thirdPartyRequests.length,
      longTasks: longTasks.count,
      thirdPartyMainThread,
      consoleErrors: consoleErrors.length,
      violations: countViolationNodes({ violations }),
    }),
    lcpElement: extractLcpElement(lhr),
    heaviest: [...requests].sort((a, b) => b.bytes - a.bytes).slice(0, 10),
    violations,
    thirdPartyHeaviest: [...thirdPartyRequests].sort((a, b) => b.bytes - a.bytes).slice(0, 10),
    ...(longTasks.details.length > 0 ? { longTaskDetails: longTasks.details } : {}),
    failedRequestDetails: failedRequests.slice(0, 10),
    thirdPartyCpu: [...thirdPartyCpuAll].sort((a, b) => b.mainThreadTime - a.mainThreadTime).slice(0, 10),
    consoleErrorDetails: consoleErrors.length > 0 ? consoleErrors.slice(0, 10) : undefined,
  };
}
