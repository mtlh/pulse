//! Per-project database schema and Turso (libSQL Hrana over HTTP) statement building.

use serde::ser::SerializeMap;
use serde::{Serialize, Serializer};
use serde_json::{json, Value};

use crate::limits::MAX_SPANS_JSON_BYTES;
use crate::otlp::{build_trace_blob, OtlpParseResult};
use crate::time::unix_day;

pub const SCHEMA_MIGRATION_ID: &str = "0001_trace_blob";

/// Statements applied when a project database is created / registered.
/// Every statement is idempotent.
pub const SCHEMA_INIT_SQL: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS traces (
        trace_id TEXT PRIMARY KEY,
        received_day INTEGER NOT NULL,
        service_name TEXT NOT NULL,
        root_name TEXT NOT NULL,
        http_method TEXT,
        http_route TEXT,
        status_code INTEGER,
        environment TEXT,
        start_time_ms INTEGER NOT NULL,
        duration_ms REAL NOT NULL,
        span_count INTEGER NOT NULL,
        error_count INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        spans_json TEXT NOT NULL
    )",
    "CREATE INDEX IF NOT EXISTS traces_received_day ON traces (received_day)",
];

pub const UPSERT_TRACE_SQL: &str = "INSERT INTO traces (
    trace_id, received_day, service_name, root_name, http_method, http_route,
    status_code, environment, start_time_ms, duration_ms, span_count, error_count, received_at, spans_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(trace_id) DO UPDATE SET
    received_day = excluded.received_day,
    service_name = excluded.service_name,
    root_name = excluded.root_name,
    http_method = excluded.http_method,
    http_route = excluded.http_route,
    status_code = excluded.status_code,
    environment = excluded.environment,
    start_time_ms = excluded.start_time_ms,
    duration_ms = excluded.duration_ms,
    span_count = excluded.span_count,
    error_count = excluded.error_count,
    received_at = excluded.received_at,
    spans_json = excluded.spans_json";

#[derive(Debug, Clone, PartialEq)]
pub enum Arg {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
}

impl Arg {
    pub fn from_opt_int(value: Option<i64>) -> Arg {
        match value {
            Some(v) => Arg::Int(v),
            None => Arg::Null,
        }
    }

    pub fn from_opt_text(value: Option<&str>) -> Arg {
        match value {
            Some(v) => Arg::Text(v.to_string()),
            None => Arg::Null,
        }
    }

    /// Encode as a libSQL Hrana JSON value.
    pub fn to_hrana(&self) -> Value {
        match self {
            Arg::Null => json!({"type": "null"}),
            Arg::Int(v) => json!({"type": "integer", "value": v.to_string()}),
            Arg::Float(v) => json!({"type": "float", "value": v}),
            Arg::Text(v) => json!({"type": "text", "value": v}),
        }
    }
}

struct DisplayString<T>(T);

impl<T: std::fmt::Display> Serialize for DisplayString<T> {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.collect_str(&self.0)
    }
}

impl Serialize for Arg {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            Arg::Null => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("type", "null")?;
                map.end()
            }
            Arg::Int(v) => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "integer")?;
                map.serialize_entry("value", &DisplayString(v))?;
                map.end()
            }
            Arg::Float(v) => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "float")?;
                map.serialize_entry("value", v)?;
                map.end()
            }
            Arg::Text(v) => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("type", "text")?;
                map.serialize_entry("value", v)?;
                map.end()
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Stmt {
    pub sql: String,
    pub args: Vec<Arg>,
}

impl Stmt {
    pub fn new(sql: impl Into<String>, args: Vec<Arg>) -> Stmt {
        Stmt {
            sql: sql.into(),
            args,
        }
    }
}

/// Statements to create/migrate a fresh per-project database.
pub fn build_schema_statements(now_ms: i64) -> Vec<Stmt> {
    let mut stmts: Vec<Stmt> = SCHEMA_INIT_SQL
        .iter()
        .map(|sql| Stmt::new(*sql, Vec::new()))
        .collect();
    stmts.push(Stmt::new(
        "INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)",
        vec![Arg::Text(SCHEMA_MIGRATION_ID.to_string()), Arg::Int(now_ms)],
    ));
    stmts
}

