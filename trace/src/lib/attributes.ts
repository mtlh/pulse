import type { AttributeValue } from './redact';

/** Decode the JSON attribute bag stored in spans.attributes_json. Corrupt data degrades to {}. */
export function parseStoredAttributes(json: string | null | undefined): Record<string, AttributeValue> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, AttributeValue>;
  } catch {
    // Ingest always writes valid JSON; treat anything else as empty.
  }
  return {};
}
