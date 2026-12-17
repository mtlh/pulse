//! Hard limits applied to every ingest request.

/// Maximum request body size in bytes (1 MiB).
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Maximum spans accepted from a single request; extras are rejected via partialSuccess.
pub const MAX_SPANS_PER_REQUEST: usize = 2000;
/// Maximum attributes kept per span.
pub const MAX_ATTRIBUTES_PER_SPAN: usize = 32;
/// Maximum characters kept per attribute value.
pub const MAX_ATTRIBUTE_VALUE_CHARS: usize = 512;
/// Maximum characters kept per attribute key.
pub const MAX_ATTRIBUTE_KEY_CHARS: usize = 128;
/// Maximum characters kept per span name.
pub const MAX_NAME_CHARS: usize = 256;
/// Maximum characters kept per span status message.
pub const MAX_STATUS_MESSAGE_CHARS: usize = 512;
/// Maximum characters kept per http.route value.
pub const MAX_ROUTE_CHARS: usize = 128;
/// Maximum characters kept per service.version value.
pub const MAX_SERVICE_VERSION_CHARS: usize = 64;
/// Default retention window in days.
pub const DEFAULT_RETENTION_DAYS: i64 = 14;
/// Largest serialised spans blob stored on a single trace row.
/// Keeps rows well below D1's 2 MB limit and libSQL/Turso payload limits.
pub const MAX_SPANS_JSON_BYTES: usize = 1_500_000;
