//! Repeatable benchmark for the trace ingest core path.
//!
//! Run from `trace/`:
//!
//! ```text
//! cargo run --release --locked -p pulse-trace-core --example ingest_bench
//! cargo run --release --locked -p pulse-trace-core --example ingest_bench -- --iterations 50
//! ```
//!
//! The iteration count also accepts `INGEST_BENCH_ITERATIONS=50`.
//!
//! The benchmark parses the sample fixture plus deterministic synthetic
//! OTLP/HTTP JSON payloads covering small, medium, large, attribute-heavy,
//! many-trace and large-single-trace requests. Each phase is measured
//! separately after a warmup:
//!
//! 1. `parse_default` (`parse_otlp_bytes`)
//! 2. `build_ingest_statements_default` (trace blobs + upsert statements)
//! 3. `build_pipeline_batch_json` (Hrana batch request body)

use std::fmt::Write as _;
use std::hint::black_box;
use std::time::{Duration, Instant};

use pulse_trace_core::{
    build_ingest_statements_default, build_pipeline_batch_json, parse_default, Arg,
    OtlpParseResult, Stmt, MAX_BODY_BYTES, MAX_SPANS_PER_REQUEST,
};

const BASE_START_NS: u64 = 1_797_539_400_000_000_000;
const RECEIVED_AT_MS: i64 = 1_797_539_400_000;
const DEFAULT_ITERATIONS: usize = 20;
const WARMUP_ITERATIONS: usize = 3;

const FIXTURE: &str = include_str!("../../../fixtures/sample-otlp.json");

const SERVICES: [&str; 4] = ["olantis", "orders-worker", "portfolio-v2", "payments-api"];
const ROUTES: [&str; 4] = ["/api/items", "/api/orders", "/api/projects", "/api/users"];
const METHODS: [&str; 3] = ["GET", "POST", "PUT"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum AttrProfile {
    Standard,
    Lean,
    Heavy,
}

#[derive(Clone, Copy)]
struct Shape {
    name: &'static str,
    traces: usize,
    spans_per_trace: usize,
    profile: AttrProfile,
    min_bytes: usize,
    max_bytes: usize,
}

const SHAPES: &[Shape] = &[
    Shape {
        name: "batch64",
        traces: 8,
        spans_per_trace: 8,
        profile: AttrProfile::Standard,
        min_bytes: 40 * 1024,
        max_bytes: 80 * 1024,
    },
    Shape {
        name: "batch256",
        traces: 32,
        spans_per_trace: 8,
        profile: AttrProfile::Standard,
        min_bytes: 150 * 1024,
        max_bytes: 320 * 1024,
    },
    Shape {
        name: "batch512",
        traces: 64,
        spans_per_trace: 8,
        profile: AttrProfile::Standard,
        min_bytes: 280 * 1024,
        max_bytes: 560 * 1024,
    },
    Shape {
        name: "attrs_heavy",
        traces: 16,
        spans_per_trace: 16,
        profile: AttrProfile::Heavy,
        min_bytes: 900 * 1024,
        max_bytes: MAX_BODY_BYTES,
    },
    Shape {
        name: "max_traces",
        traces: 1000,
        spans_per_trace: 2,
        profile: AttrProfile::Lean,
        min_bytes: 512 * 1024,
        max_bytes: MAX_BODY_BYTES,
    },
    Shape {
        name: "single_trace",
        traces: 1,
        spans_per_trace: 2000,
        profile: AttrProfile::Lean,
        min_bytes: 512 * 1024,
        max_bytes: MAX_BODY_BYTES,
    },
];

struct Case {
    name: &'static str,
    payload: String,
    expected_traces: usize,
    expected_spans: usize,
    expected_attr_count: Option<usize>,
    min_bytes: usize,
    max_bytes: usize,
}

impl Case {
    fn fixture() -> Case {
        let payload = FIXTURE.to_string();
        Case {
            name: "fixture",
            payload,
            expected_traces: 3,
            expected_spans: 22,
            expected_attr_count: None,
            min_bytes: 20 * 1024,
            max_bytes: 32 * 1024,
        }
    }

    fn generated(shape: Shape) -> Case {
        let payload = generate_payload(shape);
        let spans = shape
            .traces
            .checked_mul(shape.spans_per_trace)
            .expect("shape span count should not overflow");
        Case {
            name: shape.name,
            payload,
            expected_traces: shape.traces,
            expected_spans: spans,
            expected_attr_count: (shape.profile == AttrProfile::Heavy).then_some(32),
            min_bytes: shape.min_bytes,
            max_bytes: shape.max_bytes,
        }
    }
}

struct AttrList<'a> {
    out: &'a mut String,
    first: bool,
}

