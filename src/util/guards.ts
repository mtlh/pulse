/** Narrow an unknown to a plain JSON-style object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A finite number, or undefined for anything else. The one spelling every extractor shares. */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** True for a finite, non-negative number (a usable metric value). */
export function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** True for an integer >= 1, the `runs` contract every target runner shares. */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** `assertPositiveRuns(3, 'probe')` throws unless `runs` is a positive integer; '' gives a bare label. */
export function assertPositiveRuns(runs: unknown, label: string): asserts runs is number {
  if (!isPositiveInteger(runs)) {
    throw new Error(`${label ? `${label} ` : ''}runs must be a positive integer, received ${String(runs)}`);
  }
}
