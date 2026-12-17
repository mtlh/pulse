export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * The upper-median sample by `score`: sort by score, take index
 * `floor(n / 2)`. Deliberately NOT `median()`: page/API results borrow their
 * detail fields (status, LCP element, requests) from one concrete run, and
 * the upper median is the run the report has always shown.
 */
export function medianRepresentative<S>(samples: readonly S[], score: (sample: S) => number): S {
  const sorted = [...samples].sort((a, b) => score(a) - score(b));
  return sorted[Math.floor(sorted.length / 2)];
}

/** Values a picker extracts from samples, dropping the undefined (absent) ones. */
export function presentValues<S>(samples: readonly S[], pick: (sample: S) => number | undefined): number[] {
  return samples.flatMap((sample) => {
    const value = pick(sample);
    return value !== undefined ? [value] : [];
  });
}

/** Median of the present values for one picker, or undefined when no sample produced it. */
export function medianPresent<S>(
  samples: readonly S[],
  pick: (sample: S) => number | undefined,
): number | undefined {
  const values = presentValues(samples, pick);
  return values.length > 0 ? median(values) : undefined;
}

/**
 * Metric keys present in at least one sample. With `keys`, the registry
 * order is kept and presence means a defined value; without it, first-seen
 * own-key order is kept (free-form action metric bags).
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the constraint is what lets callers pass metric interfaces without index signatures.
export function presentMetricKeys<S extends Record<string, unknown>>(
  samples: readonly S[],
  keys?: readonly string[],
): string[] {
  if (keys) return keys.filter((key) => samples.some((sample) => sample[key] !== undefined));
  const present: string[] = [];
  for (const sample of samples) {
    for (const key of Object.keys(sample)) {
      if (!present.includes(key)) present.push(key);
    }
  }
  return present;
}
