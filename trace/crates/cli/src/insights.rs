//! Read/analysis commands for `pt traces list|show|summary`.

use std::collections::HashSet;

use anyhow::{bail, Context, Result};
use clap::Subcommand;
use pulse_trace_core::analysis::{
    clamped_self_time_spans, rank_trace_hotspots, summarize_traces, waterfall_order,
    ProjectSummary, TraceFilters, TraceRow, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT,
};
use pulse_trace_core::key::normalize_slug;
use pulse_trace_core::time::format_unix_ms_utc;
use serde_json::Value;

use crate::client::{now_ms, AdminClient};

const DEFAULT_SUMMARY_LIMIT: u32 = 500;

#[derive(Clone, Subcommand)]
pub enum TracesCmd {
    /// List recent traces (newest first) with metadata.
    List {
        /// Project slug (e.g. olantis).
        slug: String,
        /// Only traces for this exact http.route (e.g. /api/items).
        #[arg(long)]
        route: Option<String>,
        /// Only traces emitted in this deployment environment.
        #[arg(long)]
        environment: Option<String>,
        /// Only traces with at least one error span.
        #[arg(long)]
        errors: bool,
        /// Minimum trace duration in milliseconds.
        #[arg(long)]
        min_duration_ms: Option<f64>,
        /// Lookback window: e.g. 1h, 24h, 7d, 30d, or all (default: all).
        #[arg(long, default_value = "all")]
        since: String,
        /// Maximum traces to return (1-1000, default 200).
        #[arg(long)]
        limit: Option<u32>,
        /// Print JSON instead of a table.
        #[arg(long)]
        json: bool,
    },
    /// Show one trace: hotspot ranking, waterfall and span details.
    Show {
        /// Project slug (e.g. olantis).
        slug: String,
        /// 32-character trace id.
        trace_id: String,
        /// Also print stored attributes for each span.
        #[arg(long)]
        attrs: bool,
        /// Print JSON instead of the formatted view.
        #[arg(long)]
        json: bool,
    },
    /// Summarise traces: durations, errors, and hotspots by operation/service/route.
    Summary {
        /// Project slug (e.g. olantis).
        slug: String,
        /// Only include traces for this exact http.route.
        #[arg(long)]
        route: Option<String>,
        /// Only include traces emitted in this deployment environment.
        #[arg(long)]
        environment: Option<String>,
        /// Only include traces with at least one error span.
        #[arg(long)]
        errors: bool,
        /// Minimum trace duration in milliseconds.
        #[arg(long)]
        min_duration_ms: Option<f64>,
        /// Lookback window: e.g. 1h, 24h, 7d, 30d, or all (default: all).
        #[arg(long, default_value = "all")]
        since: String,
        /// Maximum traces sampled for the summary (1-1000, default 500).
        #[arg(long)]
        limit: Option<u32>,
        /// Maximum operations shown (default 15; 0 = all).
        #[arg(long, default_value_t = 15)]
        top: usize,
        /// Print JSON instead of the formatted summary.
        #[arg(long)]
        json: bool,
    },
}

pub fn run_traces(admin: &AdminClient, command: TracesCmd) -> Result<()> {
    match command {
        TracesCmd::List {
            slug,
            route,
            environment,
            errors,
            min_duration_ms,
            since,
            limit,
            json,
        } => run_list(
            admin,
            &slug,
            route,
            environment,
            errors,
            min_duration_ms,
            &since,
            limit.unwrap_or(DEFAULT_QUERY_LIMIT),
            json,
        ),
        TracesCmd::Show {
            slug,
            trace_id,
            attrs,
            json,
        } => run_show(admin, &slug, &trace_id, attrs, json),
        TracesCmd::Summary {
            slug,
            route,
            environment,
            errors,
            min_duration_ms,
            since,
            limit,
            top,
            json,
        } => run_summary(
            admin,
            &slug,
            route,
            environment,
            errors,
            min_duration_ms,
            &since,
            limit.unwrap_or(DEFAULT_SUMMARY_LIMIT),
            top,
            json,
        ),
    }
}

