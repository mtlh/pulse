/**
 * Human-readable unit parsers.
 *
 * Each parser returns the original value when it cannot understand the input so
 * that the zod schema that follows reports a normal type error instead of a
 * confusing unit-specific one.
 */

const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)`;

const DURATION = new RegExp(`^(${NUMBER})\\s*(ms|s|m)?$`, 'i');
const BYTES = new RegExp(`^(${NUMBER})\\s*(b|kb|kib|mb|mib|gb|gib|tb|tib)?$`, 'i');
const PERCENT = new RegExp(`^(${NUMBER})\\s*%?$`, 'i');
const PLAIN_NUMBER = new RegExp(`^(${NUMBER})$`, 'i');

function finite(value: string): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

interface ParsedUnit {
  amount: number;
  unit: string | undefined;
}

function parseUnit(value: unknown, pattern: RegExp): ParsedUnit | null {
  if (typeof value !== 'string') return null;

  const match = pattern.exec(value.trim());
  if (!match) return null;

  const amount = finite(match[1]);
  if (amount === null) return null;

  return { amount, unit: match[2] };
}

/** Parse a duration into milliseconds. Accepts `2500`, `"2500ms"`, `"2.5s"`. */
export function parseDuration(value: unknown): unknown {
  const parsed = parseUnit(value, DURATION);
  if (!parsed) return value;

  switch (parsed.unit?.toLowerCase()) {
    case 's':
      return parsed.amount * 1000;
    case 'm':
      return parsed.amount * 60_000;
    case undefined:
    default:
      return parsed.amount;
  }
}

const BYTE_MULTIPLIERS: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

/** Parse a byte size. Accepts `250000`, `"250kb"`, `"1.5mb"` (1024 multiplier). */
export function parseBytes(value: unknown): unknown {
  const parsed = parseUnit(value, BYTES);
  if (!parsed) return value;

  const key = (parsed.unit ?? 'b').toLowerCase();
  const multiplier = Object.hasOwn(BYTE_MULTIPLIERS, key) ? BYTE_MULTIPLIERS[key] : undefined;
  return multiplier === undefined ? value : parsed.amount * multiplier;
}

/** Parse a percentage. Accepts `10` and `"10%"`. */
export function parsePercent(value: unknown): unknown {
  return parseUnit(value, PERCENT)?.amount ?? value;
}

/** Parse a CLS-style score. Accepts numbers and numeric strings. */
export function parseScore(value: unknown): unknown {
  return parseUnit(value, PLAIN_NUMBER)?.amount ?? value;
}

/** Parse a request/node count. Accepts numbers and numeric strings. */
export function parseCount(value: unknown): unknown {
  return parseScore(value);
}
