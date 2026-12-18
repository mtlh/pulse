//! OTLP/HTTP JSON trace parsing and normalisation.
//!
//! Ported 1:1 from the original TypeScript implementation so existing
//! exporters see identical behaviour: timestamps, ids, enum normalisation,
//! root selection, self time, caps, redaction and partialSuccess accounting.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::limits::{
    MAX_ATTRIBUTES_PER_SPAN, MAX_ATTRIBUTE_KEY_CHARS, MAX_ATTRIBUTE_VALUE_CHARS, MAX_NAME_CHARS,
    MAX_ROUTE_CHARS, MAX_SERVICE_VERSION_CHARS, MAX_SPANS_PER_REQUEST, MAX_STATUS_MESSAGE_CHARS,
};
use crate::redact::{decode_any_value, decode_any_value_capped, truncate_string, NormalizedKey};
use crate::time::{nano_delta_to_ms, nano_to_epoch_ms, parse_unix_nano, round_ms};

/// Thrown when the request body is valid JSON but not an OTLP trace payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OtlpPayloadError(pub String);

impl std::fmt::Display for OtlpPayloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for OtlpPayloadError {}

/// A normalised, redacted, capped span. Stored inside the trace blob.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ParsedSpan {
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub service_name: String,
    pub service_version: Option<String>,
    pub environment: Option<String>,
    pub name: String,
    pub kind: String,
    pub start_time_ms: i64,
    pub duration_ms: f64,
    pub self_time_ms: f64,
    pub status: String,
    pub status_message: Option<String>,
    #[serde(default)]
    pub attributes: Map<String, Value>,
}

/// One trace assembled from all accepted spans that share a trace id.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ParsedTrace {
    pub trace_id: String,
    pub service_name: String,
    pub root_name: String,
    pub http_method: Option<String>,
    pub http_route: Option<String>,
    pub status_code: Option<i64>,
    pub environment: Option<String>,
    pub start_time_ms: i64,
    pub duration_ms: f64,
    pub span_count: i64,
    pub error_count: i64,
    pub spans: Vec<ParsedSpan>,
}

/// JSON stored in `traces.spans_json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TraceBlob {
    pub version: u8,
    pub spans: Vec<ParsedSpan>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub omitted_spans: usize,
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn is_zero(v: &usize) -> bool {
    *v == 0
}

#[derive(Debug, Clone, PartialEq)]
pub struct OtlpParseResult {
    pub traces: Vec<ParsedTrace>,
    pub accepted_spans: usize,
    pub rejected_spans: usize,
    /// Present only when at least one span was rejected.
    pub error_message: Option<String>,
    /// Human-readable notes about truncation / redaction / tolerance (for logs).
    pub notes: Vec<String>,
}

fn as_string(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(Value::String(s)) => Some(s.as_str()),
        _ => None,
    }
}

fn strip_prefix_ignore_ascii_case<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|candidate| candidate.eq_ignore_ascii_case(prefix))
        .map(|_| &value[prefix.len()..])
}

fn normalize_hex_id(raw: Option<&str>, len: usize) -> Option<String> {
    let raw = raw?;
    if raw.len() != len
        || !raw.bytes().all(|b| b.is_ascii_hexdigit())
        || !raw.bytes().any(|b| b != b'0')
    {
        return None;
    }
    Some(raw.to_ascii_lowercase())
}

enum AttributeEntries<'a> {
    Array(std::slice::Iter<'a, Value>),
    Object(serde_json::map::Iter<'a>),
    Empty,
}

impl<'a> Iterator for AttributeEntries<'a> {
    type Item = (&'a str, Option<&'a Value>);

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            AttributeEntries::Array(items) => {
                for entry in items.by_ref() {
                    if let Some(obj) = entry.as_object() {
                        if let Some(Value::String(key)) = obj.get("key") {
                            return Some((key.as_str(), obj.get("value")));
                        }
                    }
                }
                None
            }
            AttributeEntries::Object(map) => map.next().map(|(k, v)| (k.as_str(), Some(v))),
            AttributeEntries::Empty => None,
        }
    }
}

fn attribute_entries<'a>(raw: Option<&'a Value>) -> AttributeEntries<'a> {
    match raw {
        Some(Value::Array(items)) => AttributeEntries::Array(items.iter()),
        Some(Value::Object(map)) => AttributeEntries::Object(map.iter()),
        _ => AttributeEntries::Empty,
    }
}

#[derive(Default)]
struct AttributeStats {
    sensitive_dropped: usize,
    over_cap_dropped: usize,
    values_truncated: usize,
}