fn build_filters(
    route: Option<String>,
    environment: Option<String>,
    errors: bool,
    min_duration_ms: Option<f64>,
    since: &str,
    limit: u32,
) -> Result<TraceFilters> {
    if limit == 0 {
        bail!("--limit must be at least 1.");
    }
    if limit > MAX_QUERY_LIMIT {
        bail!("--limit must be at most {MAX_QUERY_LIMIT}.");
    }
    if let Some(min) = min_duration_ms {
        if !min.is_finite() || min < 0.0 {
            bail!("--min-duration-ms must be a non-negative number.");
        }
    }
    Ok(TraceFilters {
        route,
        environment,
        errors_only: errors,
        since_ms: parse_since_ms(since, now_ms())?,
        min_duration_ms,
        limit,
    })
}

#[allow(clippy::too_many_arguments)]
fn run_list(
    admin: &AdminClient,
    slug: &str,
    route: Option<String>,
    environment: Option<String>,
    errors: bool,
    min_duration_ms: Option<f64>,
    since: &str,
    limit: u32,
    json: bool,
) -> Result<()> {
    let slug = normalize_slug(slug).map_err(anyhow::Error::msg)?;
    let filters = build_filters(route, environment, errors, min_duration_ms, since, limit)?;
    let path = format!(
        "/admin/v1/projects/{slug}/traces?{}",
        build_query_string(&filters, false)
    );
    let resp = admin.get(&path)?;
    let traces_value = resp
        .get("traces")
        .cloned()
        .unwrap_or(Value::Array(Vec::new()));
    let traces: Vec<TraceRow> =
        serde_json::from_value(traces_value).context("invalid traces response")?;
    if json {
        println!("{}", serde_json::to_string_pretty(&traces)?);
    } else {
        print!("{}", render_trace_list(&slug, &traces, &filters, since));
    }
    Ok(())
}

fn run_show(
    admin: &AdminClient,
    slug: &str,
    trace_id: &str,
    attrs: bool,
    json: bool,
) -> Result<()> {
    let slug = normalize_slug(slug).map_err(anyhow::Error::msg)?;
    let path = format!(
        "/admin/v1/projects/{slug}/traces/{}",
        encode_query_value(trace_id.trim().to_ascii_lowercase().as_str())
    );
    let resp = admin.get(&path)?;
    let trace_value = resp
        .get("trace")
        .cloned()
        .context("response did not include \"trace\"")?;
    let trace: TraceRow = serde_json::from_value(trace_value).context("invalid trace response")?;
    if json {
        println!("{}", serde_json::to_string_pretty(&trace)?);
    } else {
        print!("{}", render_trace_detail(&trace, attrs));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_summary(
    admin: &AdminClient,
    slug: &str,
    route: Option<String>,
    environment: Option<String>,
    errors: bool,
    min_duration_ms: Option<f64>,
    since: &str,
    limit: u32,
    top: usize,
    json: bool,
) -> Result<()> {
    let slug = normalize_slug(slug).map_err(anyhow::Error::msg)?;
    let filters = build_filters(route, environment, errors, min_duration_ms, since, limit)?;
    let path = format!(
        "/admin/v1/projects/{slug}/traces?{}",
        build_query_string(&filters, true)
    );
    let resp = admin.get(&path)?;
    let traces_value = resp
        .get("traces")
        .cloned()
        .unwrap_or(Value::Array(Vec::new()));
    let traces: Vec<TraceRow> =
        serde_json::from_value(traces_value).context("invalid traces response")?;
    let summary = summarize_traces(&traces);
    let sampled_out = traces.len() >= filters.normalized_limit() as usize;
    if json {
        println!("{}", serde_json::to_string_pretty(&summary)?);
    } else {
        print!(
            "{}",
            render_summary(&slug, &summary, &filters, since, top, sampled_out)
        );
    }
    Ok(())
}

fn parse_since_ms(input: &str, now_ms: i64) -> Result<Option<i64>> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("all") {
        return Ok(None);
    }
    let unit_len = trimmed
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphabetic())
        .count();
    if unit_len == 0 {
        bail!("Invalid --since \"{input}\": use values like 1h, 24h, 7d, 30d or all.");
    }
    let split = trimmed.len() - unit_len;
    let (digits, unit) = trimmed.split_at(split);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        bail!("Invalid --since \"{input}\": use values like 1h, 24h, 7d, 30d or all.");
    }
    let count: i64 = digits
        .parse()
        .with_context(|| format!("Invalid --since \"{input}\": number is too large."))?;
    let multiplier = match unit.to_ascii_lowercase().as_str() {
        "ms" => 1,
        "s" => 1_000,
        "m" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        "w" => 604_800_000,
        _ => bail!("Invalid --since unit \"{unit}\": use ms, s, m, h, d or w."),
    };
    let delta = count.saturating_mul(multiplier);
    Ok(Some(now_ms.saturating_sub(delta)))
}