impl<'a> AttrList<'a> {
    fn new(out: &'a mut String) -> Self {
        AttrList { out, first: true }
    }

    fn sep(&mut self) {
        if !self.first {
            self.out.push(',');
        }
        self.first = false;
    }

    fn string(&mut self, key: &str, value: &str) {
        self.sep();
        self.out.push_str("{\"key\":");
        push_json_string(self.out, key);
        self.out.push_str(",\"value\":{\"stringValue\":");
        push_json_string(self.out, value);
        self.out.push_str("}}");
    }

    fn int(&mut self, key: &str, value: i64) {
        self.sep();
        self.out.push_str("{\"key\":");
        push_json_string(self.out, key);
        let _ = write!(self.out, ",\"value\":{{\"intValue\":\"{}\"}}}}", value);
    }

    fn bool(&mut self, key: &str, value: bool) {
        self.sep();
        self.out.push_str("{\"key\":");
        push_json_string(self.out, key);
        let _ = write!(
            self.out,
            ",\"value\":{{\"boolValue\":{}}}}}",
            if value { "true" } else { "false" }
        );
    }
}

fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn trace_id(trace_idx: usize) -> String {
    format!("{:032x}", trace_idx + 1)
}

fn span_id(serial: usize) -> String {
    format!("{:016x}", serial + 1)
}

fn long_attr_value(span_serial: usize, attr_idx: usize, len: usize) -> String {
    let mut value = format!("ctx-{span_serial:05}-{attr_idx:02}-");
    let pattern = "0123456789abcdef";
    let mut next = (attr_idx + span_serial) % pattern.len();
    while value.len() < len {
        value.push(pattern.as_bytes()[next] as char);
        next = (next + 1) % pattern.len();
    }
    value.truncate(len);
    value
}

fn write_span(out: &mut String, shape: Shape, trace_idx: usize, span_idx: usize, trace_id: &str) {
    let route = ROUTES[trace_idx % ROUTES.len()];
    let method = METHODS[(trace_idx + span_idx) % METHODS.len()];
    let service = SERVICES[trace_idx % SERVICES.len()];
    let is_error_trace = trace_idx % 11 == 0;

    let span_serial = trace_idx * shape.spans_per_trace + span_idx;
    let current_span_id = span_id(span_serial);
    let parent_span_id = if span_idx == 0 {
        None
    } else {
        let parent_idx = if shape.spans_per_trace <= 16 || span_idx % 16 == 0 {
            0
        } else {
            (span_idx / 16) * 16
        };
        let parent_serial = trace_idx * shape.spans_per_trace + parent_idx;
        Some(span_id(parent_serial))
    };

    let trace_start_ns = BASE_START_NS + (trace_idx as u64) * 250_000_000;
    let span_start_ns = trace_start_ns + (span_idx as u64) * 2_000_000;
    let duration_ms = if span_idx == 0 {
        50 + (shape.spans_per_trace as u64) * 2 + (trace_idx as u64 % 13) * 3
    } else {
        2 + ((span_idx as u64 * 7 + trace_idx as u64 * 3) % 19)
    };
    let span_end_ns = span_start_ns + duration_ms * 1_000_000;

    let (kind, name) = if span_idx == 0 {
        (2u8, format!("{method} {route}"))
    } else {
        let slot = span_idx % 8;
        let (kind, base) = match slot {
            1 => (1, "auth.session"),
            2 => (3, "db.query items"),
            3 => (3, "cache.get items"),
            4 => (3, "upstream.fetch pricing"),
            5 => (1, "serialize.json"),
            6 => (1, "dns.lookup"),
            7 => (1, "net.connect"),
            _ => (1, "worker.task"),
        };
        if span_idx > 8 {
            (kind, format!("{base} [{}]", span_idx / 8))
        } else {
            (kind, base.to_string())
        }
    };

    out.push_str("{\"traceId\":");
    push_json_string(out, trace_id);
    out.push_str(",\"spanId\":");
    push_json_string(out, &current_span_id);
    if let Some(parent) = parent_span_id.as_deref() {
        out.push_str(",\"parentSpanId\":");
        push_json_string(out, parent);
    }
    out.push_str(",\"name\":");
    push_json_string(out, &name);
    let _ = write!(out, ",\"kind\":{kind}");
    out.push_str(",\"startTimeUnixNano\":");
    push_json_string(out, &span_start_ns.to_string());
    out.push_str(",\"endTimeUnixNano\":");
    push_json_string(out, &span_end_ns.to_string());
    out.push_str(",\"attributes\":[");

    {
        let mut attrs = AttrList::new(out);
        match shape.profile {
            AttrProfile::Standard => write_standard_attrs(
                &mut attrs,
                span_idx,
                span_serial,
                service,
                route,
                method,
                is_error_trace,
            ),
            AttrProfile::Lean => write_lean_attrs(
                &mut attrs,
                span_idx,
                span_serial,
                service,
                route,
                method,
                is_error_trace,
            ),
            AttrProfile::Heavy => write_heavy_attrs(
                &mut attrs,
                span_serial,
                span_idx,
                method,
                route,
                is_error_trace,
            ),
        }
    }

    out.push_str("],\"status\":");
    let span_is_error =
        (span_idx == 0 && is_error_trace) || (span_idx > 0 && is_error_trace && span_idx % 8 == 4);
    if span_is_error {
        out.push_str("{\"code\":2,\"message\":\"upstream timeout\"}");
    } else if span_idx == 0 || span_idx % 5 == 0 {
        out.push_str("{\"code\":1}");
    } else {
        out.push_str("{\"code\":0}");
    }
    out.push('}');
}