fn sanitize_span_attributes(raw: Option<&Value>, stats: &mut AttributeStats) -> Map<String, Value> {
    let mut out = Map::new();
    let mut kept = 0usize;

    for (key, value) in attribute_entries(raw) {
        let normalized = NormalizedKey::new(key);
        if normalized.is_sensitive(key) {
            stats.sensitive_dropped += 1;
            continue;
        }
        if kept >= MAX_ATTRIBUTES_PER_SPAN {
            stats.over_cap_dropped += 1;
            continue;
        }
        let Some(value) = value else { continue };
        let url_like = normalized.is_url_like(key);
        let Some((capped, truncated)) =
            decode_any_value_capped(value, url_like, MAX_ATTRIBUTE_VALUE_CHARS)
        else {
            continue;
        };
        if truncated {
            stats.values_truncated += 1;
        }
        let (key_capped, key_truncated) = truncate_string(key, MAX_ATTRIBUTE_KEY_CHARS);
        if key_truncated {
            stats.values_truncated += 1;
        }

        match out.entry(key_capped) {
            serde_json::map::Entry::Vacant(entry) => {
                kept += 1;
                entry.insert(capped);
            }
            serde_json::map::Entry::Occupied(mut entry) => {
                entry.insert(capped);
            }
        }
    }
    out
}

fn decode_resource_attributes(raw_resource: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = raw_resource.and_then(|r| r.as_object()) else {
        return out;
    };
    for (key, value) in attribute_entries(obj.get("attributes")).take(256) {
        if let Some(decoded) = value.and_then(|v| decode_any_value(v, 0)) {
            out.insert(key.to_string(), decoded);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Enum normalisation
// ---------------------------------------------------------------------------

pub fn normalize_kind(raw: Option<&Value>) -> &'static str {
    match raw {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(v) if v == 0.0 => "unspecified",
            Some(v) if v == 1.0 => "internal",
            Some(v) if v == 2.0 => "server",
            Some(v) if v == 3.0 => "client",
            Some(v) if v == 4.0 => "producer",
            Some(v) if v == 5.0 => "consumer",
            _ => "internal",
        },
        Some(Value::String(s)) => {
            let token = strip_prefix_ignore_ascii_case(s, "SPAN_KIND_").unwrap_or(s);
            if token.eq_ignore_ascii_case("INTERNAL") {
                "internal"
            } else if token.eq_ignore_ascii_case("SERVER") {
                "server"
            } else if token.eq_ignore_ascii_case("CLIENT") {
                "client"
            } else if token.eq_ignore_ascii_case("PRODUCER") {
                "producer"
            } else if token.eq_ignore_ascii_case("CONSUMER") {
                "consumer"
            } else if token.is_empty() || token.eq_ignore_ascii_case("UNSPECIFIED") {
                "unspecified"
            } else {
                "internal"
            }
        }
        _ => "internal",
    }
}

pub fn normalize_status(raw: Option<&Value>) -> (&'static str, Option<String>) {
    let Some(obj) = raw.and_then(|r| r.as_object()) else {
        return ("unset", None);
    };
    let code = obj.get("code");
    let token =
        as_string(code).map(|s| strip_prefix_ignore_ascii_case(s, "STATUS_CODE_").unwrap_or(s));
    let is_number =
        |target: f64| matches!(code, Some(Value::Number(n)) if n.as_f64() == Some(target));

    let status = if is_number(1.0) || token.is_some_and(|t| t.eq_ignore_ascii_case("OK")) {
        "ok"
    } else if is_number(2.0) || token.is_some_and(|t| t.eq_ignore_ascii_case("ERROR")) {
        "error"
    } else {
        "unset"
    };

    let message = as_string(obj.get("message"))
        .filter(|m| !m.is_empty())
        .map(|m| truncate_string(m, MAX_STATUS_MESSAGE_CHARS).0);

    (status, message)
}

// ---------------------------------------------------------------------------
// HTTP semantic-convention helpers
// ---------------------------------------------------------------------------

fn attr_string(attributes: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(Value::String(s)) = attributes.get(*key) {
            if !s.is_empty() {
                return Some(s.clone());
            }
        }
    }
    None
}