fn encode_query_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn build_query_string(filters: &TraceFilters, include_spans: bool) -> String {
    let mut parts = vec![format!("limit={}", filters.normalized_limit())];
    if include_spans {
        parts.push("include_spans=1".to_string());
    }
    if let Some(route) = filters.route.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!("route={}", encode_query_value(route)));
    }
    if let Some(environment) = filters
        .environment
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        parts.push(format!("environment={}", encode_query_value(environment)));
    }
    if filters.errors_only {
        parts.push("errors=1".to_string());
    }
    if let Some(since_ms) = filters.since_ms {
        parts.push(format!("since_ms={since_ms}"));
    }
    if let Some(min_duration_ms) = filters.min_duration_ms {
        parts.push(format!("min_duration_ms={min_duration_ms}"));
    }
    parts.join("&")
}

fn fmt_num(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_string();
    }
    let rendered = format!("{value:.3}");
    let trimmed = rendered.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-0" {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

fn clip(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    if max_chars <= 3 {
        return input.chars().take(max_chars).collect();
    }
    let mut out: String = input.chars().take(max_chars - 3).collect();
    out.push_str("...");
    out
}

fn padded(input: &str, width: usize) -> String {
    let clipped = clip(input, width);
    let len = clipped.chars().count();
    let mut out = clipped;
    for _ in len..width {
        out.push(' ');
    }
    out
}

fn value_to_plain(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

fn scope_description(filters: &TraceFilters, since: &str) -> String {
    let mut parts = Vec::new();
    if filters.since_ms.is_some() {
        parts.push(format!("last {}", since.trim()));
    } else {
        parts.push("all time".to_string());
    }
    if let Some(route) = filters.route.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!("route {route}"));
    }
    if let Some(environment) = filters
        .environment
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        parts.push(format!("environment {environment}"));
    }
    if filters.errors_only {
        parts.push("errors only".to_string());
    }
    if let Some(min) = filters.min_duration_ms {
        parts.push(format!("duration >= {} ms", fmt_num(min)));
    }
    parts.join(", ")
}

pub fn render_trace_list(
    slug: &str,
    traces: &[TraceRow],
    filters: &TraceFilters,
    since: &str,
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "Project {slug}: {} trace(s) ({}, limit {})\n",
        traces.len(),
        scope_description(filters, since),
        filters.normalized_limit()
    ));
    if traces.len() >= filters.normalized_limit() as usize {
        out.push_str(
            "Note: limit reached; narrow with --since/--route/--environment or raise --limit.\n",
        );
    }
    if traces.is_empty() {
        out.push_str("No traces matched.\n");
        return out;
    }
    out.push_str(&format!(
        "{:<23} {:>10} {:>6} {:>5} {:>3} {} {} {} {}\n",
        "START (UTC)",
        "DUR(ms)",
        "STATUS",
        "SPANS",
        "ERR",
        padded("SERVICE", 14),
        padded("ENV", 10),
        padded("ENDPOINT", 24),
        "TRACE ID"
    ));
    for trace in traces {
        let endpoint = format!(
            "{} {}",
            trace.http_method.as_deref().unwrap_or("-"),
            trace.http_route.as_deref().unwrap_or("-")
        );
        let status = trace
            .status_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "-".to_string());
        out.push_str(&format!(
            "{:<23} {:>10} {:>6} {:>5} {:>3} {} {} {} {}\n",
            format_unix_ms_utc(trace.start_time_ms),
            fmt_num(trace.duration_ms),
            status,
            trace.span_count,
            trace.error_count,
            padded(&trace.service_name, 14),
            padded(trace.environment.as_deref().unwrap_or("-"), 10),
            padded(&endpoint, 24),
            trace.trace_id
        ));
    }
    out
}

