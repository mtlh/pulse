/** Hard limits applied to every ingest request. */
export const INGEST_LIMITS = {
  /** Maximum request body size in bytes (1 MiB). */
  maxBodyBytes: 1024 * 1024,
  /** Maximum spans accepted from a single request; extras are rejected via partialSuccess. */
  maxSpansPerRequest: 2000,
  /** Maximum attributes kept per span. */
  maxAttributesPerSpan: 32,
  /** Maximum characters kept per attribute value (after JSON serialisation for composite values). */
  maxAttributeValueChars: 512,
  /** Maximum characters kept per attribute key. */
  maxAttributeKeyChars: 128,
  /** Maximum characters kept per span name. */
  maxNameChars: 256,
  /** Maximum characters kept per span status message. */
  maxStatusMessageChars: 512,
  /** Maximum characters kept per http.route value. */
  maxRouteChars: 128,
} as const;

export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_MAX_TRACES_PER_PROJECT = 20_000;
