import { isNonNegativeFinite, isRecord } from './guards.js';

/**
 * Parses a JSON metric bag: a flat `{ coldStart: 412 }` object or
 * `{ metrics: { … } }`. Only finite, non-negative numeric entries survive;
 * with `keys`, only those keys are read. Returns undefined when the text is
 * not a JSON object, or (with `requireAny`) when nothing usable remains.
 */
export function parseMetricBag(
  text: string,
  options: { keys?: readonly string[]; requireAny?: boolean } = {},
): Record<string, number> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const source = isRecord(parsed.metrics) ? parsed.metrics : parsed;
  const metrics: Record<string, number> = {};
  for (const key of options.keys ?? Object.keys(source)) {
    const value = source[key];
    if (isNonNegativeFinite(value)) metrics[key] = value;
  }
  if (options.requireAny && Object.keys(metrics).length === 0) return undefined;
  return metrics;
}
