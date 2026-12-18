//! Read-side analysis: SQL query builders for stored trace rows plus pure
//! ranking, waterfall and aggregate-insight functions shared by the Worker
//! admin API and the `pt` CLI.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::otlp::{ParsedSpan, TraceBlob};
use crate::store::{Arg, QueryResult, Stmt};
use crate::time::round_ms;

pub const DEFAULT_QUERY_LIMIT: u32 = 200;
pub const MAX_QUERY_LIMIT: u32 = 1000;
pub const SLOWEST_TRACES_LIMIT: usize = 5;
pub const NO_ROUTE: &str = "(no route)";

const TRACE_BASE_COLUMNS: &str = "trace_id, received_day, service_name, root_name, http_method, http_route, status_code, environment, start_time_ms, duration_ms, span_count, error_count, received_at";

/// One row from `traces`, with the parsed `spans_json` blob when requested.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TraceRow {
    pub trace_id: String,
    pub received_day: i64,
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
    pub received_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spans: Option<TraceBlob>,
}

/// Filters shared by the Worker query endpoint and `pt traces`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TraceFilters {
    #[serde(default)]
    pub route: Option<String>,
    #[serde(default)]
    pub environment: Option<String>,
    #[serde(default)]
    pub errors_only: bool,
    #[serde(default)]
    pub since_ms: Option<i64>,
    #[serde(default)]
    pub min_duration_ms: Option<f64>,
    #[serde(default = "default_query_limit")]
    pub limit: u32,
}

fn default_query_limit() -> u32 {
    DEFAULT_QUERY_LIMIT
}

impl Default for TraceFilters {
    fn default() -> Self {
        TraceFilters {
            route: None,
            environment: None,
            errors_only: false,
            since_ms: None,
            min_duration_ms: None,
            limit: DEFAULT_QUERY_LIMIT,
        }
    }
}

impl TraceFilters {
    pub fn normalized_limit(&self) -> u32 {
        self.limit.clamp(1, MAX_QUERY_LIMIT)
    }
}

/// SQL for `GET /admin/v1/projects/<slug>/traces` (newest first, bounded).
pub fn build_trace_list_query(filters: &TraceFilters, include_spans: bool) -> Stmt {
    let mut sql = format!("SELECT {TRACE_BASE_COLUMNS}");
    if include_spans {
        sql.push_str(", spans_json");
    }
    sql.push_str(" FROM traces");
    let mut conditions: Vec<&str> = Vec::new();
    let mut args: Vec<Arg> = Vec::new();

    if let Some(route) = filters
        .route
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        conditions.push("http_route = ?");
        args.push(Arg::Text(route.to_string()));
    }
    if let Some(environment) = filters
        .environment
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        conditions.push("environment = ?");
        args.push(Arg::Text(environment.to_string()));
    }
    if filters.errors_only {
        conditions.push("error_count > 0");
    }
    if let Some(since) = filters.since_ms {
        conditions.push("start_time_ms >= ?");
        args.push(Arg::Int(since));
    }
    if let Some(min) = filters.min_duration_ms {
        if min.is_finite() {
            conditions.push("duration_ms >= ?");
            args.push(Arg::Float(min));
        }
    }
    if !conditions.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&conditions.join(" AND "));
    }
    sql.push_str(" ORDER BY start_time_ms DESC, trace_id DESC LIMIT ?");
    args.push(Arg::Int(filters.normalized_limit() as i64));
    Stmt::new(sql, args)
}

/// SQL for `GET /admin/v1/projects/<slug>/traces/<trace_id>`.
pub fn build_trace_get_query(trace_id: &str) -> Stmt {
    Stmt::new(
        format!("SELECT {TRACE_BASE_COLUMNS}, spans_json FROM traces WHERE trace_id = ? LIMIT 1"),
        vec![Arg::Text(trace_id.trim().to_ascii_lowercase())],
    )
}

fn cell_text(value: &Value, column: &str) -> Result<String, String> {
    match value {
        Value::String(s) => Ok(s.clone()),
        _ => Err(format!("Column \"{column}\" was not text.")),
    }
}

fn cell_opt_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn cell_i64(value: &Value, column: &str) -> Result<i64, String> {
    match value {
        Value::Number(n) => n
            .as_i64()
            .ok_or_else(|| format!("Column \"{column}\" was not an integer.")),
        Value::String(s) => s
            .parse::<i64>()
            .map_err(|_| format!("Column \"{column}\" was not an integer.")),
        _ => Err(format!("Column \"{column}\" was not an integer.")),
    }
}

fn cell_opt_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.parse::<i64>().ok(),
        _ => None,
    }
}

fn cell_f64(value: &Value, column: &str) -> Result<f64, String> {
    match value {
        Value::Number(n) => n
            .as_f64()
            .filter(|f| f.is_finite())
            .ok_or_else(|| format!("Column \"{column}\" was not a finite number.")),
        Value::String(s) => s
            .parse::<f64>()
            .ok()
            .filter(|f| f.is_finite())
            .ok_or_else(|| format!("Column \"{column}\" was not a finite number.")),
        _ => Err(format!("Column \"{column}\" was not a finite number.")),
    }
}