fn attr_int(attributes: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        match attributes.get(*key) {
            Some(Value::Number(n)) => {
                if let Some(i) = n.as_i64() {
                    return Some(i);
                }
                if let Some(f) = n.as_f64() {
                    if f.is_finite()
                        && f.fract() == 0.0
                        && f >= i64::MIN as f64
                        && f <= i64::MAX as f64
                    {
                        return Some(f as i64);
                    }
                }
            }
            Some(Value::String(s)) => {
                let is_short_digits =
                    !s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit());
                if is_short_digits {
                    if let Ok(n) = s.parse::<i64>() {
                        return Some(n);
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn http_method_of(span: &ParsedSpan) -> Option<String> {
    let method = attr_string(&span.attributes, &["http.request.method", "http.method"])?;
    let upper = method.to_ascii_uppercase();
    Some(upper.chars().take(16).collect())
}

fn http_route_of(span: &ParsedSpan) -> Option<String> {
    let route = attr_string(&span.attributes, &["http.route"])?;
    Some(truncate_string(&route, MAX_ROUTE_CHARS).0)
}

fn http_status_of(span: &ParsedSpan) -> Option<i64> {
    let code = attr_int(
        &span.attributes,
        &["http.response.status_code", "http.status_code"],
    )?;
    if (100..=599).contains(&code) {
        Some(code)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Span / trace normalisation
// ---------------------------------------------------------------------------

struct Rejections {
    invalid: usize,
    duplicate: usize,
    over_cap: usize,
}

fn reason_summary(rejections: &Rejections, max_spans: usize) -> Option<String> {
    let total = rejections.invalid + rejections.duplicate + rejections.over_cap;
    if total == 0 {
        return None;
    }
    let mut parts = Vec::new();
    if rejections.over_cap > 0 {
        parts.push(format!(
            "{} over the {}-span request cap",
            rejections.over_cap, max_spans
        ));
    }
    if rejections.invalid > 0 {
        parts.push(format!("{} malformed", rejections.invalid));
    }
    if rejections.duplicate > 0 {
        parts.push(format!("{} duplicate span id", rejections.duplicate));
    }
    let plural = if total == 1 { "" } else { "s" };
    Some(format!(
        "Rejected {} span{}: {}.",
        total,
        plural,
        parts.join(", ")
    ))
}

fn compare_span_order(a: &ParsedSpan, b: &ParsedSpan) -> std::cmp::Ordering {
    a.start_time_ms
        .cmp(&b.start_time_ms)
        .then_with(|| {
            a.duration_ms
                .partial_cmp(&b.duration_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| a.span_id.cmp(&b.span_id))
}

fn pick_root_index(spans: &[ParsedSpan]) -> usize {
    let by_id: HashSet<&str> = spans.iter().map(|s| s.span_id.as_str()).collect();
    let no_parent: Vec<usize> = spans
        .iter()
        .enumerate()
        .filter(|(_, s)| s.parent_span_id.is_none())
        .map(|(i, _)| i)
        .collect();
    let candidates: Vec<usize> = if !no_parent.is_empty() {
        no_parent
    } else {
        // Root was dropped: fall back to spans whose parent is missing from this export.
        let orphans: Vec<usize> = spans
            .iter()
            .enumerate()
            .filter(|(_, s)| {
                s.parent_span_id
                    .as_deref()
                    .is_some_and(|pid| !by_id.contains(pid))
            })
            .map(|(i, _)| i)
            .collect();
        if !orphans.is_empty() {
            orphans
        } else {
            (0..spans.len()).collect()
        }
    };
    let servers: Vec<usize> = candidates
        .iter()
        .copied()
        .filter(|&i| spans[i].kind == "server")
        .collect();
    let pool = if !servers.is_empty() {
        servers
    } else {
        candidates
    };
    pool.into_iter()
        .min_by(|&a, &b| compare_span_order(&spans[a], &spans[b]))
        .unwrap_or(0)
}

fn build_trace(trace_id: String, mut spans: Vec<ParsedSpan>) -> ParsedTrace {
    // Self time = span duration minus the summed duration of its direct children, clamped at >= 0.
    let span_index: HashMap<&str, usize> = spans
        .iter()
        .enumerate()
        .map(|(index, span)| (span.span_id.as_str(), index))
        .collect();
    let mut child_sum = vec![0.0f64; spans.len()];
    for child in &spans {
        let Some(parent_id) = child.parent_span_id.as_deref() else {
            continue;
        };
        if parent_id == child.span_id {
            continue;
        }
        if let Some(&parent_index) = span_index.get(parent_id) {
            child_sum[parent_index] += child.duration_ms;
        }
    }
    for (index, span) in spans.iter_mut().enumerate() {
        span.self_time_ms = round_ms((span.duration_ms - child_sum[index]).max(0.0));
    }

    let root_idx = pick_root_index(&spans);
    let root_service = spans[root_idx].service_name.clone();
    let root_name = spans[root_idx].name.clone();
    let root_environment = spans[root_idx].environment.clone();

    let mut ordered: Vec<usize> = (0..spans.len()).collect();
    ordered.sort_by(|&a, &b| compare_span_order(&spans[a], &spans[b]));
    let mut server_first: Vec<usize> = ordered
        .iter()
        .copied()
        .filter(|&i| spans[i].kind == "server")
        .collect();
    server_first.extend(
        ordered
            .iter()
            .copied()
            .filter(|&i| spans[i].kind != "server"),
    );

    let mut meta_order = vec![root_idx];
    meta_order.extend(server_first.into_iter().filter(|&i| i != root_idx));

    let first_value = |f: fn(&ParsedSpan) -> Option<Value>| -> Option<Value> {
        meta_order.iter().find_map(|&i| f(&spans[i]))
    };
    let http_method = first_value(|s| http_method_of(s).map(Value::String))
        .and_then(|v| v.as_str().map(str::to_string));
    let http_route = first_value(|s| http_route_of(s).map(Value::String))
        .and_then(|v| v.as_str().map(str::to_string));
    let status_code = first_value(|s| http_status_of(s).map(|n| Value::Number(n.into())))
        .and_then(|v| v.as_i64());

    let mut min_start = i64::MAX;
    let mut max_end = f64::NEG_INFINITY;
    let mut error_count = 0i64;
    for span in &spans {
        if span.start_time_ms < min_start {
            min_start = span.start_time_ms;
        }
        let end = span.start_time_ms as f64 + span.duration_ms;
        if end > max_end {
            max_end = end;
        }
        if span.status == "error" {
            error_count += 1;
        }
    }
    let environment = root_environment.or_else(|| spans.iter().find_map(|s| s.environment.clone()));

    ParsedTrace {
        trace_id,
        service_name: root_service,
        root_name,
        http_method,
        http_route,
        status_code,
        environment,
        start_time_ms: min_start,
        duration_ms: round_ms((max_end - min_start as f64).max(0.0)),
        span_count: spans.len() as i64,
        error_count,
        spans,
    }
}

/// Parse and normalise an OTLP/HTTP JSON trace export.
pub fn parse_otlp_request(
    payload: &Value,
    max_spans_per_request: usize,
) -> Result<OtlpParseResult, OtlpPayloadError> {
    let max_spans = max_spans_per_request;
    let Some(payload_obj) = payload.as_object() else {
        return Err(OtlpPayloadError(
            "Expected a JSON object with a \"resourceSpans\" array.".to_string(),
        ));
    };
    let Some(resource_spans) = payload_obj.get("resourceSpans").and_then(|v| v.as_array()) else {
        return Err(OtlpPayloadError(
            "Expected \"resourceSpans\" to be an array (OTLP/HTTP JSON trace payload).".to_string(),
        ));
    };

    let mut rejections = Rejections {
        invalid: 0,
        duplicate: 0,
        over_cap: 0,
    };
    let mut attr_stats = AttributeStats::default();
    let mut seen_span_keys: HashSet<[u8; 48]> = HashSet::new();
    let mut spans_by_trace: HashMap<String, Vec<ParsedSpan>> = HashMap::new();
    let mut accepted = 0usize;

    for resource_span in resource_spans {
        let Some(resource_span) = resource_span.as_object() else {
            continue;
        };
        let resource_attrs = decode_resource_attributes(resource_span.get("resource"));
        let resource_service = attr_string(&resource_attrs, &["service.name"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let service_name = truncate_string(
            resource_service.as_deref().unwrap_or("unknown_service"),
            MAX_NAME_CHARS,
        )
        .0;
        let raw_service_version = attr_string(&resource_attrs, &["service.version"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let service_version =
            raw_service_version.map(|v| truncate_string(&v, MAX_SERVICE_VERSION_CHARS).0);
        let raw_environment = attr_string(
            &resource_attrs,
            &["deployment.environment", "deployment.environment.name"],
        )
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
        let environment = raw_environment.map(|v| truncate_string(&v, MAX_NAME_CHARS).0);

        let empty: Vec<Value> = Vec::new();
        let scope_spans = match resource_span.get("scopeSpans") {
            Some(Value::Array(a)) => a,
            _ => match resource_span.get("instrumentationLibrarySpans") {
                Some(Value::Array(a)) => a,
                _ => &empty,
            },
        };

        for scope_span in scope_spans {
            let Some(scope_obj) = scope_span.as_object() else {
                continue;
            };
            let Some(Value::Array(raw_spans)) = scope_obj.get("spans") else {
                continue;
            };

            for raw_span in raw_spans {
                if accepted >= max_spans {
                    rejections.over_cap += 1;
                    continue;
                }
                let Some(raw_span) = raw_span.as_object() else {
                    rejections.invalid += 1;
                    continue;
                };

                let Some(trace_id) = normalize_hex_id(as_string(raw_span.get("traceId")), 32)
                else {
                    rejections.invalid += 1;
                    continue;
                };
                let Some(span_id) = normalize_hex_id(as_string(raw_span.get("spanId")), 16) else {
                    rejections.invalid += 1;
                    continue;
                };

                let parent_span_id = normalize_hex_id(as_string(raw_span.get("parentSpanId")), 16);

                let start_ns = raw_span.get("startTimeUnixNano").and_then(parse_unix_nano);
                let end_ns = raw_span.get("endTimeUnixNano").and_then(parse_unix_nano);
                let (Some(start_ns), Some(end_ns)) = (start_ns, end_ns) else {
                    rejections.invalid += 1;
                    continue;
                };

                let mut duplicate_key = [0u8; 48];
                duplicate_key[..32].copy_from_slice(trace_id.as_bytes());
                duplicate_key[32..].copy_from_slice(span_id.as_bytes());
                if !seen_span_keys.insert(duplicate_key) {
                    rejections.duplicate += 1;
                    continue;
                }

                let raw_name = as_string(raw_span.get("name")).unwrap_or("");
                let name = if raw_name.is_empty() {
                    "(unnamed)".to_string()
                } else {
                    truncate_string(raw_name, MAX_NAME_CHARS).0
                };
                let (status, status_message) = normalize_status(raw_span.get("status"));
                let attributes =
                    sanitize_span_attributes(raw_span.get("attributes"), &mut attr_stats);

                let span = ParsedSpan {
                    trace_id: trace_id.clone(),
                    span_id,
                    parent_span_id,
                    service_name: service_name.clone(),
                    service_version: service_version.clone(),
                    environment: environment.clone(),
                    name,
                    kind: normalize_kind(raw_span.get("kind")).to_string(),
                    start_time_ms: nano_to_epoch_ms(start_ns),
                    duration_ms: nano_delta_to_ms(start_ns, end_ns),
                    self_time_ms: 0.0,
                    status: status.to_string(),
                    status_message,
                    attributes,
                };
                spans_by_trace.entry(trace_id).or_default().push(span);
                accepted += 1;
            }
        }
    }

    let mut traces: Vec<ParsedTrace> = spans_by_trace
        .into_iter()
        .map(|(trace_id, spans)| build_trace(trace_id, spans))
        .collect();
    traces.sort_by(|a, b| {
        a.start_time_ms
            .cmp(&b.start_time_ms)
            .then_with(|| a.trace_id.cmp(&b.trace_id))
    });

    let mut notes = Vec::new();
    if rejections.invalid > 0 {
        notes.push(format!("rejected {} malformed span(s)", rejections.invalid));
    }
    if rejections.duplicate > 0 {
        notes.push(format!(
            "rejected {} span(s) with duplicate span ids",
            rejections.duplicate
        ));
    }
    if rejections.over_cap > 0 {
        notes.push(format!(
            "rejected {} span(s) over the {}-span request cap",
            rejections.over_cap, max_spans
        ));
    }
    if attr_stats.sensitive_dropped > 0 {
        notes.push(format!(
            "dropped {} sensitive attribute(s)",
            attr_stats.sensitive_dropped
        ));
    }
    if attr_stats.over_cap_dropped > 0 {
        notes.push(format!(
            "dropped {} attribute(s) over the {}-attribute cap",
            attr_stats.over_cap_dropped, MAX_ATTRIBUTES_PER_SPAN
        ));
    }
    if attr_stats.values_truncated > 0 {
        notes.push(format!(
            "truncated {} attribute value(s)",
            attr_stats.values_truncated
        ));
    }

    let rejected_spans = rejections.invalid + rejections.duplicate + rejections.over_cap;
    Ok(OtlpParseResult {
        traces,
        accepted_spans: accepted,
        rejected_spans,
        error_message: reason_summary(&rejections, max_spans),
        notes,
    })
}

/// Parse an OTLP/HTTP JSON body (bytes) into traces.
pub fn parse_otlp_bytes(
    body: &[u8],
    max_spans_per_request: usize,
) -> Result<OtlpParseResult, ParseBytesError> {
    let payload: Value =
        serde_json::from_slice(body).map_err(|e| ParseBytesError::MalformedJson(e.to_string()))?;
    parse_otlp_request(&payload, max_spans_per_request)
        .map_err(|e| ParseBytesError::InvalidPayload(e.0))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseBytesError {
    MalformedJson(String),
    InvalidPayload(String),
}

impl std::fmt::Display for ParseBytesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseBytesError::MalformedJson(m) => write!(f, "Malformed JSON body: {m}"),
            ParseBytesError::InvalidPayload(m) => write!(f, "Invalid OTLP payload: {m}"),
        }
    }
}

impl std::error::Error for ParseBytesError {}

/// Default ingest parser used by the Worker.
pub fn parse_default(body: &[u8]) -> Result<OtlpParseResult, ParseBytesError> {
    parse_otlp_bytes(body, MAX_SPANS_PER_REQUEST)
}

/// Borrowed view of `TraceBlob` for the common untruncated path, avoiding a
/// deep clone of every span before serialisation.
#[derive(Serialize)]
struct TraceBlobRef<'a> {
    version: u8,
    spans: &'a [ParsedSpan],
    #[serde(skip_serializing_if = "is_false")]
    truncated: bool,
    #[serde(skip_serializing_if = "is_zero")]
    omitted_spans: usize,
}

/// Serialise a trace's spans into the stored blob, trimming the least useful
/// spans if the blob would exceed `max_bytes` (keeps the slowest spans by
/// duration so hotspots survive).
pub fn build_trace_blob(trace: &ParsedTrace, max_bytes: usize) -> (String, bool) {
    let full = TraceBlobRef {
        version: 1,
        spans: &trace.spans,
        truncated: false,
        omitted_spans: 0,
    };
    let full_json =
        serde_json::to_string(&full).unwrap_or_else(|_| "{\"version\":1,\"spans\":[]}".to_string());
    if full_json.len() <= max_bytes {
        return (full_json, false);
    }

    let mut ranked: Vec<&ParsedSpan> = trace.spans.iter().collect();
    ranked.sort_by(|a, b| {
        b.duration_ms
            .partial_cmp(&a.duration_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.self_time_ms
                    .partial_cmp(&a.self_time_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.start_time_ms.cmp(&b.start_time_ms))
            .then_with(|| a.span_id.cmp(&b.span_id))
    });

    // Reserve room for the wrapper fields.
    let wrapper_overhead = 96usize;
    let budget = max_bytes.saturating_sub(wrapper_overhead);
    let mut kept: Vec<ParsedSpan> = Vec::new();
    let mut used = 0usize;
    for span in &ranked {
        let size = serde_json::to_string(span)
            .map(|s| s.len() + 1)
            .unwrap_or(0);
        if used + size > budget {
            break;
        }
        used += size;
        kept.push((*span).clone());
    }
    // Keep the original (payload) order among kept spans.
    let kept_ids: HashSet<&str> = kept.iter().map(|s| s.span_id.as_str()).collect();
    let mut ordered: Vec<ParsedSpan> = trace
        .spans
        .iter()
        .filter(|s| kept_ids.contains(s.span_id.as_str()))
        .cloned()
        .collect();
    if ordered.is_empty() && !trace.spans.is_empty() {
        ordered.push((*ranked[0]).clone());
    }

    let omitted = trace.spans.len().saturating_sub(ordered.len());
    let blob = TraceBlob {
        version: 1,
        spans: ordered,
        truncated: true,
        omitted_spans: omitted,
    };
    let json =
        serde_json::to_string(&blob).unwrap_or_else(|_| "{\"version\":1,\"spans\":[]}".to_string());
    (json, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::redact::is_sensitive_key;
    use serde_json::json;

    const FIXTURE: &str = include_str!("../../../fixtures/sample-otlp.json");

    fn spans_payload(spans: Vec<Value>) -> Value {
        json!({
            "resourceSpans": [{
                "resource": {"attributes": [
                    {"key": "service.name", "value": {"stringValue": "svc"}},
                    {"key": "deployment.environment", "value": {"stringValue": "test"}}
                ]},
                "scopeSpans": [{"spans": spans}]
            }]
        })
    }

    #[test]
    fn parses_fixture_into_three_traces_and_22_spans() {
        let result = parse_default(FIXTURE.as_bytes()).unwrap();
        assert_eq!(result.traces.len(), 3);
        assert_eq!(result.accepted_spans, 22);
        assert_eq!(result.rejected_spans, 0);
        assert!(result.error_message.is_none());

        let items = result
            .traces
            .iter()
            .find(|t| t.http_route.as_deref() == Some("/api/items"))
            .unwrap();
        assert_eq!(items.http_method.as_deref(), Some("GET"));
        assert_eq!(items.service_name, "olantis");
        assert_eq!(items.status_code, Some(200));
        assert_eq!(items.duration_ms, 218.4);
        assert_eq!(items.environment.as_deref(), Some("production"));

        // No sensitive keys survived anywhere in the fixture.
        for trace in &result.traces {
            for span in &trace.spans {
                for key in span.attributes.keys() {
                    assert!(!is_sensitive_key(key), "sensitive key leaked: {key}");
                }
                assert!(!span
                    .attributes
                    .contains_key("http.request.header.authorization"));
                assert!(!span.attributes.contains_key("db.statement"));
            }
        }

        let db_span = items
            .spans
            .iter()
            .find(|s| s.name == "db.query items")
            .expect("db span present");
        assert_eq!(db_span.self_time_ms, 118.6);
        assert_eq!(db_span.service_version.as_deref(), Some("1.4.2"));

        let orders = result
            .traces
            .iter()
            .find(|t| t.http_route.as_deref() == Some("/api/orders"))
            .unwrap();
        assert_eq!(orders.error_count, 2);
        assert_eq!(
            orders
                .spans
                .iter()
                .find(|s| s.name == "orders.process")
                .map(|s| s.service_name.as_str()),
            Some("orders-worker")
        );
    }

    #[test]
    fn error_message_and_partial_success_accounting() {
        let payload = spans_payload(vec![
            json!({"traceId": "not-hex", "spanId": "a100000000000001", "startTimeUnixNano": "1", "endTimeUnixNano": "2"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000001", "startTimeUnixNano": "1", "endTimeUnixNano": "2", "name": "ok"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000001", "startTimeUnixNano": "1", "endTimeUnixNano": "2", "name": "dup"}),
        ]);
        let result = parse_otlp_request(&payload, 2).unwrap();
        assert_eq!(result.accepted_spans, 1);
        assert_eq!(result.rejected_spans, 2);
        assert_eq!(
            result.error_message.as_deref(),
            Some("Rejected 2 spans: 1 malformed, 1 duplicate span id.")
        );
        assert_eq!(result.traces[0].spans[0].name, "ok");
    }

    #[test]
    fn rejects_non_otlp_payloads() {
        assert!(matches!(
            parse_otlp_request(&json!([]), 10),
            Err(OtlpPayloadError(_))
        ));
        assert!(matches!(
            parse_otlp_request(&json!({}), 10),
            Err(OtlpPayloadError(_))
        ));
        assert!(matches!(
            parse_otlp_request(&json!({"resourceSpans": {}}), 10),
            Err(OtlpPayloadError(_))
        ));
        assert!(matches!(
            parse_default(b"{bad json"),
            Err(ParseBytesError::MalformedJson(_))
        ));
    }

    #[test]
    fn computes_self_time_with_overlap_clamp() {
        let payload = spans_payload(vec![
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000001", "name": "parent", "kind": 2, "startTimeUnixNano": "1000000", "endTimeUnixNano": "11000000"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000002", "parentSpanId": "a100000000000001", "name": "c1", "startTimeUnixNano": "2000000", "endTimeUnixNano": "8000000"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000003", "parentSpanId": "a100000000000001", "name": "c2", "startTimeUnixNano": "3000000", "endTimeUnixNano": "9000000"}),
        ]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        let spans = &result.traces[0].spans;
        // Parent duration 10ms; children durations 6ms + 6ms overlap -> self time clamped to 0.
        assert_eq!(spans[0].self_time_ms, 0.0);
        assert_eq!(spans[1].self_time_ms, 6.0);
        assert_eq!(spans[2].self_time_ms, 6.0);
        // Trace window uses min start / max end, not summed durations.
        assert_eq!(result.traces[0].duration_ms, 10.0);
    }

    #[test]
    fn selects_root_by_server_kind_then_earliest() {
        let payload = spans_payload(vec![
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000001", "name": "first-root-internal", "kind": 1, "startTimeUnixNano": "1000000000", "endTimeUnixNano": "2000000000"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000002", "name": "second-root-server", "kind": 2, "startTimeUnixNano": "1500000000", "endTimeUnixNano": "9000000000"}),
        ]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        assert_eq!(result.traces[0].service_name, "svc");
        assert_eq!(result.traces[0].root_name, "second-root-server");
    }

    #[test]
    fn falls_back_to_orphans_when_root_is_missing() {
        let payload = spans_payload(vec![json!({
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            "spanId": "a100000000000002",
            "parentSpanId": "ffffffffffffffff",
            "name": "orphan",
            "startTimeUnixNano": "1000000",
            "endTimeUnixNano": "2000000"
        })]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        assert_eq!(result.traces[0].root_name, "orphan");
        assert_eq!(result.traces[0].spans[0].self_time_ms, 1.0);
        assert_eq!(result.traces[0].duration_ms, 1.0);
    }

    #[test]
    fn normalises_kind_and_status_names_and_numbers() {
        assert_eq!(normalize_kind(Some(&json!(0))), "unspecified");
        assert_eq!(normalize_kind(Some(&json!(5))), "consumer");
        assert_eq!(normalize_kind(Some(&json!(99))), "internal");
        assert_eq!(normalize_kind(Some(&json!("SPAN_KIND_CLIENT"))), "client");
        assert_eq!(normalize_kind(Some(&json!("span_kind_Client"))), "client");
        assert_eq!(normalize_kind(Some(&json!("producer"))), "producer");
        assert_eq!(normalize_kind(Some(&json!("SPAN_KIND_"))), "unspecified");
        assert_eq!(normalize_kind(None), "internal");
        assert_eq!(
            normalize_status(Some(&json!({"code": 1, "message": "ok"}))).0,
            "ok"
        );
        assert_eq!(
            normalize_status(Some(
                &json!({"code": "STATUS_CODE_ERROR", "message": "boom"})
            )),
            ("error", Some("boom".to_string()))
        );
        assert_eq!(
            normalize_status(Some(
                &json!({"code": "status_code_error", "message": "low"})
            ))
            .0,
            "error"
        );
        assert_eq!(normalize_status(None), ("unset", None));
    }

    #[test]
    fn caps_attributes_and_drops_url_query_data() {
        let mut attrs = vec![
            json!({"key": "url.full", "value": {"stringValue": "https://u:p@ex.com/a?token=1#f"}}),
        ];
        for i in 0..40 {
            attrs.push(json!({"key": format!("k{i}"), "value": {"stringValue": "v"}}));
        }
        attrs.push(json!({"key": "http.request.header.authorization", "value": {"stringValue": "Bearer secret"}}));
        let payload = spans_payload(vec![json!({
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            "spanId": "a100000000000001",
            "name": "n",
            "startTimeUnixNano": "1000000000",
            "endTimeUnixNano": "2000000000",
            "attributes": attrs
        })]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        let span = &result.traces[0].spans[0];
        assert_eq!(span.attributes.len(), 32);
        assert_eq!(
            span.attributes.get("url.full").and_then(|v| v.as_str()),
            Some("https://[redacted]@ex.com/a?[redacted]")
        );
        assert!(!span
            .attributes
            .contains_key("http.request.header.authorization"));
        assert!(result
            .notes
            .iter()
            .any(|n| n.contains("sensitive attribute")));
        assert!(result.notes.iter().any(|n| n.contains("32-attribute cap")));
    }

    #[test]
    fn sanitises_attribute_shapes_caps_truncation_and_duplicates() {
        let long_key = "z".repeat(130);
        let long_unicode_value = "é".repeat(600);
        let attrs = vec![
            json!({"key": "url.full", "value": {"stringValue": "https://u:p@example.com/a?token=1#frag"}}),
            json!({"key": "accessToken", "value": {"stringValue": "secret"}}),
            json!({"key": "http.request.header.x_csrf_token", "value": {"stringValue": "secret"}}),
            json!({"key": "db.statement", "value": {"stringValue": "select 1"}}),
            json!({"key": "binary.data", "value": {"bytesValue": "AQID"}}),
            json!({"key": "http.response.status_code", "value": {"intValue": "503"}}),
            json!({"key": "array.value", "value": {"arrayValue": {"values": [{"intValue": "1"}, {"stringValue": "a"}]}}}),
            json!({"key": "kv.list", "value": {"kvlistValue": {"values": [
                {"key": "ok", "value": {"intValue": "1"}},
                {"key": "authorization", "value": {"stringValue": "secret"}}
            ]}}}),
            json!({"key": long_key, "value": {"stringValue": "long key"}}),
            json!({"key": "dup", "value": {"stringValue": "first"}}),
            json!({"key": "dup", "value": {"stringValue": "second"}}),
            json!({"key": "unicode.value", "value": {"stringValue": long_unicode_value}}),
            json!({"key": "custom.note", "value": {"stringValue": "hello"}}),
            json!({"key": "missing.value"}),
        ];
        let payload = spans_payload(vec![json!({
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            "spanId": "a100000000000001",
            "name": "n",
            "startTimeUnixNano": "1000000000",
            "endTimeUnixNano": "2000000000",
            "attributes": attrs
        })]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        let attrs = &result.traces[0].spans[0].attributes;
        assert_eq!(attrs.len(), 9);
        assert_eq!(
            attrs.get("url.full"),
            Some(&json!("https://[redacted]@example.com/a?[redacted]"))
        );
        assert_eq!(attrs.get("binary.data"), Some(&json!("[bytes omitted]")));
        assert_eq!(attrs.get("http.response.status_code"), Some(&json!(503)));
        assert_eq!(attrs.get("array.value"), Some(&json!([1, "a"])));
        assert_eq!(attrs.get("kv.list"), Some(&json!({"ok": 1})));
        assert_eq!(attrs.get("dup"), Some(&json!("second")));
        assert_eq!(attrs.get("custom.note"), Some(&json!("hello")));
        assert!(!attrs.contains_key("missing.value"));
        let truncated_key = "z".repeat(MAX_ATTRIBUTE_KEY_CHARS);
        assert_eq!(attrs.get(&truncated_key), Some(&json!("long key")));
        assert_eq!(
            attrs.get("unicode.value"),
            Some(&json!("é".repeat(MAX_ATTRIBUTE_VALUE_CHARS)))
        );
        for key in [
            "accessToken",
            "http.request.header.x_csrf_token",
            "db.statement",
        ] {
            assert!(!attrs.contains_key(key), "sensitive key kept: {key}");
        }
        assert!(result
            .notes
            .iter()
            .any(|n| n == "dropped 3 sensitive attribute(s)"));
        assert!(result
            .notes
            .iter()
            .any(|n| n == "truncated 2 attribute value(s)"));
    }

    #[test]
    fn sanitises_object_form_attributes() {
        let payload = spans_payload(vec![json!({
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            "spanId": "a100000000000001",
            "name": "n",
            "startTimeUnixNano": "1000000000",
            "endTimeUnixNano": "2000000000",
            "attributes": {
                "authorization": {"stringValue": "secret"},
                "api.url": {"stringValue": "https://example.com/x?a=1"},
                "ok": {"stringValue": "yes"}
            }
        })]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        let attrs = &result.traces[0].spans[0].attributes;
        assert_eq!(attrs.len(), 2);
        assert_eq!(
            attrs.get("api.url"),
            Some(&json!("https://example.com/x?[redacted]"))
        );
        assert_eq!(attrs.get("ok"), Some(&json!("yes")));
        assert!(result
            .notes
            .iter()
            .any(|n| n.contains("1 sensitive attribute")));
    }

    #[test]
    fn normalises_ids_and_ignores_zero_or_invalid_parents() {
        let payload = spans_payload(vec![
            json!({
                "traceId": "4BF92F3577B34DA6A3CE929D0E0E4736",
                "spanId": "A100000000000001",
                "parentSpanId": "0000000000000000",
                "name": "root",
                "startTimeUnixNano": "1000000000",
                "endTimeUnixNano": "2000000000"
            }),
            json!({
                "traceId": "00000000000000000000000000000000",
                "spanId": "a100000000000002",
                "name": "zero-trace",
                "startTimeUnixNano": "1000000000",
                "endTimeUnixNano": "2000000000"
            }),
            json!({
                "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
                "spanId": "a100000000000003",
                "parentSpanId": "A100000000000001",
                "name": "child",
                "startTimeUnixNano": "1100000000",
                "endTimeUnixNano": "1200000000"
            }),
        ]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        assert_eq!(result.accepted_spans, 2);
        assert_eq!(result.rejected_spans, 1);
        let spans = &result.traces[0].spans;
        let root = spans.iter().find(|s| s.name == "root").unwrap();
        let child = spans.iter().find(|s| s.name == "child").unwrap();
        assert_eq!(root.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
        assert_eq!(root.span_id, "a100000000000001");
        assert_eq!(root.parent_span_id, None);
        assert_eq!(child.parent_span_id.as_deref(), Some("a100000000000001"));
    }

    #[test]
    fn trims_blob_over_size_cap_keeping_largest_spans() {
        let payload = spans_payload(vec![
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000001", "name": "small", "startTimeUnixNano": "1000000000", "endTimeUnixNano": "2000000000"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "a100000000000002", "name": "big", "startTimeUnixNano": "1000000000", "endTimeUnixNano": "9000000000"}),
        ]);
        let result = parse_otlp_request(&payload, 10).unwrap();
        let trace = &result.traces[0];
        let (blob_json, truncated) = build_trace_blob(trace, 300);
        assert!(truncated);
        let blob: TraceBlob = serde_json::from_str(&blob_json).unwrap();
        assert!(blob.truncated);
        assert!(blob.spans.len() < trace.spans.len());
        assert_eq!(blob.omitted_spans, trace.spans.len() - blob.spans.len());
    }
}