/// Statements to store every trace in a parsed request, one upsert per trace.
/// Returns the statements and any notes (e.g. blob trimming) for the server log.
pub fn build_ingest_statements(
    parsed: &OtlpParseResult,
    received_at: i64,
    max_blob_bytes: usize,
) -> (Vec<Stmt>, Vec<String>) {
    let mut stmts = Vec::with_capacity(parsed.traces.len());
    let mut notes = Vec::new();
    let received_day = unix_day(received_at);
    for trace in &parsed.traces {
        let (blob_json, truncated) = build_trace_blob(trace, max_blob_bytes);
        if truncated {
            notes.push(format!(
                "trace {} spans blob exceeded {} bytes; stored the slowest spans only",
                trace.trace_id, max_blob_bytes
            ));
        }
        let args = vec![
            Arg::Text(trace.trace_id.clone()),
            Arg::Int(received_day),
            Arg::Text(trace.service_name.clone()),
            Arg::Text(trace.root_name.clone()),
            Arg::from_opt_text(trace.http_method.as_deref()),
            Arg::from_opt_text(trace.http_route.as_deref()),
            Arg::from_opt_int(trace.status_code),
            Arg::from_opt_text(trace.environment.as_deref()),
            Arg::Int(trace.start_time_ms),
            Arg::Float(trace.duration_ms),
            Arg::Int(trace.span_count),
            Arg::Int(trace.error_count),
            Arg::Int(received_at),
            Arg::Text(blob_json),
        ];
        stmts.push(Stmt::new(UPSERT_TRACE_SQL, args));
    }
    (stmts, notes)
}

pub fn build_ingest_statements_default(
    parsed: &OtlpParseResult,
    received_at: i64,
) -> (Vec<Stmt>, Vec<String>) {
    build_ingest_statements(parsed, received_at, MAX_SPANS_JSON_BYTES)
}

/// Retention statements for one project database.
/// - `cutoff_day`: delete traces received on or before this unix day (exclusive `< cutoff_day`).
/// - `max_traces`: keep only the newest `max_traces` traces by received_at.
pub fn build_retention_statements(cutoff_day: Option<i64>, max_traces: Option<u32>) -> Vec<Stmt> {
    let mut stmts = Vec::new();
    if let Some(day) = cutoff_day {
        stmts.push(Stmt::new(
            "DELETE FROM traces WHERE received_day < ?",
            vec![Arg::Int(day)],
        ));
    }
    if let Some(max) = max_traces {
        stmts.push(Stmt::new(
            "DELETE FROM traces WHERE trace_id IN (
                SELECT trace_id FROM traces
                ORDER BY received_at DESC, trace_id DESC
                LIMIT -1 OFFSET ?
            )",
            vec![Arg::Int(max as i64)],
        ));
    }
    stmts
}

/// Compute the cutoff unix day for age-based retention: traces received before
/// `now_ms - days * 24h` are removed.
pub fn retention_cutoff_day(now_ms: i64, days: i64) -> i64 {
    unix_day(now_ms.saturating_sub(days.max(0).saturating_mul(crate::time::MS_PER_DAY)))
}

// ---------------------------------------------------------------------------
// Turso / libSQL HTTP pipeline (Hrana over HTTP)
// ---------------------------------------------------------------------------

