export type SearchParams = Record<string, string | string[] | undefined>;

/** First value of a Next.js search param. */
export function param(searchParams: SearchParams, key: string): string | undefined {
  const value = searchParams[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

/** Trimmed, non-empty string param, or undefined. */
export function stringParam(searchParams: SearchParams, key: string, maxLength = 200): string | undefined {
  const raw = param(searchParams, key)?.trim();
  if (!raw) return undefined;
  return raw.slice(0, maxLength);
}

/** Non-negative finite number param, or undefined. */
export function numberParam(searchParams: SearchParams, key: string): number | undefined {
  const raw = param(searchParams, key)?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

export function intParam(searchParams: SearchParams, key: string, min: number, max: number): number | undefined {
  const n = numberParam(searchParams, key);
  if (n === undefined) return undefined;
  const i = Math.floor(n);
  if (i < min) return undefined;
  return Math.min(max, i);
}
