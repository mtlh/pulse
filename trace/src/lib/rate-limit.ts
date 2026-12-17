/**
 * Best-effort, per-instance fixed-window rate limiter.
 *
 * Serverless hosts do not share memory between instances, so this limits bursts
 * hitting one warm instance rather than providing a global quota. It keeps an
 * accidental retry storm or a misconfigured exporter from hammering the DB,
 * and returns a truthful 429 with Retry-After when the window is exhausted.
 */
export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the current window resets (>= 1 when denied). */
  retryAfterSeconds: number;
}

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, { windowStart: number; count: number }>();
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(
    readonly limitPerWindow: number,
    windowMs: number = 60_000,
    maxKeys: number = 10_000,
  ) {
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  check(key: string, now: number = Date.now()): RateLimitDecision {
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    let entry = this.windows.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      if (!entry && this.windows.size >= this.maxKeys) this.prune(windowStart);
      entry = { windowStart, count: 0 };
      this.windows.set(key, entry);
    }
    const resetAt = windowStart + this.windowMs;
    if (entry.count >= this.limitPerWindow) {
      return {
        allowed: false,
        limit: this.limitPerWindow,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
      };
    }
    entry.count += 1;
    return {
      allowed: true,
      limit: this.limitPerWindow,
      remaining: Math.max(0, this.limitPerWindow - entry.count),
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
    };
  }

  private prune(currentWindowStart: number): void {
    for (const [key, entry] of this.windows) {
      if (entry.windowStart !== currentWindowStart) this.windows.delete(key);
    }
    // If everything is from the current window, drop the oldest insertion.
    if (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest !== undefined) this.windows.delete(oldest);
    }
  }
}