fn write_standard_attrs(
    attrs: &mut AttrList<'_>,
    span_idx: usize,
    span_serial: usize,
    service: &str,
    route: &str,
    method: &str,
    is_error_trace: bool,
) {
    if span_idx == 0 {
        attrs.string("http.request.method", method);
        attrs.string("http.route", route);
        attrs.int(
            "http.response.status_code",
            if is_error_trace { 500 } else { 200 },
        );
        attrs.string(
            "url.full",
            &format!("https://{service}.example{route}?token=supersecret&page=2"),
        );
        attrs.string("client.address", "203.0.113.24");
        attrs.string(
            "user_agent.original",
            "Mozilla/5.0 (compatible; pulse-trace-bench/1.0)",
        );
        attrs.string("network.protocol.version", "1.1");
        attrs.string("app.request.id", &format!("req_bench_{span_serial:06}"));
        attrs.int("http.request.body.size", 0);
        attrs.string(
            "http.request.header.authorization",
            "Bearer sk_bench_do_not_store",
        );
        attrs.string("http.request.header.cookie", "session=bench-secret");
        return;
    }

    match span_idx % 8 {
        1 => {
            attrs.string("user.id", &format!("usr_{:04}", 8000 + span_serial % 1000));
            attrs.string("auth.strategy", "cookie");
            attrs.string("auth.provider", "local");
            attrs.string("session.id", "sess_bench_should_be_dropped");
        }
        2 => {
            attrs.string("db.system", "postgresql");
            attrs.string("db.operation.name", "SELECT");
            attrs.string("db.namespace", service);
            attrs.string(
                "db.statement",
                "SELECT * FROM bench WHERE secret = 'drop-me'",
            );
            attrs.int("db.response.returned_rows", 24 + (span_serial % 100) as i64);
            attrs.string("server.address", "db.internal");
            attrs.int("server.port", 5432);
            attrs.int("db.query.timeout_ms", 2500);
        }
        3 => {
            attrs.string("cache.key", &format!("items:bench:{span_serial}"));
            attrs.bool("cache.hit", span_serial % 2 == 0);
            attrs.string("cache.system", "redis");
            attrs.string("cache.operation", "get");
            attrs.int("cache.key.size", 16 + (span_serial % 32) as i64);
        }
        4 => {
            attrs.string("http.request.method", "GET");
            attrs.string(
                "url.full",
                "https://pricing.internal/v2/quote?api_key=bench-secret&currency=EUR",
            );
            attrs.string("server.address", "pricing.internal");
            attrs.int("server.port", 443);
            attrs.int(
                "http.response.status_code",
                if is_error_trace { 504 } else { 200 },
            );
            attrs.int("http.response.body.size", 512 + (span_serial % 2048) as i64);
        }
        5 => {
            attrs.int("app.response.bytes", 18_432 + (span_serial % 4096) as i64);
            attrs.string("app.response.content_type", "application/json");
            attrs.string("app.serializer", "json");
            attrs.string(
                "app.response.body",
                "{\"items\":[...omitted by redaction...]}",
            );
        }
        6 => {
            attrs.string("dns.question.name", "pricing.internal");
            attrs.string("dns.question.type", "A");
            attrs.int("dns.answers.count", 1);
        }
        7 => {
            attrs.string("net.peer.name", "pricing.internal");
            attrs.int("net.peer.port", 443);
            attrs.string("net.transport", "tcp");
            attrs.string("net.peer.ip", "203.0.113.50");
        }
        _ => {
            attrs.string("app.task.kind", "order.sync");
            attrs.int("app.task.attempt", 1 + (span_serial % 3) as i64);
            attrs.string("app.task.queue", "orders");
            attrs.int("app.task.timeout_ms", 5000);
        }
    }
}

