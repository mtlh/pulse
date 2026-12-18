//! Hard limits applied to every ingest request.

/// Maximum request body size in bytes (1 MiB).
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Diminishing-returns ceiling for a single request; larger batches risk
/// Workers Free's 10 ms CPU limit and oversized Turso pipeline bodies.
pub const MAX_SPANS_PER_REQUEST: usize = 2000;
/// Default per-request span cap applied by the Worker. Matches the OTLP
/// BatchSpanProcessor default (512) while bounding CPU/pipeline size; operators
/// can lower it for Workers Free (64-128 spans is the realistic sweet spot) or
/// raise it up to `MAX_SPANS_PER_REQUEST`.
pub const DEFAULT_MAX_SPANS_PER_REQUEST: usize = 512;
/// Resolve `PULSE_TRACE_MAX_SPANS_PER_REQUEST` from raw env text.
/// Missing, empty, non-numeric or zero falls back to the default; values above
/// the hard limit are clamped to `MAX_SPANS_PER_REQUEST`.
pub fn resolve_max_spans_per_request(raw: Option<&str>) -> usize {
    let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return DEFAULT_MAX_SPANS_PER_REQUEST;
    };
    let digits = value.strip_prefix('+').unwrap_or(value);
    if digits.is_empty()
        || !digits.bytes().all(|b| b.is_ascii_digit())
        || digits.bytes().all(|b| b == b'0')
    {
        return DEFAULT_MAX_SPANS_PER_REQUEST;
    }
    match digits.parse::<usize>() {
        Ok(n) if n > 0 => n.min(MAX_SPANS_PER_REQUEST),
        // All-digit value that overflowed usize: treat as "very large" and clamp.
        Err(_) => MAX_SPANS_PER_REQUEST,
        Ok(_) => DEFAULT_MAX_SPANS_PER_REQUEST,
    }
}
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_max_spans_per_request_with_default_and_clamp() {
        assert_eq!(resolve_max_spans_per_request(None), 512);
        assert_eq!(resolve_max_spans_per_request(Some("")), 512);
        assert_eq!(resolve_max_spans_per_request(Some("   ")), 512);
        assert_eq!(resolve_max_spans_per_request(Some("0")), 512);
        assert_eq!(resolve_max_spans_per_request(Some("nope")), 512);
        assert_eq!(resolve_max_spans_per_request(Some("-5")), 512);
        assert_eq!(resolve_max_spans_per_request(Some("128")), 128);
        assert_eq!(resolve_max_spans_per_request(Some(" 256 ")), 256);
        assert_eq!(
            resolve_max_spans_per_request(Some("2000")),
            MAX_SPANS_PER_REQUEST
        );
        assert_eq!(
            resolve_max_spans_per_request(Some("999999999999999999999")),
            MAX_SPANS_PER_REQUEST
        );
        assert_eq!(
            resolve_max_spans_per_request(Some("999999")),
            MAX_SPANS_PER_REQUEST
        );
    }

    #[test]
    fn default_guardrail_stays_below_hard_ceiling() {
        assert!(DEFAULT_MAX_SPANS_PER_REQUEST > 0);
        assert!(DEFAULT_MAX_SPANS_PER_REQUEST <= MAX_SPANS_PER_REQUEST);
    }
}