/// Map a `QueryResult` from `build_trace_list_query` / `build_trace_get_query`
/// into typed `TraceRow`s (parsing `spans_json` into a `TraceBlob` when present).
pub fn parse_trace_rows(result: &QueryResult) -> Result<Vec<TraceRow>, String> {
    let index: HashMap<&str, usize> = result
        .columns
        .iter()
        .enumerate()
        .map(|(i, name)| (name.as_str(), i))
        .collect();
    let col = |name: &str| -> Result<usize, String> {
        index
            .get(name)
            .copied()
            .ok_or_else(|| format!("Query result is missing column \"{name}\"."))
    };

    let idx_trace = col("trace_id")?;
    let idx_received_day = col("received_day")?;
    let idx_service = col("service_name")?;
    let idx_root = col("root_name")?;
    let idx_method = col("http_method")?;
    let idx_route = col("http_route")?;
    let idx_status = col("status_code")?;
    let idx_env = col("environment")?;
    let idx_start = col("start_time_ms")?;
    let idx_duration = col("duration_ms")?;
    let idx_span_count = col("span_count")?;
    let idx_error_count = col("error_count")?;
    let idx_received_at = col("received_at")?;
    let idx_spans = index.get("spans_json").copied();

    let mut rows = Vec::with_capacity(result.rows.len());
    for row in &result.rows {
        let cell = |idx: usize| -> Result<&Value, String> {
            row.get(idx)
                .ok_or_else(|| "Query row has fewer columns than expected.".to_string())
        };
        let trace_id = cell_text(cell(idx_trace)?, "trace_id")?;
        let spans = match idx_spans {
            Some(i) => match cell(i)? {
                Value::Null => None,
                Value::String(raw) if raw.trim().is_empty() => None,
                Value::String(raw) => Some(
                    serde_json::from_str::<TraceBlob>(raw)
                        .map_err(|e| format!("Trace {trace_id} has invalid spans_json: {e}"))?,
                ),
                _ => return Err(format!("Trace {trace_id} spans_json column was not text.")),
            },
            None => None,
        };
        rows.push(TraceRow {
            trace_id,
            received_day: cell_i64(cell(idx_received_day)?, "received_day")?,
            service_name: cell_text(cell(idx_service)?, "service_name")?,
            root_name: cell_text(cell(idx_root)?, "root_name")?,
            http_method: cell_opt_text(cell(idx_method)?),
            http_route: cell_opt_text(cell(idx_route)?),
            status_code: cell_opt_i64(cell(idx_status)?),
            environment: cell_opt_text(cell(idx_env)?),
            start_time_ms: cell_i64(cell(idx_start)?, "start_time_ms")?,
            duration_ms: cell_f64(cell(idx_duration)?, "duration_ms")?,
            span_count: cell_i64(cell(idx_span_count)?, "span_count")?,
            error_count: cell_i64(cell(idx_error_count)?, "error_count")?,
            received_at: cell_i64(cell(idx_received_at)?, "received_at")?,
            spans,
        });
    }
    Ok(rows)
}

/// Nearest-rank percentile over a mutable slice; returns `None` for empty input.
pub fn percentile_nearest_rank(values: &mut [f64], percentile: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let p = percentile.clamp(0.0, 100.0);
    if p == 0.0 {
        return values.first().copied();
    }
    let rank = (p / 100.0 * values.len() as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(values.len() - 1);
    values.get(idx).copied()
}

/// A span group inside one trace, ranked by summed self time.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SpanHotspot {
    pub service_name: String,
    pub name: String,
    pub kind: String,
    pub span_count: usize,
    pub total_duration_ms: f64,
    pub total_self_time_ms: f64,
    /// Summed self time as a percentage of the trace window (can exceed 100%).
    pub share_pct: f64,
    pub error_count: usize,
}

fn span_hotspot_key(span: &ParsedSpan) -> (String, String, String) {
    (
        span.service_name.clone(),
        span.name.clone(),
        span.kind.clone(),
    )
}