fn write_lean_attrs(
    attrs: &mut AttrList<'_>,
    span_idx: usize,
    span_serial: usize,
    service: &str,
    route: &str,
    method: &str,
    is_error_trace: bool,
) {
    if span_idx == 0 {
        attrs.string("http.request.method", method);
        attrs.string("http.route", route);
        attrs.int(
            "http.response.status_code",
            if is_error_trace { 500 } else { 200 },
        );
        attrs.string(
            "url.full",
            &format!("https://{service}.example{route}?page=2&token=hidden"),
        );
        return;
    }

    match span_idx % 8 {
        1 => {
            attrs.string("user.id", &format!("usr_{:04}", 8000 + span_serial % 1000));
        }
        2 => {
            attrs.string("db.system", "postgresql");
            attrs.int("db.response.returned_rows", 24 + (span_serial % 100) as i64);
        }
        3 => {
            attrs.string("cache.key", &format!("items:bench:{span_serial}"));
            attrs.bool("cache.hit", span_serial % 2 == 0);
        }
        4 => {
            attrs.string("http.request.method", "GET");
            attrs.int(
                "http.response.status_code",
                if is_error_trace { 504 } else { 200 },
            );
        }
        5 => {
            attrs.int("app.response.bytes", 18_432 + (span_serial % 4096) as i64);
        }
        6 => {
            attrs.string("dns.question.name", "pricing.internal");
        }
        7 => {
            attrs.string("net.peer.name", "pricing.internal");
            attrs.int("net.peer.port", 443);
        }
        _ => {
            attrs.string("app.task.kind", "order.sync");
        }
    }
}

fn write_heavy_attrs(
    attrs: &mut AttrList<'_>,
    span_serial: usize,
    span_idx: usize,
    method: &str,
    route: &str,
    is_error_trace: bool,
) {
    // 4 semantic attributes + 28 longer custom attributes = the 32-attribute cap.
    if span_idx == 0 {
        attrs.string("http.request.method", method);
        attrs.string("http.route", route);
        attrs.int(
            "http.response.status_code",
            if is_error_trace { 500 } else { 200 },
        );
        attrs.string(
            "url.full",
            &format!("https://olantis.example{route}?page=2&token=hidden"),
        );
    } else {
        attrs.string("app.operation", "render.panel");
        attrs.string("app.kind", "internal");
        attrs.string("server.address", "olantis.example");
        attrs.int("app.span.index", span_idx as i64);
    }
    for attr_idx in 0..28 {
        let key = format!("app.context.attr_{attr_idx:02}");
        let value = long_attr_value(span_serial, attr_idx, 64);
        attrs.string(&key, &value);
    }
}

fn generate_payload(shape: Shape) -> String {
    let resource_count = shape.traces.clamp(1, 4);
    let mut out = String::with_capacity((shape.min_bytes + shape.max_bytes) / 2);
    out.push_str("{\"resourceSpans\":[");

    for resource_idx in 0..resource_count {
        if resource_idx > 0 {
            out.push(',');
        }
        let start_trace = resource_idx * shape.traces / resource_count;
        let end_trace = (resource_idx + 1) * shape.traces / resource_count;
        let service = SERVICES[resource_idx % SERVICES.len()];
        let environment = if resource_idx % 3 == 2 {
            "preview"
        } else {
            "production"
        };

        out.push_str("{\"resource\":{\"attributes\":[");
        {
            let mut attrs = AttrList::new(&mut out);
            attrs.string("service.name", service);
            attrs.string("service.version", "1.4.2");
            attrs.string("deployment.environment", environment);
            attrs.string("telemetry.sdk.name", "opentelemetry");
            attrs.string("telemetry.sdk.language", "nodejs");
            attrs.string("host.name", &format!("bench-host-{}", resource_idx + 1));
        }
        out.push_str("]},\"scopeSpans\":[{\"scope\":{\"name\":\"@opentelemetry/instrumentation-http\",\"version\":\"0.60.0\"},\"spans\":[");

        let mut first_span = true;
        for trace_idx in start_trace..end_trace {
            let trace_id = trace_id(trace_idx);
            for span_idx in 0..shape.spans_per_trace {
                if !first_span {
                    out.push(',');
                }
                first_span = false;
                write_span(&mut out, shape, trace_idx, span_idx, &trace_id);
            }
        }

        out.push_str("]}]}");
    }

    out.push_str("]}");
    out
}