/// Convert a `libsql://` / `https://` database URL into the `/v2/pipeline` endpoint.
pub fn pipeline_url(db_url: &str) -> String {
    let trimmed = db_url.trim().trim_end_matches('/');
    let base = if let Some(rest) = trimmed.strip_prefix("libsql://") {
        format!("https://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("http://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    };
    if base.ends_with("/v2/pipeline") {
        base
    } else {
        format!("{base}/v2/pipeline")
    }
}

#[derive(Serialize)]
struct HranaStatement<'a> {
    sql: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    args: Option<&'a [Arg]>,
    want_rows: bool,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Condition {
    Ok { step: usize },
    Error { step: usize },
    Or { conds: Vec<Condition> },
}

#[derive(Serialize)]
struct BatchStep<'a> {
    stmt: HranaStatement<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    condition: Option<Condition>,
}

#[derive(Serialize)]
struct BatchBody<'a> {
    steps: Vec<BatchStep<'a>>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum PipelineRequest<'a> {
    Batch { batch: BatchBody<'a> },
    Execute { stmt: HranaStatement<'a> },
    Close,
}

#[derive(Serialize)]
struct PipelineBody<'a> {
    requests: Vec<PipelineRequest<'a>>,
}

fn batch_pipeline_body(stmts: &[Stmt]) -> PipelineBody<'_> {
    let mut steps = Vec::with_capacity(stmts.len() + 3);
    steps.push(BatchStep {
        stmt: HranaStatement {
            sql: "BEGIN",
            args: None,
            want_rows: false,
        },
        condition: None,
    });
    for (i, stmt) in stmts.iter().enumerate() {
        // Step indices: BEGIN = 0, statement j = j + 1.
        let condition = (i > 0).then_some(Condition::Ok { step: i });
        steps.push(BatchStep {
            stmt: HranaStatement {
                sql: &stmt.sql,
                args: Some(&stmt.args),
                want_rows: false,
            },
            condition,
        });
    }
    let last_stmt_index = stmts.len();
    steps.push(BatchStep {
        stmt: HranaStatement {
            sql: "COMMIT",
            args: Some(&[]),
            want_rows: false,
        },
        condition: Some(Condition::Ok {
            step: last_stmt_index,
        }),
    });
    let error_conds = (0..=last_stmt_index + 1)
        .map(|step| Condition::Error { step })
        .collect();
    steps.push(BatchStep {
        stmt: HranaStatement {
            sql: "ROLLBACK",
            args: Some(&[]),
            want_rows: false,
        },
        condition: Some(Condition::Or { conds: error_conds }),
    });
    PipelineBody {
        requests: vec![
            PipelineRequest::Batch {
                batch: BatchBody { steps },
            },
            PipelineRequest::Close,
        ],
    }
}

fn query_pipeline_body(stmt: &Stmt) -> PipelineBody<'_> {
    PipelineBody {
        requests: vec![
            PipelineRequest::Execute {
                stmt: HranaStatement {
                    sql: &stmt.sql,
                    args: Some(&stmt.args),
                    want_rows: true,
                },
            },
            PipelineRequest::Close,
        ],
    }
}

/// Build one HTTP pipeline request that runs all statements in a single
/// explicit transaction inside a Hrana batch:
/// BEGIN, statements chained on the previous step succeeding, COMMIT, and a
/// ROLLBACK step conditioned on any step (including BEGIN/COMMIT) failing.
pub fn build_pipeline_batch(stmts: &[Stmt]) -> Value {
    serde_json::to_value(batch_pipeline_body(stmts))
        .expect("pipeline batch should always serialise to JSON")
}

/// Serialise the ingest/schema pipeline directly to its request body, avoiding
/// an intermediate `serde_json::Value` tree and a second full serialisation.
pub fn build_pipeline_batch_json(stmts: &[Stmt]) -> String {
    serde_json::to_string(&batch_pipeline_body(stmts))
        .expect("pipeline batch should always serialise to JSON")
}

/// Convenience: pipeline body for an execute-only statement list (used by admin/schema).
pub fn build_pipeline_for_stmts(stmts: &[Stmt]) -> Value {
    build_pipeline_batch(stmts)
}

/// Build a read-only pipeline request for one query statement that wants rows.
pub fn build_pipeline_query(stmt: &Stmt) -> Value {
    serde_json::to_value(query_pipeline_body(stmt))
        .expect("pipeline query should always serialise to JSON")
}

/// Serialise a read-only query pipeline directly to its request body.
pub fn build_pipeline_query_json(stmt: &Stmt) -> String {
    serde_json::to_string(&query_pipeline_body(stmt))
        .expect("pipeline query should always serialise to JSON")
}

/// Rows returned by a Turso HTTP query, with Hrana typed values decoded into
/// plain JSON values (integers/floats as numbers, text as strings, null as null).
#[derive(Debug, Clone, PartialEq)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