pub fn render_trace_detail(trace: &TraceRow, show_attrs: bool) -> String {
    let mut out = String::new();
    out.push_str(&format!("Trace {}\n", trace.trace_id));
    let endpoint = format!(
        "{} {}",
        trace.http_method.as_deref().unwrap_or("-"),
        trace.http_route.as_deref().unwrap_or("-")
    );
    let mut header = vec![
        endpoint.clone(),
        format!("{} ms", fmt_num(trace.duration_ms)),
        format!("{} span(s)", trace.span_count),
        format!("{} error span(s)", trace.error_count),
    ];
    if let Some(code) = trace.status_code {
        header.insert(1, format!("HTTP {code}"));
    }
    out.push_str(&format!("  {}\n", header.join(" | ")));

    let mut meta = vec![
        format!("service {}", trace.service_name),
        format!("started {}", format_unix_ms_utc(trace.start_time_ms)),
    ];
    if let Some(env) = trace.environment.as_deref() {
        meta.push(format!("environment {env}"));
    }
    if trace.root_name != endpoint {
        meta.push(format!("root {}", trace.root_name));
    }
    out.push_str(&format!("  {}\n", meta.join(" | ")));

    let Some(blob) = trace.spans.as_ref() else {
        out.push_str("\nNo spans blob was returned with this trace.\n");
        return out;
    };

    let mut services: Vec<&str> = Vec::new();
    for span in &blob.spans {
        if !services.contains(&span.service_name.as_str()) {
            services.push(span.service_name.as_str());
        }
    }
    if !services.is_empty() {
        out.push_str(&format!("  services: {}\n", services.join(", ")));
    }

    let hotspots = rank_trace_hotspots(trace);
    if !hotspots.is_empty() {
        out.push_str("\nHotspots (by self time; share of trace window):\n");
        out.push_str(&format!(
            "  {:>2}  {} {} {} {:>5} {:>10} {:>10} {:>7} {:>3}\n",
            "#",
            padded("OPERATION", 32),
            padded("SERVICE", 14),
            padded("KIND", 8),
            "SPANS",
            "DUR(ms)",
            "SELF(ms)",
            "SHARE",
            "ERR"
        ));
        for (index, hotspot) in hotspots.iter().enumerate() {
            out.push_str(&format!(
                "  {:>2}  {} {} {} {:>5} {:>10} {:>10} {:>7} {:>3}\n",
                index + 1,
                padded(&hotspot.name, 32),
                padded(&hotspot.service_name, 14),
                padded(&hotspot.kind, 8),
                hotspot.span_count,
                fmt_num(hotspot.total_duration_ms),
                fmt_num(hotspot.total_self_time_ms),
                format!("{:.1}%", hotspot.share_pct),
                hotspot.error_count
            ));
        }
    }

    let clamped = clamped_self_time_spans(&blob.spans);
    if blob.truncated || clamped > 0 {
        out.push_str("\nData notes:\n");
        if blob.truncated {
            out.push_str(&format!(
                "  - spans blob was truncated: {} span(s) omitted (metadata span_count {})\n",
                blob.omitted_spans, trace.span_count
            ));
        }
        if clamped > 0 {
            out.push_str(&format!(
                "  - {clamped} span(s) have clamped self time (children overlap or exceed parent duration)\n"
            ));
        }
    }

    out.push_str("\nWaterfall (depth-first; times relative to trace start):\n");
    out.push_str(&format!(
        "  {:>11} {:>10} {:>10}  {}\n",
        "OFFSET(ms)", "DUR(ms)", "SELF(ms)", "SPAN"
    ));
    let ids: HashSet<&str> = blob.spans.iter().map(|s| s.span_id.as_str()).collect();
    for (idx, depth) in waterfall_order(&blob.spans) {
        let span = &blob.spans[idx];
        let offset = (span.start_time_ms - trace.start_time_ms) as f64;
        let indent = "  ".repeat(depth);
        let mut suffix = String::new();
        if span.status == "error" {
            suffix.push_str(" | ERROR");
            if let Some(message) = span.status_message.as_deref() {
                suffix.push_str(&format!(": {message}"));
            }
        }
        if let Some(code) = span
            .attributes
            .get("http.response.status_code")
            .or_else(|| span.attributes.get("http.status_code"))
        {
            suffix.push_str(&format!(" | http={}", value_to_plain(code)));
        }
        if span
            .parent_span_id
            .as_deref()
            .is_some_and(|parent| !ids.contains(parent))
        {
            suffix.push_str(" | orphan");
        }
        out.push_str(&format!(
            "  {:>11} {:>10} {:>10}  {}{} [{} / {}]{}\n",
            fmt_num(offset),
            fmt_num(span.duration_ms),
            fmt_num(span.self_time_ms),
            indent,
            span.name,
            span.service_name,
            span.kind,
            suffix
        ));
        if show_attrs && !span.attributes.is_empty() {
            let mut pairs: Vec<String> = span
                .attributes
                .iter()
                .map(|(key, value)| format!("{key}={}", value_to_plain(value)))
                .collect();
            pairs.sort();
            out.push_str(&format!(
                "  {}attrs: {}\n",
                "  ".repeat(depth + 1),
                pairs.join(", ")
            ));
        }
    }
    out
}