fn validate_case(case: &Case) -> Result<OtlpParseResult, String> {
    let bytes = case.payload.len();
    if bytes < case.min_bytes || bytes > case.max_bytes {
        return Err(format!(
            "{}: payload is {} bytes, expected {}..={} bytes",
            case.name, bytes, case.min_bytes, case.max_bytes
        ));
    }
    if bytes > MAX_BODY_BYTES {
        return Err(format!(
            "{}: payload is {} bytes, over the ingest {} byte limit",
            case.name, bytes, MAX_BODY_BYTES
        ));
    }
    if case.expected_spans > MAX_SPANS_PER_REQUEST {
        return Err(format!(
            "{}: expected {} spans, over the {} span cap",
            case.name, case.expected_spans, MAX_SPANS_PER_REQUEST
        ));
    }

    let parsed = parse_default(case.payload.as_bytes())
        .map_err(|e| format!("{}: parse failed: {e}", case.name))?;
    if let Some(message) = parsed.error_message.as_deref() {
        return Err(format!("{}: unexpected rejection: {message}", case.name));
    }
    if parsed.rejected_spans != 0 {
        return Err(format!(
            "{}: expected 0 rejected spans, got {}",
            case.name, parsed.rejected_spans
        ));
    }
    if parsed.accepted_spans != case.expected_spans {
        return Err(format!(
            "{}: expected {} accepted spans, got {}",
            case.name, case.expected_spans, parsed.accepted_spans
        ));
    }
    if parsed.traces.len() != case.expected_traces {
        return Err(format!(
            "{}: expected {} traces, got {}",
            case.name,
            case.expected_traces,
            parsed.traces.len()
        ));
    }
    let span_total: usize = parsed.traces.iter().map(|t| t.spans.len()).sum();
    if span_total != case.expected_spans {
        return Err(format!(
            "{}: expected {} spans in traces, got {}",
            case.name, case.expected_spans, span_total
        ));
    }
    if let Some(expected_attrs) = case.expected_attr_count {
        for trace in &parsed.traces {
            for span in &trace.spans {
                if span.attributes.len() != expected_attrs {
                    return Err(format!(
                        "{}: span {} has {} attributes, expected {}",
                        case.name,
                        span.span_id,
                        span.attributes.len(),
                        expected_attrs
                    ));
                }
            }
        }
    }
    Ok(parsed)
}

fn blob_and_pipeline_bytes(case: &Case, stmts: &[Stmt]) -> Result<(usize, usize), String> {
    if stmts.len() != case.expected_traces {
        return Err(format!(
            "{}: expected {} upsert statements, got {}",
            case.name,
            case.expected_traces,
            stmts.len()
        ));
    }
    let mut blob_bytes = 0usize;
    for stmt in stmts {
        if stmt.args.len() != 14 {
            return Err(format!(
                "{}: expected 14 upsert arguments, got {}",
                case.name,
                stmt.args.len()
            ));
        }
        match stmt.args.last() {
            Some(Arg::Text(blob)) if !blob.is_empty() => blob_bytes += blob.len(),
            _ => {
                return Err(format!(
                    "{}: upsert statement is missing its spans_json text argument",
                    case.name
                ))
            }
        }
    }
    let pipeline_bytes = build_pipeline_batch_json(stmts).len();
    Ok((blob_bytes, pipeline_bytes))
}

struct Stats {
    min: f64,
    median: f64,
}

impl Stats {
    fn from_samples(mut samples: Vec<f64>) -> Stats {
        assert!(!samples.is_empty(), "at least one sample is required");
        samples.sort_by(|a, b| a.total_cmp(b));
        let mid = samples.len() / 2;
        let median = if samples.len() % 2 == 0 {
            (samples[mid - 1] + samples[mid]) / 2.0
        } else {
            samples[mid]
        };
        Stats {
            min: samples[0],
            median,
        }
    }
}

