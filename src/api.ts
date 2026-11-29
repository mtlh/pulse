import { resolveRequestHeaders } from './auth.js';
import type { ApiMetrics, ApiResult, ResolvedApiTarget } from './types.js';
import { errorMessage } from './util/errors.js';
import { median } from './util/median.js';

/**
 * A timing check reads the body only to count it. Buffering an unbounded body
 * would let a misconfigured or hostile endpoint exhaust the audit job's memory,
 * so the stream is counted up to this ceiling and rejected beyond it.
 */
export const MAX_API_BODY_BYTES = 10 * 1024 * 1024;

/** Raised when a response body exceeds the cap; retrying cannot help. */
class BodyTooLargeError extends Error {
  constructor() {
    super(
      `API response body exceeded the ${MAX_API_BODY_BYTES / (1024 * 1024)} MiB safety cap; ` +
        'point the target at a smaller endpoint or budget the response size',
    );
    this.name = 'PulseApiBodyError';
  }
}

/**
 * Reads the body as a stream so a large response never has to be held in
 * memory. The byte count is what `bytes` reports, so the metric is unchanged
 * for any body under the cap.
 */
interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
  releaseLock(): void;
}

async function countBodyBytes(response: Response): Promise<number> {
  if (!response.body) return 0;

  // Node's fetch typings leave the reader generic as `any`; the stream always
  // yields bytes, so give the loop a concrete type.
  const reader = response.body.getReader() as unknown as ByteReader;
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > MAX_API_BODY_BYTES) throw new BodyTooLargeError();
    }
  } finally {
    // Stop the transfer and release the socket; cancel is a no-op when done.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return total;
}

/**
 * A cancelled or timed-out request is an audit error, not a slow sample: there
 * is no trustworthy TTFB or byte count to record. Other runs are retried.
 */
async function measureOnce(
  target: ResolvedApiTarget,
  headers: Record<string, string>,
  runNumber: number,
): Promise<ApiMetrics> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= target.retries + 1; attempt += 1) {
    try {
      const started = performance.now();
      const response = await fetch(target.url, {
        method: target.method,
        headers,
        body: target.body,
        redirect: 'follow',
        signal: AbortSignal.timeout(target.timeoutMs),
      });
      const ttfb = performance.now() - started;
      const bytes = await countBodyBytes(response);
      const duration = performance.now() - started;

      return { ttfb, duration, bytes, status: response.status };
    } catch (error) {
      lastError = error;
      // Retrying a body that already broke the cap only transfers it again.
      if (error instanceof BodyTooLargeError) break;
    }
  }

  if (lastError instanceof BodyTooLargeError) throw lastError;

  throw new Error(
    `API request failed for ${target.method} ${target.url} on run ${runNumber} after ${
      target.retries + 1
    } attempt(s): ${errorMessage(lastError)}`,
  );
}

/**
 * The representative status comes from the median-duration run. TTFB,
 * duration and bytes are medians across every measured run.
 */
export function pickMedianApiSample(samples: ApiMetrics[]): ApiMetrics {
  if (samples.length === 0) throw new Error('No API runs to pick from');

  const byDuration = [...samples].sort((a, b) => a.duration - b.duration);
  const representative = byDuration[Math.floor(byDuration.length / 2)];

  return {
    ttfb: median(samples.map((sample) => sample.ttfb)),
    duration: median(samples.map((sample) => sample.duration)),
    bytes: median(samples.map((sample) => sample.bytes)),
    status: representative.status,
  };
}

/**
 * Measures one API endpoint. Unlike Lighthouse pages there is no discarded
 * warm-up: `runs` requests are executed, so POST/PUT/DELETE targets re-run
 * their side effect. Use `runs: 1` for unsafe methods when that matters.
 */
export async function runApiAudit(
  target: ResolvedApiTarget,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ApiResult> {
  if (!Number.isInteger(target.runs) || target.runs < 1) {
    throw new Error(`API runs must be a positive integer, received ${target.runs}`);
  }

  const headers = resolveRequestHeaders(target.auth, target.headers, env);
  const samples: ApiMetrics[] = [];

  for (let run = 1; run <= target.runs; run += 1) {
    samples.push(await measureOnce(target, headers, run));
  }

  return {
    url: target.url,
    method: target.method,
    runs: target.runs,
    capturedAt: new Date().toISOString(),
    metrics: pickMedianApiSample(samples),
    samples,
  };
}