pub fn render_summary(
    slug: &str,
    summary: &ProjectSummary,
    filters: &TraceFilters,
    since: &str,
    top: usize,
    sampled_out: bool,
) -> String {
    let mut out = String::new();
    out.push_str(&format!("pulse-trace summary: {slug}\n"));
    out.push_str(&format!(
        "Scope: {} | sample: {} trace(s) (limit {})\n",
        scope_description(filters, since),
        summary.trace_count,
        filters.normalized_limit()
    ));
    if sampled_out {
        out.push_str(
            "Note: sample limit reached; narrow with --since/--route/--environment or raise --limit.\n",
        );
    }
    if summary.trace_count == 0 {
        out.push_str("No traces matched.\n");
        return out;
    }
    out.push_str(&format!(
        "Totals: {} trace(s), {} span(s), {} error trace(s) ({:.1}%), {} error span(s)\n",
        summary.trace_count,
        summary.span_count,
        summary.error_trace_count,
        summary.error_rate * 100.0,
        summary.error_span_count
    ));
    out.push_str(&format!(
        "Duration: p50 {} ms | p95 {} ms | total {} ms\n",
        fmt_num(summary.p50_duration_ms),
        fmt_num(summary.p95_duration_ms),
        fmt_num(summary.total_duration_ms)
    ));
    out.push_str(&format!(
        "Self time: total {} ms (sum of stored span self times)\n",
        fmt_num(summary.total_self_time_ms)
    ));
    if summary.truncated_trace_count > 0 || summary.clamped_span_count > 0 {
        out.push_str(&format!(
            "Data quality: {} truncated blob(s) ({} omitted span(s)) | {} clamped span(s) (overlapping children)\n",
            summary.truncated_trace_count,
            summary.omitted_span_count,
            summary.clamped_span_count
        ));
    }

    if !summary.operations.is_empty() {
        let limit = if top == 0 {
            summary.operations.len()
        } else {
            top
        };
        let shown = limit.min(summary.operations.len());
        out.push_str(&format!(
            "\nTop operations by self time (showing {}/{}):\n",
            shown,
            summary.operations.len()
        ));
        out.push_str(&format!(
            "  {:>2}  {} {} {} {:>5} {:>6} {:>10} {:>10} {:>6} {:>9} {:>9} {:>3} {:>6}\n",
            "#",
            padded("OPERATION", 30),
            padded("SERVICE", 14),
            padded("KIND", 8),
            "SPANS",
            "TRACES",
            "TOTAL(ms)",
            "SELF(ms)",
            "SELF%",
            "P50(ms)",
            "P95(ms)",
            "ERR",
            "ERR%"
        ));
        for (index, op) in summary.operations.iter().take(shown).enumerate() {
            let self_pct = if summary.total_self_time_ms > 0.0 {
                op.total_self_time_ms / summary.total_self_time_ms * 100.0
            } else {
                0.0
            };
            out.push_str(&format!(
                "  {:>2}  {} {} {} {:>5} {:>6} {:>10} {:>10} {:>6} {:>9} {:>9} {:>3} {:>6}\n",
                index + 1,
                padded(&op.name, 30),
                padded(&op.service_name, 14),
                padded(&op.kind, 8),
                op.span_count,
                op.trace_count,
                fmt_num(op.total_duration_ms),
                fmt_num(op.total_self_time_ms),
                format!("{:.1}%", self_pct),
                fmt_num(op.p50_duration_ms),
                fmt_num(op.p95_duration_ms),
                op.error_count,
                format!("{:.1}%", op.error_rate * 100.0)
            ));
        }
        if shown < summary.operations.len() {
            out.push_str(&format!(
                "  ... {} more operation(s); use --top 0 for all\n",
                summary.operations.len() - shown
            ));
        }
    }

    if !summary.routes.is_empty() {
        out.push_str("\nRoutes:\n");
        out.push_str(&format!(
            "  {} {:>6} {:>6} {:>6} {:>10} {:>10}\n",
            padded("ROUTE", 28),
            "TRACES",
            "ERRORS",
            "ERR%",
            "P50(ms)",
            "P95(ms)"
        ));
        for route in &summary.routes {
            out.push_str(&format!(
                "  {} {:>6} {:>6} {:>6} {:>10} {:>10}\n",
                padded(&route.route, 28),
                route.trace_count,
                route.error_traces,
                format!("{:.1}%", route.error_rate * 100.0),
                fmt_num(route.p50_duration_ms),
                fmt_num(route.p95_duration_ms)
            ));
        }
    }

    if !summary.services.is_empty() {
        out.push_str("\nServices:\n");
        out.push_str(&format!(
            "  {} {:>5} {:>6} {:>10} {:>10} {:>3}\n",
            padded("SERVICE", 18),
            "SPANS",
            "TRACES",
            "TOTAL(ms)",
            "SELF(ms)",
            "ERR"
        ));
        for service in &summary.services {
            out.push_str(&format!(
                "  {} {:>5} {:>6} {:>10} {:>10} {:>3}\n",
                padded(&service.service_name, 18),
                service.span_count,
                service.trace_count,
                fmt_num(service.total_duration_ms),
                fmt_num(service.total_self_time_ms),
                service.error_count
            ));
        }
    }

    if !summary.slowest_traces.is_empty() {
        out.push_str("\nSlowest traces:\n");
        out.push_str(&format!(
            "  {} {:>10} {:>5} {:>3} {} {}\n",
            "TRACE ID",
            "DUR(ms)",
            "SPANS",
            "ERR",
            padded("SERVICE", 14),
            "ENDPOINT"
        ));
        for trace in &summary.slowest_traces {
            let endpoint = format!(
                "{} {}",
                trace.http_method.as_deref().unwrap_or("-"),
                trace.http_route.as_deref().unwrap_or("-")
            );
            out.push_str(&format!(
                "  {} {:>10} {:>5} {:>3} {} {}\n",
                trace.trace_id,
                fmt_num(trace.duration_ms),
                trace.span_count,
                trace.error_count,
                padded(&trace.service_name, 14),
                endpoint
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use pulse_trace_core::limits::MAX_SPANS_JSON_BYTES;
    use pulse_trace_core::otlp::{build_trace_blob, parse_default, TraceBlob};
    use pulse_trace_core::time::unix_day;

    const FIXTURE: &str = include_str!("../../../fixtures/sample-otlp.json");

    fn fixture_rows() -> Vec<TraceRow> {
        let parsed = parse_default(FIXTURE.as_bytes()).unwrap();
        let mut rows: Vec<TraceRow> = parsed
            .traces
            .into_iter()
            .map(|trace| {
                let (blob_json, _) = build_trace_blob(&trace, MAX_SPANS_JSON_BYTES);
                let spans: TraceBlob = serde_json::from_str(&blob_json).unwrap();
                TraceRow {
                    trace_id: trace.trace_id,
                    received_day: unix_day(1_797_539_400_000),
                    service_name: trace.service_name,
                    root_name: trace.root_name,
                    http_method: trace.http_method,
                    http_route: trace.http_route,
                    status_code: trace.status_code,
                    environment: trace.environment,
                    start_time_ms: trace.start_time_ms,
                    duration_ms: trace.duration_ms,
                    span_count: trace.span_count,
                    error_count: trace.error_count,
                    received_at: 1_797_539_400_000,
                    spans: Some(spans),
                }
            })
            .collect();
        rows.sort_by(|a, b| {
            b.start_time_ms
                .cmp(&a.start_time_ms)
                .then_with(|| b.trace_id.cmp(&a.trace_id))
        });
        rows
    }

    #[test]
    fn parses_since_durations_and_all() {
        let now = 1_000_000_000i64;
        assert_eq!(parse_since_ms("all", now).unwrap(), None);
        assert_eq!(parse_since_ms("", now).unwrap(), None);
        assert_eq!(parse_since_ms("1ms", now).unwrap(), Some(now - 1));
        assert_eq!(parse_since_ms("30s", now).unwrap(), Some(now - 30_000));
        assert_eq!(
            parse_since_ms("2h", now).unwrap(),
            Some(now - 2 * 3_600_000)
        );
        assert_eq!(
            parse_since_ms("7d", now).unwrap(),
            Some(now - 7 * 86_400_000)
        );
        assert_eq!(
            parse_since_ms("1w", now).unwrap(),
            Some(now - 7 * 86_400_000)
        );
        assert!(parse_since_ms("nope", now).is_err());
        assert!(parse_since_ms("5", now).is_err());
        assert!(parse_since_ms("5y", now).is_err());
        assert!(parse_since_ms("-1h", now).is_err());
    }

    #[test]
    fn encodes_query_string_and_filters() {
        assert_eq!(
            encode_query_value("/api/orders?x=1&y=a b"),
            "%2Fapi%2Forders%3Fx%3D1%26y%3Da%20b"
        );
        let filters = TraceFilters {
            route: Some("/api/orders".into()),
            environment: Some("production".into()),
            errors_only: true,
            since_ms: Some(123),
            min_duration_ms: Some(50.5),
            limit: 25,
        };
        let query = build_query_string(&filters, true);
        assert_eq!(
            query,
            "limit=25&include_spans=1&route=%2Fapi%2Forders&environment=production&errors=1&since_ms=123&min_duration_ms=50.5"
        );
        assert_eq!(
            build_query_string(&TraceFilters::default(), false),
            "limit=200"
        );
    }

    #[test]
    fn renders_trace_list_detail_and_summary() {
        let rows = fixture_rows();
        let list = render_trace_list("olantis", &rows, &TraceFilters::default(), "all");
        assert!(list.contains("Project olantis: 3 trace(s)"));
        assert!(list.contains("/api/items"));
        assert!(list.contains("/api/orders"));
        assert!(list.contains("4bf92f3577b34da6a3ce929d0e0e4736"));

        let items = rows
            .iter()
            .find(|r| r.http_route.as_deref() == Some("/api/items"))
            .unwrap();
        let detail = render_trace_detail(items, true);
        assert!(detail.contains("GET /api/items"));
        assert!(detail.contains("db.query items"));
        assert!(detail.contains("54.3%"));
        assert!(detail.contains("url.full=https://olantis.example/api/items?[redacted]"));
        assert!(!detail.contains("supersecret"));
        assert!(!detail.contains("Bearer sk_live"));

        let orders = rows
            .iter()
            .find(|r| r.http_route.as_deref() == Some("/api/orders"))
            .unwrap();
        let order_detail = render_trace_detail(orders, false);
        assert!(order_detail.contains("ERROR: upstream 504 gateway timeout"));
        assert!(order_detail.contains("orders-worker"));
        assert!(order_detail.contains("clamped self time"));
        assert!(order_detail.contains("retry.backoff"));

        let summary = summarize_traces(&rows);
        let rendered = render_summary(
            "olantis",
            &summary,
            &TraceFilters::default(),
            "all",
            15,
            false,
        );
        assert!(rendered.contains("pulse-trace summary: olantis"));
        assert!(rendered.contains("3 trace(s), 22 span(s)"));
        assert!(rendered.contains("33.3%"));
        assert!(rendered.contains("db.query items"));
        assert!(rendered.contains("upstream.charge"));
        assert!(rendered.contains("orders-worker"));
        assert!(rendered.contains("/api/orders"));
        assert!(rendered.contains("clamped span(s)"));

        let filtered = TraceFilters {
            route: Some("/api/orders".into()),
            errors_only: true,
            limit: 10,
            ..TraceFilters::default()
        };
        let limited = render_summary("olantis", &summary, &filtered, "all", 1, true);
        assert!(limited.contains("sample limit reached"));
        assert!(limited.contains("more operation(s)"));
        assert!(limited.contains("route /api/orders"));
        assert!(limited.contains("errors only"));

        let empty = summarize_traces(&[]);
        let empty_rendered = render_summary(
            "olantis",
            &empty,
            &TraceFilters::default(),
            "all",
            15,
            false,
        );
        assert!(empty_rendered.contains("No traces matched."));
    }
}
