/**
 * OTLP JSON carries timestamps as 64-bit nanosecond values. Proto3 JSON
 * encodes 64-bit integers as strings (e.g. "1734444000123456789"), which is
 * well above Number.MAX_SAFE_INTEGER, so all conversion happens in BigInt.
 */

const NANOS_PER_MILLI = 1_000_000n;

/** Parse a Unix-nanosecond value given as a decimal string or non-negative integer number. */
export function parseUnixNano(value: unknown): bigint | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,25}$/.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null;
  }
  return null;
}

/** Floor a Unix-nanosecond BigInt to epoch milliseconds. */
export function nanoToEpochMs(nanos: bigint): number {
  return Number(nanos / NANOS_PER_MILLI);
}

/** Convert a nanosecond delta to milliseconds with microsecond precision. */
export function nanoDeltaToMs(start: bigint, end: bigint): number {
  const delta = end > start ? end - start : 0n;
  return roundMs(Number(delta) / 1_000_000);
}

/** Round to 3 decimals (microsecond precision) to avoid float noise in storage and UI. */
export function roundMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.round(ms * 1000) / 1000;
}

/** Wall-clock helper for server components (keeps impure clock reads out of JSX render paths). */
export function currentEpochMs(): number {
  return Date.now();
}

export const MS_PER_SECOND = 1000;
export const MS_PER_MINUTE = 60 * MS_PER_SECOND;
export const MS_PER_HOUR = 60 * MS_PER_MINUTE;
export const MS_PER_DAY = 24 * MS_PER_HOUR;