/// Group spans of one trace by `(service, name, kind)` and rank by self time.
pub fn rank_trace_hotspots(trace: &TraceRow) -> Vec<SpanHotspot> {
    let Some(blob) = &trace.spans else {
        return Vec::new();
    };
    struct Acc {
        span_count: usize,
        total_duration_ms: f64,
        total_self_time_ms: f64,
        error_count: usize,
    }
    let mut groups: HashMap<(String, String, String), Acc> = HashMap::new();
    for span in &blob.spans {
        let entry = groups.entry(span_hotspot_key(span)).or_insert(Acc {
            span_count: 0,
            total_duration_ms: 0.0,
            total_self_time_ms: 0.0,
            error_count: 0,
        });
        entry.span_count += 1;
        entry.total_duration_ms += span.duration_ms;
        entry.total_self_time_ms += span.self_time_ms;
        if span.status == "error" {
            entry.error_count += 1;
        }
    }
    let mut hotspots: Vec<SpanHotspot> = groups
        .into_iter()
        .map(|((service_name, name, kind), acc)| {
            let share_pct = if trace.duration_ms > 0.0 {
                (acc.total_self_time_ms / trace.duration_ms) * 100.0
            } else {
                0.0
            };
            SpanHotspot {
                service_name,
                name,
                kind,
                span_count: acc.span_count,
                total_duration_ms: round_ms(acc.total_duration_ms),
                total_self_time_ms: round_ms(acc.total_self_time_ms),
                share_pct,
                error_count: acc.error_count,
            }
        })
        .collect();
    hotspots.sort_by(|a, b| {
        b.total_self_time_ms
            .partial_cmp(&a.total_self_time_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.total_duration_ms
                    .partial_cmp(&a.total_duration_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.service_name.cmp(&b.service_name))
    });
    hotspots
}

/// Count spans whose stored self time was clamped to 0 because direct children
/// overlap or exceed the parent's duration.
pub fn clamped_self_time_spans(spans: &[ParsedSpan]) -> usize {
    let ids: HashSet<&str> = spans.iter().map(|s| s.span_id.as_str()).collect();
    let mut child_sum: HashMap<&str, f64> = HashMap::new();
    for span in spans {
        let Some(parent_id) = span.parent_span_id.as_deref() else {
            continue;
        };
        if parent_id != span.span_id && ids.contains(parent_id) {
            *child_sum.entry(parent_id).or_insert(0.0) += span.duration_ms;
        }
    }
    spans
        .iter()
        .filter(|span| {
            let sum = child_sum.get(span.span_id.as_str()).copied().unwrap_or(0.0);
            span.self_time_ms <= 0.0005 && sum > span.duration_ms + 0.0005
        })
        .count()
}

/// Depth-first waterfall order as `(span_index, depth)`. Children are sorted by
/// start time then span id; orphans/parentless spans start at depth 0, and
/// parent cycles are promoted instead of dropped.
pub fn waterfall_order(spans: &[ParsedSpan]) -> Vec<(usize, usize)> {
    let ids: HashMap<&str, usize> = spans
        .iter()
        .enumerate()
        .map(|(i, s)| (s.span_id.as_str(), i))
        .collect();
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); spans.len()];
    let mut roots: Vec<usize> = Vec::new();
    for (i, span) in spans.iter().enumerate() {
        match span.parent_span_id.as_deref() {
            Some(parent_id) if parent_id != span.span_id => match ids.get(parent_id) {
                Some(&parent_idx) => children[parent_idx].push(i),
                None => roots.push(i),
            },
            _ => roots.push(i),
        }
    }
    let order_key = |i: usize| (spans[i].start_time_ms, spans[i].span_id.clone());
    roots.sort_by_key(|&i| order_key(i));
    for list in children.iter_mut() {
        list.sort_by_key(|&i| order_key(i));
    }

    let mut visited = vec![false; spans.len()];
    let mut out = Vec::with_capacity(spans.len());
    let mut visit = |start: usize, depth: usize, out: &mut Vec<(usize, usize)>| {
        let mut stack = vec![(start, depth)];
        while let Some((idx, d)) = stack.pop() {
            if visited[idx] {
                continue;
            }
            visited[idx] = true;
            out.push((idx, d));
            for &child in children[idx].iter().rev() {
                if !visited[child] {
                    stack.push((child, d + 1));
                }
            }
        }
    };

    for root in roots {
        visit(root, 0, &mut out);
    }
    let mut all: Vec<usize> = (0..spans.len()).collect();
    all.sort_by_key(|&i| order_key(i));
    for idx in all {
        visit(idx, 0, &mut out);
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OperationStats {
    pub service_name: String,
    pub name: String,
    pub kind: String,
    pub span_count: usize,
    pub trace_count: usize,
    pub total_duration_ms: f64,
    pub total_self_time_ms: f64,
    pub p50_duration_ms: f64,
    pub p95_duration_ms: f64,
    pub p50_self_time_ms: f64,
    pub p95_self_time_ms: f64,
    pub error_count: usize,
    pub error_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ServiceStats {
    pub service_name: String,
    pub span_count: usize,
    pub trace_count: usize,
    pub total_duration_ms: f64,
    pub total_self_time_ms: f64,
    pub error_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RouteStats {
    pub route: String,
    pub trace_count: usize,
    pub error_traces: usize,
    pub error_rate: f64,
    pub p50_duration_ms: f64,
    pub p95_duration_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SlowTrace {
    pub trace_id: String,
    pub service_name: String,
    pub http_method: Option<String>,
    pub http_route: Option<String>,
    pub start_time_ms: i64,
    pub duration_ms: f64,
    pub span_count: i64,
    pub error_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProjectSummary {
    pub trace_count: usize,
    pub span_count: usize,
    pub error_trace_count: usize,
    pub error_rate: f64,
    pub error_span_count: usize,
    pub p50_duration_ms: f64,
    pub p95_duration_ms: f64,
    pub total_duration_ms: f64,
    pub total_self_time_ms: f64,
    pub truncated_trace_count: usize,
    pub omitted_span_count: usize,
    pub clamped_span_count: usize,
    pub operations: Vec<OperationStats>,
    pub services: Vec<ServiceStats>,
    pub routes: Vec<RouteStats>,
    pub slowest_traces: Vec<SlowTrace>,
}

/// Aggregate traces (with spans blobs when present) into hotspot, route,
/// service and duration/error insights. Totals use row metadata; operations and
/// services use the spans stored in the blob (bounded by the caller's sample).
pub fn summarize_traces(traces: &[TraceRow]) -> ProjectSummary {
    struct OpAcc {
        span_count: usize,
        trace_ids: HashSet<String>,
        durations: Vec<f64>,
        self_times: Vec<f64>,
        error_count: usize,
    }
    struct ServiceAcc {
        span_count: usize,
        trace_ids: HashSet<String>,
        total_duration_ms: f64,
        total_self_time_ms: f64,
        error_count: usize,
    }
    struct RouteAcc {
        trace_count: usize,
        error_traces: usize,
        durations: Vec<f64>,
    }

    let mut trace_durations: Vec<f64> = Vec::with_capacity(traces.len());
    let mut error_trace_count = 0usize;
    let mut span_count = 0usize;
    let mut error_span_count = 0usize;
    let mut total_duration_ms = 0.0;
    let mut total_self_time_ms = 0.0;
    let mut truncated_trace_count = 0usize;
    let mut omitted_span_count = 0usize;
    let mut clamped_span_count = 0usize;

    let mut ops: HashMap<(String, String, String), OpAcc> = HashMap::new();
    let mut services: HashMap<String, ServiceAcc> = HashMap::new();
    let mut routes: BTreeMap<String, RouteAcc> = BTreeMap::new();
    let mut slowest: Vec<SlowTrace> = Vec::with_capacity(traces.len());

    for trace in traces {
        trace_durations.push(trace.duration_ms);
        total_duration_ms += trace.duration_ms;
        span_count += trace.span_count.max(0) as usize;
        error_span_count += trace.error_count.max(0) as usize;
        if trace.error_count > 0 {
            error_trace_count += 1;
        }

        let route = trace
            .http_route
            .clone()
            .filter(|r| !r.trim().is_empty())
            .unwrap_or_else(|| NO_ROUTE.to_string());
        let route_acc = routes.entry(route).or_insert(RouteAcc {
            trace_count: 0,
            error_traces: 0,
            durations: Vec::new(),
        });
        route_acc.trace_count += 1;
        if trace.error_count > 0 {
            route_acc.error_traces += 1;
        }
        route_acc.durations.push(trace.duration_ms);

        slowest.push(SlowTrace {
            trace_id: trace.trace_id.clone(),
            service_name: trace.service_name.clone(),
            http_method: trace.http_method.clone(),
            http_route: trace.http_route.clone(),
            start_time_ms: trace.start_time_ms,
            duration_ms: trace.duration_ms,
            span_count: trace.span_count,
            error_count: trace.error_count,
        });

        let Some(blob) = &trace.spans else {
            continue;
        };
        if blob.truncated {
            truncated_trace_count += 1;
            omitted_span_count += blob.omitted_spans;
        }
        clamped_span_count += clamped_self_time_spans(&blob.spans);

        for span in &blob.spans {
            total_self_time_ms += span.self_time_ms;
            let is_error = span.status == "error";

            let op = ops.entry(span_hotspot_key(span)).or_insert(OpAcc {
                span_count: 0,
                trace_ids: HashSet::new(),
                durations: Vec::new(),
                self_times: Vec::new(),
                error_count: 0,
            });
            op.span_count += 1;
            op.trace_ids.insert(trace.trace_id.clone());
            op.durations.push(span.duration_ms);
            op.self_times.push(span.self_time_ms);
            if is_error {
                op.error_count += 1;
            }

            let svc = services
                .entry(span.service_name.clone())
                .or_insert(ServiceAcc {
                    span_count: 0,
                    trace_ids: HashSet::new(),
                    total_duration_ms: 0.0,
                    total_self_time_ms: 0.0,
                    error_count: 0,
                });
            svc.span_count += 1;
            svc.trace_ids.insert(trace.trace_id.clone());
            svc.total_duration_ms += span.duration_ms;
            svc.total_self_time_ms += span.self_time_ms;
            if is_error {
                svc.error_count += 1;
            }
        }
    }

    let mut operations: Vec<OperationStats> = ops
        .into_iter()
        .map(|((service_name, name, kind), mut acc)| {
            let p50_duration_ms = percentile_nearest_rank(&mut acc.durations, 50.0).unwrap_or(0.0);
            let p95_duration_ms = percentile_nearest_rank(&mut acc.durations, 95.0).unwrap_or(0.0);
            let p50_self_time_ms =
                percentile_nearest_rank(&mut acc.self_times, 50.0).unwrap_or(0.0);
            let p95_self_time_ms =
                percentile_nearest_rank(&mut acc.self_times, 95.0).unwrap_or(0.0);
            let total_op_duration: f64 = acc.durations.iter().sum();
            let total_op_self: f64 = acc.self_times.iter().sum();
            OperationStats {
                service_name,
                name,
                kind,
                span_count: acc.span_count,
                trace_count: acc.trace_ids.len(),
                total_duration_ms: round_ms(total_op_duration),
                total_self_time_ms: round_ms(total_op_self),
                p50_duration_ms: round_ms(p50_duration_ms),
                p95_duration_ms: round_ms(p95_duration_ms),
                p50_self_time_ms: round_ms(p50_self_time_ms),
                p95_self_time_ms: round_ms(p95_self_time_ms),
                error_count: acc.error_count,
                error_rate: if acc.span_count == 0 {
                    0.0
                } else {
                    acc.error_count as f64 / acc.span_count as f64
                },
            }
        })
        .collect();
    operations.sort_by(|a, b| {
        b.total_self_time_ms
            .partial_cmp(&a.total_self_time_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.total_duration_ms
                    .partial_cmp(&a.total_duration_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.service_name.cmp(&b.service_name))
    });

    let mut service_stats: Vec<ServiceStats> = services
        .into_iter()
        .map(|(service_name, acc)| ServiceStats {
            service_name,
            span_count: acc.span_count,
            trace_count: acc.trace_ids.len(),
            total_duration_ms: round_ms(acc.total_duration_ms),
            total_self_time_ms: round_ms(acc.total_self_time_ms),
            error_count: acc.error_count,
        })
        .collect();
    service_stats.sort_by(|a, b| {
        b.total_self_time_ms
            .partial_cmp(&a.total_self_time_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.span_count.cmp(&a.span_count))
            .then_with(|| a.service_name.cmp(&b.service_name))
    });

    let mut route_stats: Vec<RouteStats> = routes
        .into_iter()
        .map(|(route, mut acc)| RouteStats {
            route,
            trace_count: acc.trace_count,
            error_traces: acc.error_traces,
            error_rate: if acc.trace_count == 0 {
                0.0
            } else {
                acc.error_traces as f64 / acc.trace_count as f64
            },
            p50_duration_ms: round_ms(
                percentile_nearest_rank(&mut acc.durations, 50.0).unwrap_or(0.0),
            ),
            p95_duration_ms: round_ms(
                percentile_nearest_rank(&mut acc.durations, 95.0).unwrap_or(0.0),
            ),
        })
        .collect();
    route_stats.sort_by(|a, b| {
        b.trace_count
            .cmp(&a.trace_count)
            .then_with(|| {
                b.p95_duration_ms
                    .partial_cmp(&a.p95_duration_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.route.cmp(&b.route))
    });

    slowest.sort_by(|a, b| {
        b.duration_ms
            .partial_cmp(&a.duration_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.trace_id.cmp(&b.trace_id))
    });
    slowest.truncate(SLOWEST_TRACES_LIMIT);

    let trace_count = traces.len();
    ProjectSummary {
        trace_count,
        span_count,
        error_trace_count,
        error_rate: if trace_count == 0 {
            0.0
        } else {
            error_trace_count as f64 / trace_count as f64
        },
        error_span_count,
        p50_duration_ms: round_ms(
            percentile_nearest_rank(&mut trace_durations, 50.0).unwrap_or(0.0),
        ),
        p95_duration_ms: round_ms(
            percentile_nearest_rank(&mut trace_durations, 95.0).unwrap_or(0.0),
        ),
        total_duration_ms: round_ms(total_duration_ms),
        total_self_time_ms: round_ms(total_self_time_ms),
        truncated_trace_count,
        omitted_span_count,
        clamped_span_count,
        operations,
        services: service_stats,
        routes: route_stats,
        slowest_traces: slowest,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::otlp::{build_trace_blob, parse_default, ParsedTrace};
    use crate::store::{build_ingest_statements_default, build_schema_statements, Arg as StmtArg};
    use crate::time::format_unix_ms_utc;
    use rusqlite::types::Value as SqlValue;
    use rusqlite::{params_from_iter, Connection};
    use serde_json::json;

    const FIXTURE: &str = include_str!("../../../fixtures/sample-otlp.json");

    fn row_from_parsed(trace: ParsedTrace, received_at: i64) -> TraceRow {
        let (blob_json, _) = build_trace_blob(&trace, crate::limits::MAX_SPANS_JSON_BYTES);
        let spans: TraceBlob = serde_json::from_str(&blob_json).unwrap();
        TraceRow {
            trace_id: trace.trace_id,
            received_day: crate::time::unix_day(received_at),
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
            received_at,
            spans: Some(spans),
        }
    }

    fn fixture_rows() -> Vec<TraceRow> {
        let parsed = parse_default(FIXTURE.as_bytes()).unwrap();
        let mut rows: Vec<TraceRow> = parsed
            .traces
            .into_iter()
            .map(|t| row_from_parsed(t, 1_797_539_400_000))
            .collect();
        rows.sort_by(|a, b| {
            b.start_time_ms
                .cmp(&a.start_time_ms)
                .then_with(|| b.trace_id.cmp(&a.trace_id))
        });
        rows
    }

    #[test]
    fn builds_filtered_trace_queries() {
        let filters = TraceFilters {
            route: Some("/api/orders".into()),
            environment: Some("production".into()),
            errors_only: true,
            since_ms: Some(1_000),
            min_duration_ms: Some(50.5),
            limit: 5000,
        };
        let stmt = build_trace_list_query(&filters, true);
        assert!(stmt
            .sql
            .contains("WHERE http_route = ? AND environment = ? AND error_count > 0 AND start_time_ms >= ? AND duration_ms >= ?"));
        assert!(stmt
            .sql
            .ends_with("ORDER BY start_time_ms DESC, trace_id DESC LIMIT ?"));
        assert!(stmt.sql.contains("spans_json"));
        assert_eq!(
            stmt.args,
            vec![
                StmtArg::Text("/api/orders".into()),
                StmtArg::Text("production".into()),
                StmtArg::Int(1_000),
                StmtArg::Float(50.5),
                StmtArg::Int(MAX_QUERY_LIMIT as i64),
            ]
        );
        let no_spans = build_trace_list_query(&TraceFilters::default(), false);
        assert!(!no_spans.sql.contains("spans_json"));
        assert_eq!(
            no_spans.args,
            vec![StmtArg::Int(DEFAULT_QUERY_LIMIT as i64)]
        );
        let get = build_trace_get_query("4BF92F3577B34DA6A3CE929D0E0E4736");
        assert_eq!(
            get.args,
            vec![StmtArg::Text("4bf92f3577b34da6a3ce929d0e0e4736".into())]
        );
        assert!(get.sql.contains("WHERE trace_id = ? LIMIT 1"));
    }

    #[test]
    fn sqlite_round_trip_filters_and_parses_rows() {
        fn run_exec(conn: &Connection, stmts: &[Stmt]) {
            for stmt in stmts {
                let args: Vec<SqlValue> = stmt
                    .args
                    .iter()
                    .map(|a| match a {
                        Arg::Null => SqlValue::Null,
                        Arg::Int(v) => SqlValue::Integer(*v),
                        Arg::Float(v) => SqlValue::Real(*v),
                        Arg::Text(v) => SqlValue::Text(v.clone()),
                    })
                    .collect();
                conn.execute(&stmt.sql, params_from_iter(args)).unwrap();
            }
        }
        fn run_query(conn: &Connection, stmt: &Stmt) -> QueryResult {
            let mut prepared = conn.prepare(&stmt.sql).unwrap();
            let columns: Vec<String> = (0..prepared.column_count())
                .map(|i| prepared.column_name(i).unwrap().to_string())
                .collect();
            let args: Vec<SqlValue> = stmt
                .args
                .iter()
                .map(|a| match a {
                    Arg::Null => SqlValue::Null,
                    Arg::Int(v) => SqlValue::Integer(*v),
                    Arg::Float(v) => SqlValue::Real(*v),
                    Arg::Text(v) => SqlValue::Text(v.clone()),
                })
                .collect();
            let mut rows_stmt = prepared.query(params_from_iter(args)).unwrap();
            let mut rows = Vec::new();
            while let Some(row) = rows_stmt.next().unwrap() {
                let mut cells = Vec::new();
                for i in 0..columns.len() {
                    let value = match row.get_ref(i).unwrap() {
                        rusqlite::types::ValueRef::Null => Value::Null,
                        rusqlite::types::ValueRef::Integer(n) => json!(n),
                        rusqlite::types::ValueRef::Real(f) => json!(f),
                        rusqlite::types::ValueRef::Text(t) => {
                            Value::String(String::from_utf8_lossy(t).to_string())
                        }
                        rusqlite::types::ValueRef::Blob(_) => Value::Null,
                    };
                    cells.push(value);
                }
                rows.push(cells);
            }
            QueryResult { columns, rows }
        }

        let conn = Connection::open_in_memory().unwrap();
        run_exec(&conn, &build_schema_statements(1));
        let parsed = parse_default(FIXTURE.as_bytes()).unwrap();
        let (ingest, _) = build_ingest_statements_default(&parsed, 1_797_539_400_000);
        run_exec(&conn, &ingest);

        let all = parse_trace_rows(&run_query(
            &conn,
            &build_trace_list_query(&TraceFilters::default(), true),
        ))
        .unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|row| row.spans.is_some()));
        // Newest first: /api/projects starts at 20:30:02, /api/orders at :01, /api/items at :00.
        assert_eq!(
            all.iter()
                .map(|r| r.http_route.as_deref().unwrap())
                .collect::<Vec<_>>(),
            vec!["/api/projects", "/api/orders", "/api/items"]
        );

        let no_spans = parse_trace_rows(&run_query(
            &conn,
            &build_trace_list_query(&TraceFilters::default(), false),
        ))
        .unwrap();
        assert!(no_spans.iter().all(|row| row.spans.is_none()));

        let orders = TraceFilters {
            route: Some("/api/orders".into()),
            errors_only: true,
            ..TraceFilters::default()
        };
        let filtered =
            parse_trace_rows(&run_query(&conn, &build_trace_list_query(&orders, true))).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].error_count, 2);
        assert_eq!(filtered[0].http_route.as_deref(), Some("/api/orders"));

        let production = TraceFilters {
            environment: Some("production".into()),
            ..TraceFilters::default()
        };
        let prod = parse_trace_rows(&run_query(
            &conn,
            &build_trace_list_query(&production, false),
        ))
        .unwrap();
        assert_eq!(prod.len(), 2);

        let slow = TraceFilters {
            min_duration_ms: Some(200.0),
            ..TraceFilters::default()
        };
        let slow_rows =
            parse_trace_rows(&run_query(&conn, &build_trace_list_query(&slow, false))).unwrap();
        assert_eq!(slow_rows.len(), 1);
        assert_eq!(slow_rows[0].http_route.as_deref(), Some("/api/items"));

        let one = TraceFilters {
            limit: 1,
            ..TraceFilters::default()
        };
        assert_eq!(
            parse_trace_rows(&run_query(&conn, &build_trace_list_query(&one, false)))
                .unwrap()
                .len(),
            1
        );

        let single = parse_trace_rows(&run_query(
            &conn,
            &build_trace_get_query("4bf92f3577b34da6a3ce929d0e0e4736"),
        ))
        .unwrap();
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].http_route.as_deref(), Some("/api/items"));
        let blob = single[0].spans.as_ref().unwrap();
        assert_eq!(blob.spans.len(), 9);
        assert!(blob
            .spans
            .iter()
            .any(|s| s.name == "db.query items" && s.self_time_ms == 118.6));
        assert!(parse_trace_rows(&run_query(
            &conn,
            &build_trace_get_query("ffffffffffffffffffffffffffffffff")
        ))
        .unwrap()
        .is_empty());
    }

    #[test]
    fn ranks_fixture_trace_hotspots() {
        let rows = fixture_rows();
        let items = rows
            .iter()
            .find(|r| r.http_route.as_deref() == Some("/api/items"))
            .unwrap();
        let hotspots = rank_trace_hotspots(items);
        assert_eq!(hotspots[0].name, "db.query items");
        assert_eq!(hotspots[0].service_name, "olantis");
        assert_eq!(hotspots[0].kind, "client");
        assert_eq!(hotspots[0].total_self_time_ms, 118.6);
        assert!((hotspots[0].share_pct - 54.304).abs() < 0.01);
        let root = hotspots
            .iter()
            .find(|h| h.name == "GET /api/items")
            .unwrap();
        assert_eq!(root.total_self_time_ms, 23.0);

        let orders = rows
            .iter()
            .find(|r| r.http_route.as_deref() == Some("/api/orders"))
            .unwrap();
        let order_hotspots = rank_trace_hotspots(orders);
        let charge = order_hotspots
            .iter()
            .find(|h| h.name == "upstream.charge")
            .unwrap();
        assert_eq!(charge.total_duration_ms, 96.3);
        assert_eq!(charge.total_self_time_ms, 66.3);
        assert_eq!(charge.error_count, 1);
        assert_eq!(
            order_hotspots
                .iter()
                .find(|h| h.name == "orders.process")
                .unwrap()
                .service_name,
            "orders-worker"
        );
        assert_eq!(
            clamped_self_time_spans(&orders.spans.as_ref().unwrap().spans),
            1
        );
        assert_eq!(
            clamped_self_time_spans(&items.spans.as_ref().unwrap().spans),
            0
        );
    }

    #[test]
    fn waterfall_orders_fixture_tree_depth_first() {
        let rows = fixture_rows();
        let orders = rows
            .iter()
            .find(|r| r.http_route.as_deref() == Some("/api/orders"))
            .unwrap();
        let spans = &orders.spans.as_ref().unwrap().spans;
        let order = waterfall_order(spans);
        assert_eq!(order.len(), spans.len());
        assert_eq!(spans[order[0].0].name, "POST /api/orders");
        assert_eq!(order[0].1, 0);
        let depth_of = |name: &str| {
            order
                .iter()
                .find(|(i, _)| spans[*i].name == name)
                .map(|(_, d)| *d)
                .unwrap()
        };
        assert_eq!(depth_of("auth.session"), 1);
        assert_eq!(depth_of("upstream.charge"), 1);
        assert_eq!(depth_of("retry.backoff"), 2);
        assert_eq!(depth_of("orders.process"), 1);
        assert_eq!(depth_of("db.update order"), 2);
        assert_eq!(depth_of("mail.send receipt"), 2);

        // Cyclic parent links are promoted rather than dropped or duplicated.
        let parse_payload = |spans: Vec<Value>| {
            let payload = json!({"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]});
            crate::otlp::parse_otlp_request(&payload, 10)
                .unwrap()
                .traces
                .remove(0)
                .spans
        };
        let cyclic = parse_payload(vec![
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "aaaaaaaaaaaaaaaa", "parentSpanId": "bbbbbbbbbbbbbbbb", "name": "a", "startTimeUnixNano": "1000000", "endTimeUnixNano": "2000000"}),
            json!({"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "bbbbbbbbbbbbbbbb", "parentSpanId": "aaaaaaaaaaaaaaaa", "name": "b", "startTimeUnixNano": "2000000", "endTimeUnixNano": "3000000"}),
        ]);
        let order = waterfall_order(&cyclic);
        assert_eq!(order.len(), 2);
        assert_eq!(
            order.iter().map(|(i, _)| *i).collect::<HashSet<_>>().len(),
            2
        );
    }

    #[test]
    fn summarizes_fixture_insights() {
        let rows = fixture_rows();
        let summary = summarize_traces(&rows);
        assert_eq!(summary.trace_count, 3);
        assert_eq!(summary.span_count, 22);
        assert_eq!(summary.error_trace_count, 1);
        assert_eq!(summary.error_span_count, 2);
        assert!((summary.error_rate - 1.0 / 3.0).abs() < 1e-9);
        assert_eq!(summary.p50_duration_ms, 142.0);
        assert_eq!(summary.p95_duration_ms, 218.4);
        assert_eq!(summary.total_duration_ms, 408.9);
        assert_eq!(summary.clamped_span_count, 1);
        assert_eq!(summary.truncated_trace_count, 0);

        assert_eq!(summary.operations[0].name, "db.query items");
        assert_eq!(summary.operations[0].service_name, "olantis");
        assert_eq!(summary.operations[0].total_self_time_ms, 118.6);
        assert_eq!(summary.operations[0].span_count, 1);
        assert_eq!(summary.operations[0].trace_count, 1);
        assert_eq!(summary.operations[0].p95_duration_ms, 118.6);
        let charge = summary
            .operations
            .iter()
            .find(|o| o.name == "upstream.charge")
            .unwrap();
        assert_eq!(charge.total_duration_ms, 96.3);
        assert_eq!(charge.total_self_time_ms, 66.3);
        assert_eq!(charge.error_count, 1);
        assert_eq!(charge.error_rate, 1.0);

        let services: Vec<&str> = summary
            .services
            .iter()
            .map(|s| s.service_name.as_str())
            .collect();
        assert!(services.contains(&"olantis"));
        assert!(services.contains(&"orders-worker"));
        assert!(services.contains(&"portfolio-v2"));
        let worker = summary
            .services
            .iter()
            .find(|s| s.service_name == "orders-worker")
            .unwrap();
        assert_eq!(worker.span_count, 3);
        assert_eq!(worker.trace_count, 1);

        let orders_route = summary
            .routes
            .iter()
            .find(|r| r.route == "/api/orders")
            .unwrap();
        assert_eq!(orders_route.trace_count, 1);
        assert_eq!(orders_route.error_traces, 1);
        assert_eq!(orders_route.error_rate, 1.0);
        assert_eq!(orders_route.p95_duration_ms, 142.0);

        assert_eq!(summary.slowest_traces.len(), 3);
        assert_eq!(
            summary.slowest_traces[0].http_route.as_deref(),
            Some("/api/items")
        );
        assert_eq!(summary.slowest_traces[0].duration_ms, 218.4);
        assert_eq!(
            format_unix_ms_utc(rows[0].start_time_ms),
            "2026-12-17 20:30:02.000 UTC"
        );

        let empty = summarize_traces(&[]);
        assert_eq!(empty.trace_count, 0);
        assert_eq!(empty.error_rate, 0.0);
        assert!(empty.operations.is_empty());
    }

    #[test]
    fn nearest_rank_percentiles_handle_small_sets() {
        let mut values = vec![3.0, 1.0, 2.0];
        assert_eq!(percentile_nearest_rank(&mut values, 50.0), Some(2.0));
        assert_eq!(percentile_nearest_rank(&mut values, 95.0), Some(3.0));
        assert_eq!(percentile_nearest_rank(&mut values, 0.0), Some(1.0));
        assert_eq!(percentile_nearest_rank(&mut [], 50.0), None);
    }
}