fn decode_hrana_value(value: &Value) -> Value {
    let value_type = value
        .get("type")
        .and_then(|t| t.as_str())
        .unwrap_or_default();
    match value_type {
        "null" => Value::Null,
        "integer" => {
            if let Some(text) = value.get("value").and_then(|v| v.as_str()) {
                if let Ok(i) = text.parse::<i64>() {
                    return Value::Number(i.into());
                }
                if let Ok(f) = text.parse::<f64>() {
                    if let Some(n) = serde_json::Number::from_f64(f) {
                        return Value::Number(n);
                    }
                }
            }
            match value.get("value") {
                Some(Value::Number(n)) => Value::Number(n.clone()),
                _ => Value::Null,
            }
        }
        "float" => match value.get("value") {
            Some(Value::Number(n)) => Value::Number(n.clone()),
            Some(Value::String(s)) => s
                .parse::<f64>()
                .ok()
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            _ => Value::Null,
        },
        "text" => Value::String(
            value
                .get("value")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        ),
        "blob" => Value::String(
            value
                .get("base64")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        ),
        _ => Value::Null,
    }
}

/// Parse a Turso `/v2/pipeline` response for a single `execute` query request.
pub fn parse_pipeline_query_response(body: &Value) -> Result<QueryResult, String> {
    let results = body
        .get("results")
        .and_then(|r| r.as_array())
        .ok_or_else(|| {
            format!(
                "Unexpected Turso response: {}",
                body.to_string().chars().take(200).collect::<String>()
            )
        })?;

    for item in results {
        let kind = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if kind == "error" {
            return Err(
                error_message_from(item).unwrap_or_else(|| "Turso pipeline error".to_string())
            );
        }
        let response = item.get("response").unwrap_or(item);
        let response_type = response.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match response_type {
            "close" => continue,
            "error" => {
                return Err(error_message_from(response)
                    .unwrap_or_else(|| "Turso pipeline error".to_string()));
            }
            "execute" => {
                let result = response.get("result").ok_or_else(|| {
                    "Unexpected Turso response: query returned no result.".to_string()
                })?;
                let columns = result
                    .get("cols")
                    .and_then(|c| c.as_array())
                    .map(|cols| {
                        cols.iter()
                            .map(|c| {
                                c.get("name")
                                    .and_then(|n| n.as_str())
                                    .unwrap_or_default()
                                    .to_string()
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let rows = result
                    .get("rows")
                    .and_then(|r| r.as_array())
                    .map(|rows| {
                        rows.iter()
                            .map(|row| {
                                row.as_array()
                                    .map(|cells| cells.iter().map(decode_hrana_value).collect())
                                    .unwrap_or_default()
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                return Ok(QueryResult { columns, rows });
            }
            _ => {
                if let Some(msg) = error_message_from(response) {
                    return Err(msg);
                }
            }
        }
    }
    Err("Unexpected Turso response: missing query result.".to_string())
}

fn error_message_from(value: &Value) -> Option<String> {
    let err = value.get("error")?;
    let msg = err
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("Turso request failed");
    Some(msg.to_string())
}

/// Parse a Turso `/v2/pipeline` response, returning the affected-row count for
/// each of the `statement_count` batch statements (excluding the wrapping
/// BEGIN/COMMIT/ROLLBACK steps), or an error message.
pub fn parse_pipeline_batch_response(
    body: &Value,
    statement_count: usize,
) -> Result<Vec<u64>, String> {
    let results = body
        .get("results")
        .and_then(|r| r.as_array())
        .ok_or_else(|| {
            format!(
                "Unexpected Turso response: {}",
                body.to_string().chars().take(200).collect::<String>()
            )
        })?;

    let affected_of = |step: &Value| -> u64 {
        step.get("affected_row_count")
            .and_then(|c| c.as_u64())
            .or_else(|| {
                step.get("response")
                    .and_then(|r| r.get("result"))
                    .and_then(|r| r.get("affected_row_count"))
                    .and_then(|c| c.as_u64())
            })
            .unwrap_or(0)
    };

    let mut counts = Vec::new();
    for item in results {
        let kind = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if kind == "error" {
            return Err(
                error_message_from(item).unwrap_or_else(|| "Turso pipeline error".to_string())
            );
        }
        // v2 pipeline: {"type":"ok","response":{"type":"execute"|"batch"|"close", ...}}
        let response = item.get("response").unwrap_or(item);
        let response_type = response.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match response_type {
            "close" => continue,
            "error" => {
                return Err(error_message_from(response)
                    .unwrap_or_else(|| "Turso pipeline error".to_string()));
            }
            "execute" => {
                if let Some(result) = response.get("result") {
                    counts.push(affected_of(result));
                }
            }
            "batch" => {
                let Some(batch) = response.get("result") else {
                    continue;
                };
                if let Some(step_errors) = batch.get("step_errors").and_then(|s| s.as_array()) {
                    for err in step_errors {
                        if !err.is_null() {
                            let msg = err
                                .get("message")
                                .and_then(|m| m.as_str())
                                .unwrap_or("Turso batch step failed");
                            return Err(msg.to_string());
                        }
                    }
                }
                if let Some(step_results) = batch.get("step_results").and_then(|s| s.as_array()) {
                    // Index 0 is BEGIN; the transaction's statements follow it.
                    let start = 1.min(step_results.len());
                    let end = (start + statement_count).min(step_results.len());
                    for step in &step_results[start..end] {
                        if step.is_null() {
                            counts.push(0);
                        } else {
                            counts.push(affected_of(step));
                        }
                    }
                }
            }
            _ => {
                if let Some(msg) = error_message_from(response) {
                    return Err(msg);
                }
            }
        }
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::otlp::parse_default;

    const FIXTURE: &str = include_str!("../../../fixtures/sample-otlp.json");

    #[test]
    fn normalises_turso_urls() {
        assert_eq!(
            pipeline_url("libsql://olantis-trace-org.turso.io"),
            "https://olantis-trace-org.turso.io/v2/pipeline"
        );
        assert_eq!(
            pipeline_url("https://olantis-trace-org.turso.io/"),
            "https://olantis-trace-org.turso.io/v2/pipeline"
        );
        assert_eq!(
            pipeline_url("libsql://x.turso.io/v2/pipeline"),
            "https://x.turso.io/v2/pipeline"
        );
        assert_eq!(
            pipeline_url("http://localhost:8080"),
            "http://localhost:8080/v2/pipeline"
        );
    }

    #[test]
    fn builds_one_upsert_per_trace_wrapped_in_a_single_batch() {
        let parsed = parse_default(FIXTURE.as_bytes()).unwrap();
        let (stmts, notes) = build_ingest_statements_default(&parsed, 1_797_539_400_000);
        assert_eq!(stmts.len(), 3);
        assert!(notes.is_empty());

        let body = build_pipeline_batch(&stmts);
        let json_body = build_pipeline_batch_json(&stmts);
        assert_eq!(serde_json::from_str::<Value>(&json_body).unwrap(), body);
        let requests = body["requests"].as_array().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0]["type"], "batch");
        let steps = requests[0]["batch"]["steps"].as_array().unwrap();
        // BEGIN + 3 upserts + COMMIT + ROLLBACK
        assert_eq!(steps.len(), 3 + 3);
        assert_eq!(steps[0]["stmt"]["sql"], "BEGIN");
        assert_eq!(steps[1]["stmt"]["args"].as_array().unwrap().len(), 14);
        // statement 2 is conditional on statement 1 (step index 1) succeeding.
        assert_eq!(steps[2]["condition"], json!({"type": "ok", "step": 1}));
        assert_eq!(steps[4]["stmt"]["sql"], "COMMIT");
        assert_eq!(steps[4]["condition"], json!({"type": "ok", "step": 3}));
        assert_eq!(steps[5]["stmt"]["sql"], "ROLLBACK");
        assert_eq!(steps[5]["condition"]["type"], "or");
        assert_eq!(requests[1]["type"], "close");

        let first_args = steps[1]["stmt"]["args"].as_array().unwrap();
        assert_eq!(first_args.len(), 14);
        assert_eq!(first_args[0]["type"], "text");
        // received_day = floor(1797539400000 / 86400000) = 20804
        assert_eq!(first_args[1], json!({"type": "integer", "value": "20804"}));
        // spans_json is a JSON array/object serialised as text.
        assert_eq!(first_args[13]["type"], "text");
        let blob: Value = serde_json::from_str(first_args[13]["value"].as_str().unwrap()).unwrap();
        assert_eq!(blob["version"], 1);
        assert!(blob["spans"].as_array().unwrap().len() >= 4);
    }

    #[test]
    fn schema_statements_are_idempotent_and_include_the_migration() {
        let stmts = build_schema_statements(123);
        assert_eq!(stmts.len(), SCHEMA_INIT_SQL.len() + 1);
        assert!(stmts
            .iter()
            .any(|s| s.sql.contains("CREATE TABLE IF NOT EXISTS traces")));
        assert!(stmts
            .iter()
            .any(|s| s.sql.contains("INSERT OR IGNORE INTO schema_migrations")));
    }

    #[test]
    fn retention_statements() {
        let cutoff = retention_cutoff_day(14 * crate::time::MS_PER_DAY + 5, 14);
        assert_eq!(cutoff, 0);
        let stmts = build_retention_statements(Some(cutoff), Some(100));
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[0].args, vec![Arg::Int(0)]);
        assert_eq!(stmts[1].args, vec![Arg::Int(100)]);
        assert!(build_retention_statements(None, None).is_empty());
    }

    #[test]
    fn parses_batch_responses_and_errors() {
        let step = |n: u64| json!({"cols": [], "rows": [], "affected_row_count": n, "last_insert_rowid": null});
        let ok = json!({
            "baton": null,
            "base_url": null,
            "results": [
                {"type": "ok", "response": {"type": "batch", "result": {
                    "step_results": [step(0), step(1), step(3), step(0), null],
                    "step_errors": [null, null, null, null, null]
                }}},
                {"type": "ok", "response": {"type": "close"}}
            ]
        });
        assert_eq!(parse_pipeline_batch_response(&ok, 2).unwrap(), vec![1, 3]);

        let step_err = json!({
            "results": [
                {"type": "ok", "response": {"type": "batch", "result": {
                    "step_results": [step(0), null, null, null, step(0)],
                    "step_errors": [null, {"message": "UNIQUE constraint failed", "code": "SQLITE_CONSTRAINT"}, null, null, null]
                }}},
                {"type": "ok", "response": {"type": "close"}}
            ]
        });
        assert_eq!(
            parse_pipeline_batch_response(&step_err, 2).unwrap_err(),
            "UNIQUE constraint failed"
        );

        let top_err = json!({"results": [{"type": "error", "error": {"message": "Unauthorized", "code": "AUTH"}}]});
        assert_eq!(
            parse_pipeline_batch_response(&top_err, 1).unwrap_err(),
            "Unauthorized"
        );

        let execute = json!({
            "results": [
                {"type": "ok", "response": {"type": "execute", "result": {"cols": [], "rows": [], "affected_row_count": 7, "last_insert_rowid": null}}},
                {"type": "ok", "response": {"type": "close"}}
            ]
        });
        assert_eq!(parse_pipeline_batch_response(&execute, 1).unwrap(), vec![7]);

        assert!(parse_pipeline_batch_response(&json!({}), 1).is_err());
    }

    #[test]
    fn builds_query_pipeline_and_decodes_typed_rows() {
        let stmt = Stmt::new(
            "SELECT id, dur, note FROM traces WHERE id = ? LIMIT ?",
            vec![Arg::Text("abc".into()), Arg::Int(2)],
        );
        let body = build_pipeline_query(&stmt);
        let json_body = build_pipeline_query_json(&stmt);
        assert_eq!(serde_json::from_str::<Value>(&json_body).unwrap(), body);
        assert_eq!(body["requests"][0]["type"], "execute");
        assert_eq!(body["requests"][0]["stmt"]["want_rows"], true);
        assert_eq!(
            body["requests"][0]["stmt"]["args"],
            json!([
                {"type": "text", "value": "abc"},
                {"type": "integer", "value": "2"}
            ])
        );
        assert_eq!(body["requests"][1]["type"], "close");

        let response = json!({
            "results": [
                {"type": "ok", "response": {"type": "execute", "result": {
                    "cols": [{"name": "id"}, {"name": "dur"}, {"name": "note"}, {"name": "missing"}],
                    "rows": [[
                        {"type": "text", "value": "t1"},
                        {"type": "float", "value": 12.5},
                        {"type": "null"},
                        {"type": "integer", "value": "42"}
                    ]],
                    "affected_row_count": 0,
                    "last_insert_rowid": null
                }}},
                {"type": "ok", "response": {"type": "close"}}
            ]
        });
        let parsed = parse_pipeline_query_response(&response).unwrap();
        assert_eq!(parsed.columns, vec!["id", "dur", "note", "missing"]);
        assert_eq!(
            parsed.rows,
            vec![vec![json!("t1"), json!(12.5), Value::Null, json!(42)]]
        );

        let err = json!({
            "results": [{"type": "ok", "response": {"type": "error", "error": {"message": "no such table: traces"}}}]
        });
        assert_eq!(
            parse_pipeline_query_response(&err).unwrap_err(),
            "no such table: traces"
        );
        assert!(parse_pipeline_query_response(&json!({})).is_err());
        assert!(parse_pipeline_query_response(&json!({"results": []})).is_err());
    }

    #[test]
    fn sql_round_trips_against_a_real_sqlite_database() {
        use rusqlite::types::Value as SqlValue;
        use rusqlite::{params_from_iter, Connection};

        fn run_sqlite(conn: &Connection, stmts: &[Stmt]) -> Vec<u64> {
            let mut counts = Vec::new();
            for stmt in stmts {
                let mut affected = 0u64;
                match stmt.sql.trim().to_ascii_uppercase().as_str() {
                    s if s.starts_with("SELECT") => {}
                    _ => {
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
                        affected = conn
                            .execute(&stmt.sql, params_from_iter(args))
                            .unwrap_or_else(|e| panic!("SQL failed: {e}\nSQL: {}", stmt.sql))
                            as u64;
                    }
                }
                counts.push(affected);
            }
            counts
        }

        let conn = Connection::open_in_memory().unwrap();
        let schema = build_schema_statements(1_797_539_400_000);
        run_sqlite(&conn, &schema);

        let parsed = parse_default(FIXTURE.as_bytes()).unwrap();
        let received_at = 1_797_539_400_000i64;
        let (stmts, _) = build_ingest_statements_default(&parsed, received_at);
        let counts = run_sqlite(&conn, &stmts);
        assert_eq!(counts, vec![1, 1, 1]);

        let trace_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM traces", [], |r| r.get(0))
            .unwrap();
        assert_eq!(trace_count, 3);

        // Idempotency: re-ingesting the same traces updates the three existing rows.
        let (again, _) = build_ingest_statements_default(&parsed, received_at + 5_000);
        run_sqlite(&conn, &again);
        let trace_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM traces", [], |r| r.get(0))
            .unwrap();
        assert_eq!(trace_count, 3);
        let received: i64 = conn
            .query_row(
                "SELECT received_at FROM traces WHERE http_route = '/api/items'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(received, received_at + 5_000);

        // Stored blob is readable JSON with the expected trace fields.
        let (route, span_count, blob): (String, i64, String) = conn
            .query_row(
                "SELECT http_route, span_count, spans_json FROM traces WHERE http_route = '/api/items'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(route, "/api/items");
        assert!(span_count >= 4);
        let blob: Value = serde_json::from_str(&blob).unwrap();
        assert_eq!(blob["version"], 1);
        let names: Vec<&str> = blob["spans"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"db.query items"));
        for span in blob["spans"].as_array().unwrap() {
            let attrs = span["attributes"].as_object().unwrap();
            assert!(!attrs.contains_key("http.request.header.authorization"));
            assert!(!attrs.contains_key("db.statement"));
        }

        // Retention: age cutoff removes everything, cap keeps newest N.
        let stmts = build_retention_statements(
            Some(retention_cutoff_day(received_at + MS_PER_DAY + 1, 0)),
            None,
        );
        let counts = run_sqlite(&conn, &stmts);
        assert_eq!(counts, vec![3]);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM traces", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 0);

        let (stmts, _) = build_ingest_statements_default(&parsed, received_at);
        run_sqlite(&conn, &stmts);
        let stmts = build_retention_statements(None, Some(1));
        let counts = run_sqlite(&conn, &stmts);
        assert_eq!(counts, vec![2]);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM traces", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 1);

        use crate::time::MS_PER_DAY;
    }

    #[test]
    fn hrana_arg_encoding() {
        for (arg, expected) in [
            (Arg::Null, json!({"type": "null"})),
            (Arg::Int(-3), json!({"type": "integer", "value": "-3"})),
            (Arg::Float(1.5), json!({"type": "float", "value": 1.5})),
            (Arg::Text("a".into()), json!({"type": "text", "value": "a"})),
        ] {
            assert_eq!(arg.to_hrana(), expected);
            assert_eq!(serde_json::to_value(&arg).unwrap(), expected);
        }
    }
}