fn measure<T>(warmup: usize, iterations: usize, mut run: impl FnMut() -> T) -> Stats {
    for _ in 0..warmup {
        black_box(run());
    }
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let started = Instant::now();
        let value = run();
        let elapsed: Duration = started.elapsed();
        black_box(value);
        samples.push(elapsed.as_secs_f64() * 1000.0);
    }
    Stats::from_samples(samples)
}

fn format_timing(stats: &Stats) -> String {
    format!("{:.3} ({:.3})", stats.median, stats.min)
}

fn usage() -> &'static str {
    "Usage: cargo run --release --locked -p pulse-trace-core --example ingest_bench -- [--iterations N]\n\
     Environment: INGEST_BENCH_ITERATIONS=N (default 20)"
}

fn parse_iterations(raw: &str) -> Result<usize, String> {
    let value: usize = raw
        .trim()
        .parse()
        .map_err(|_| format!("invalid iteration count: {raw:?}"))?;
    if value == 0 {
        return Err("iteration count must be at least 1".to_string());
    }
    Ok(value)
}

fn iterations_from_env_or_args() -> Result<usize, String> {
    let mut iter_arg: Option<usize> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                println!("{}", usage());
                std::process::exit(0);
            }
            "--iterations" | "--iters" => {
                let raw = args
                    .next()
                    .ok_or_else(|| format!("missing value for {arg}"))?;
                iter_arg = Some(parse_iterations(&raw)?);
            }
            other if other.starts_with("--iterations=") => {
                iter_arg = Some(parse_iterations(&other["--iterations=".len()..])?);
            }
            other if other.starts_with("--iters=") => {
                iter_arg = Some(parse_iterations(&other["--iters=".len()..])?);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    if let Some(iterations) = iter_arg {
        return Ok(iterations);
    }
    match std::env::var("INGEST_BENCH_ITERATIONS") {
        Ok(raw) if !raw.trim().is_empty() => parse_iterations(&raw),
        _ => Ok(DEFAULT_ITERATIONS),
    }
}

fn main() {
    let iterations = iterations_from_env_or_args().unwrap_or_else(|err| {
        eprintln!("error: {err}\n\n{}", usage());
        std::process::exit(2);
    });

    let mut cases = Vec::with_capacity(SHAPES.len() + 1);
    cases.push(Case::fixture());
    for shape in SHAPES.iter().copied() {
        cases.push(Case::generated(shape));
    }

    println!(
        "ingest_bench: {} iterations, {} warmup (timings in ms, median (min))",
        iterations, WARMUP_ITERATIONS
    );
    println!(
        "{:<12} {:>9} {:>6} {:>6} {:>12} {:>14} {:>18} {:>18} {:>18}",
        "case",
        "bytes",
        "traces",
        "spans",
        "blob_bytes",
        "pipeline_bytes",
        "parse_ms",
        "stmt_ms",
        "body_ms"
    );
    println!("{}", "-".repeat(121));

    for case in &cases {
        let parsed = validate_case(case).unwrap_or_else(|err| {
            eprintln!("error: {err}");
            std::process::exit(1);
        });
        let (stmts, notes) = build_ingest_statements_default(&parsed, RECEIVED_AT_MS);
        if let Some(note) = notes.iter().find(|n| n.contains("exceeded")) {
            eprintln!("error: {}: unexpected blob truncation: {note}", case.name);
            std::process::exit(1);
        }
        let (blob_bytes, pipeline_bytes) =
            blob_and_pipeline_bytes(case, &stmts).unwrap_or_else(|err| {
                eprintln!("error: {err}");
                std::process::exit(1);
            });

        let parse_stats = measure(WARMUP_ITERATIONS, iterations, || {
            parse_default(black_box(case.payload.as_bytes()))
                .unwrap_or_else(|e| panic!("{}: parse failed: {e}", case.name))
        });
        let stmt_stats = measure(WARMUP_ITERATIONS, iterations, || {
            build_ingest_statements_default(black_box(&parsed), RECEIVED_AT_MS)
        });
        let body_stats = measure(WARMUP_ITERATIONS, iterations, || {
            build_pipeline_batch_json(black_box(&stmts))
        });

        println!(
            "{:<12} {:>9} {:>6} {:>6} {:>12} {:>14} {:>18} {:>18} {:>18}",
            case.name,
            case.payload.len(),
            parsed.traces.len(),
            parsed.accepted_spans,
            blob_bytes,
            pipeline_bytes,
            format_timing(&parse_stats),
            format_timing(&stmt_stats),
            format_timing(&body_stats),
        );
    }
}
