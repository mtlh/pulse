export interface RetryOptions {
  /** Extra attempts after the first failure. Must be an integer >= 0. */
  retries: number;
  /** Return false to stop retrying this error (it is still wrapped, unless `reraise`). */
  shouldRetry?: (error: unknown) => boolean;
  /** Return true to rethrow the original error unwrapped instead of the retry summary. */
  reraise?: (error: unknown) => boolean;
  /** Builds the failure message; receives the last error and the attempts made. */
  describe: (error: unknown, attempts: number) => string;
}

/**
 * Runs `operation(attempt)` (0-based) until it succeeds or `retries` extra
 * attempts are exhausted, then throws the caller's summary message. This is
 * the one retry loop every runner shares; what differs per runner — which
 * errors are worth retrying, how the failure reads — stays a parameter.
 */
export async function withRetries<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  if (!Number.isInteger(options.retries) || options.retries < 0) {
    throw new Error(`retries must be a non-negative integer, received ${options.retries}`);
  }
  let lastError: unknown;
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (options.reraise?.(error)) throw error;
      if (options.shouldRetry && !options.shouldRetry(error)) break;
    }
  }
  throw new Error(options.describe(lastError, options.retries + 1));
}
