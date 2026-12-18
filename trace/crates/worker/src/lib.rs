//! pulse-trace Cloudflare Worker (Rust/WASM).
//!
//! - `POST /v1/traces` — OTLP/HTTP JSON trace ingest (Bearer project key), stored
//!   as one trace-blob row per trace in that project's Turso database.
//! - `GET /healthz` — unauthenticated liveness.
//! - `/admin/v1/*` — bearer admin API used by the `pt` CLI to register projects,
//!   mint/revoke keys and run retention.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Read;

use pulse_trace_core::analysis::{
    build_trace_get_query, build_trace_list_query, parse_trace_rows, TraceFilters,
    DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT,
};
use pulse_trace_core::key::{hash_bytes_hex, hash_ingest_key, normalize_slug};
use pulse_trace_core::limits::{
    resolve_max_spans_per_request, DEFAULT_RETENTION_DAYS, MAX_BODY_BYTES,
};
use pulse_trace_core::otlp::{parse_otlp_bytes, ParseBytesError};
use pulse_trace_core::store::{
    build_ingest_statements_default, build_retention_statements, build_schema_statements,
    retention_cutoff_day,
};
use serde::Deserialize;
use serde_json::{json, Value};
use worker::kv::KvStore;
use worker::*;

mod registry;
mod turso;
mod util;

use registry::*;
use util::*;

const DEFAULT_RATE_LIMIT_PER_MINUTE: u32 = 120;
const DEFAULT_MAX_TRACES_PER_PROJECT: u32 = 20_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn now_ms() -> i64 {
    Date::now().as_millis() as i64
}

fn env_str(env: &Env, name: &str) -> Option<String> {
    env.var(name)
        .ok()
        .map(|v| v.to_string())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn env_u32(env: &Env, name: &str) -> Option<u32> {
    env_str(env, name).and_then(|s| s.parse::<u32>().ok())
}

thread_local! {
    static RATE_LIMIT: RefCell<HashMap<String, (i64, u32)>> = RefCell::new(HashMap::new());
}

/// Best-effort fixed-window (1 minute) limiter per key per isolate.
/// Returns Err(retry_after_seconds) when the limit is exhausted.
fn rate_limit_check(bucket_key: &str, limit: u32, now_ms: i64) -> std::result::Result<(), u64> {
    if limit == 0 {
        return Ok(());
    }
    let minute = now_ms.div_euclid(60_000);
    let retry_after = (60 - now_ms.div_euclid(1000).rem_euclid(60)).max(1) as u64;
    RATE_LIMIT.with(|cell| {
        let mut map = cell.borrow_mut();
        if map.len() > 2048 {
            map.retain(|_, (m, _)| *m == minute);
        }
        let entry = map.entry(bucket_key.to_string()).or_insert((minute, 0));
        if entry.0 != minute {
            *entry = (minute, 0);
        }
        if entry.1 >= limit {
            Err(retry_after)
        } else {
            entry.1 += 1;
            Ok(())
        }
    })
}

fn json_body_or_error(text: String) -> std::result::Result<Value, worker::Result<Response>> {
    match serde_json::from_str::<Value>(&text) {
        Ok(v) if v.is_object() => Ok(v),
        _ => Err(json_error(400, "Expected a JSON object body.")),
    }
}

fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn unsupported_content_type(content_type: Option<&str>) -> worker::Result<Response> {
    let shown = content_type.unwrap_or("(missing)");
    let lower = content_type.unwrap_or("").to_ascii_lowercase();
    let is_binary = content_type.is_none()
        || ["protobuf", "grpc", "octet-stream", "application/x-protobuf"]
            .iter()
            .any(|t| lower.contains(t));
    let hint = if is_binary {
        " gRPC and protobuf exporters are not supported: set OTEL_EXPORTER_OTLP_PROTOCOL=http/json and use the OTLP/HTTP traces endpoint (https://<host>/v1/traces)."
    } else {
        " Only OTLP/HTTP JSON is accepted."
    };
    json_error(
        415,
        &format!(
            "Unsupported Content-Type \"{shown}\". pulse-trace accepts OTLP/HTTP JSON only (Content-Type: application/json).{hint}"
        ),
    )
}

fn body_too_large() -> worker::Result<Response> {
    json_error(
        413,
        &format!(
            "Request body exceeds the {MAX_BODY_BYTES}-byte limit (1 MiB cap). Reduce the batch size (e.g. BatchSpanProcessor maxExportBatchSize)."
        ),
    )
}

enum GunzipError {
    TooLarge,
    Invalid,
}

/// Decompress a gzip request body while enforcing the same byte cap as raw bodies.
fn gunzip_limited(raw: &[u8], limit: usize) -> std::result::Result<Vec<u8>, GunzipError> {
    let decoder = flate2::read::GzDecoder::new(raw);
    let mut out = Vec::new();
    let mut limited = decoder.take((limit as u64).saturating_add(1));
    match limited.read_to_end(&mut out) {
        Ok(_) => {
            if out.len() > limit {
                Err(GunzipError::TooLarge)
            } else {
                Ok(out)
            }
        }
        Err(_) => Err(GunzipError::Invalid),
    }
}

// ---------------------------------------------------------------------------
// Entry point and routing
// ---------------------------------------------------------------------------

#[event(fetch)]
pub async fn fetch(mut req: Request, env: Env, _ctx: Context) -> Result<Response> {
    console_error_panic_hook::set_once();
    let method = req.method().to_string();
    let path = match req.url() {
        Ok(url) => url.path().to_string(),
        Err(e) => {
            console_error!("pulse-trace: could not parse request URL: {e}");
            return json_error(400, "Invalid request URL.");
        }
    };

    let result = if path == "/healthz" {
        if method == "GET" {
            json_response(
                200,
                &json!({"ok": true, "service": "pulse-trace", "version": env!("CARGO_PKG_VERSION")}),
            )
        } else {
            method_not_allowed("GET")
        }
    } else if path == "/v1/traces" {
        if method == "POST" {
            ingest(&mut req, &env).await
        } else {
            method_not_allowed("POST")
        }
    } else if path.starts_with("/admin/") {
        admin(&mut req, &env, &method, &path).await
    } else {
        json_error(404, "Not found.")
    };

    match result {
        Ok(resp) => Ok(resp),
        Err(err) => {
            console_error!("pulse-trace: unhandled error: {err}");
            json_error(500, "Internal error.")
        }
    }
}

// ---------------------------------------------------------------------------
// Ingest: POST /v1/traces
// ---------------------------------------------------------------------------

async fn ingest(req: &mut Request, env: &Env) -> Result<Response> {
    // 1. Authenticate the project from the bearer key only; never from the payload.
    let token = match extract_bearer(req.headers().get("authorization")?) {
        Some(t) => t,
        None => {
            return json_error_with_headers(
                401,
                "Missing ingest key. Send \"Authorization: Bearer <project-ingest-key>\".",
                &[("www-authenticate", "Bearer realm=\"pulse-trace\"")],
            )
        }
    };

    let kv = env
        .kv("REGISTRY")
        .map_err(|e| werr(format!("REGISTRY KV binding missing: {e}")))?;
    let key_hash = hash_ingest_key(&token);
    let Some(key) = get_json::<KeyRecord>(&kv, &ingest_key_key(&key_hash)).await? else {
        return json_error_with_headers(
            401,
            "Invalid ingest key.",
            &[("www-authenticate", "Bearer realm=\"pulse-trace\"")],
        );
    };
    if key.revoked_at.is_some() {
        return json_error_with_headers(
            401,
            "Ingest key has been revoked.",
            &[("www-authenticate", "Bearer realm=\"pulse-trace\"")],
        );
    }
    // Project records are non-auth metadata and are cached briefly per isolate;
    // the key record above is always read fresh so revocation is never delayed
    // beyond KV's own eventual consistency.
    let Some(project) = get_project_cached(&kv, &key.project, now_ms()).await? else {
        console_error!(
            "pulse-trace: key {} references missing project {}",
            key.key_prefix,
            key.project
        );
        return json_error(500, "Project registry is inconsistent.");
    };

    // 2. OTLP/HTTP JSON only.
    let content_type = req.headers().get("content-type")?;
    let media_type = content_type
        .as_deref()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if media_type != "application/json" {
        return unsupported_content_type(content_type.as_deref());
    }

    // 3. Best-effort rate limit per key (per warm isolate).
    let limit =
        env_u32(env, "PULSE_TRACE_RATE_LIMIT_PER_MINUTE").unwrap_or(DEFAULT_RATE_LIMIT_PER_MINUTE);
    if let Err(retry_after) =
        rate_limit_check(&format!("{}:{}", project.slug, key.id), limit, now_ms())
    {
        console_warn!("pulse-trace: rate limited project={}", project.slug);
        let retry = retry_after.to_string();
        let limit_str = limit.to_string();
        return json_error_with_headers(
            429,
            &format!("Rate limit exceeded ({limit} requests/minute). Retry after {retry_after}s."),
            &[
                ("retry-after", retry.as_str()),
                ("x-ratelimit-limit", limit_str.as_str()),
                ("x-ratelimit-remaining", "0"),
            ],
        );
    }

    // 4. Body cap (pre-check Content-Length, then bytes with a hard count).
    if let Some(len) = req
        .headers()
        .get("content-length")?
        .and_then(|v| v.trim().parse::<usize>().ok())
    {
        if len > MAX_BODY_BYTES {
            return body_too_large();
        }
    }
    let raw = req.bytes().await?;
    let encoding = req
        .headers()
        .get("content-encoding")?
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let bytes = if encoding == "gzip" {
        match gunzip_limited(&raw, MAX_BODY_BYTES) {
            Ok(b) => b,
            Err(GunzipError::TooLarge) => return body_too_large(),
            Err(GunzipError::Invalid) => {
                return json_error(400, "Request body is not valid gzip data.")
            }
        }
    } else if encoding.is_empty() || encoding == "identity" {
        raw
    } else {
        return json_error(
            415,
            &format!("Unsupported Content-Encoding \"{encoding}\". Use identity or gzip."),
        );
    };
    if bytes.len() > MAX_BODY_BYTES {
        return body_too_large();
    }
    if std::str::from_utf8(&bytes).is_err() {
        return json_error(400, "Request body is not valid UTF-8.");
    }

    // 5. Parse JSON, then normalise/cap/redact spans. The operator can lower the
    // default request cap (512) to protect Workers Free CPU, clamped to the
    // hard MAX_SPANS_PER_REQUEST ceiling; extras still report partialSuccess.
    let max_spans_env = env_str(env, "PULSE_TRACE_MAX_SPANS_PER_REQUEST");
    let max_spans = resolve_max_spans_per_request(max_spans_env.as_deref());
    let parsed = match parse_otlp_bytes(&bytes, max_spans) {
        Ok(p) => p,
        Err(ParseBytesError::MalformedJson(m)) => {
            return json_error(400, &format!("Malformed JSON body: {m}"));
        }
        Err(ParseBytesError::InvalidPayload(m)) => {
            return json_error(400, &format!("Invalid OTLP payload: {m}"));
        }
    };

    // 6. Store one trace-blob row per trace, batched in a single Turso transaction.
    let received_at = now_ms();
    if !parsed.traces.is_empty() {
        let (stmts, blob_notes) = build_ingest_statements_default(&parsed, received_at);
        if let Err(e) = turso::execute_statements(&project.db_url, &project.db_token, &stmts).await
        {
            console_error!(
                "pulse-trace: failed to store traces project={}: {}",
                project.slug,
                e
            );
            return json_error(500, "Failed to store traces. Retry later.");
        }
        if !blob_notes.is_empty() {
            console_warn!("pulse-trace: project={} {:?}", project.slug, blob_notes);
        }
    }

    if !parsed.notes.is_empty() || parsed.rejected_spans > 0 {
        console_warn!(
            "pulse-trace: ingest normalised payload project={} traces={} accepted={} rejected={} notes={:?}",
            project.slug,
            parsed.traces.len(),
            parsed.accepted_spans,
            parsed.rejected_spans,
            parsed.notes
        );
    }

    if parsed.rejected_spans > 0 {
        return json_response(
            200,
            &json!({
                "partialSuccess": {
                    "rejectedSpans": parsed.rejected_spans,
                    "errorMessage": parsed
                        .error_message
                        .clone()
                        .unwrap_or_else(|| "Some spans were rejected.".to_string()),
                }
            }),
        );
    }
    json_response(200, &json!({}))
}

// ---------------------------------------------------------------------------
// Admin API: /admin/v1/*
// ---------------------------------------------------------------------------

async fn admin(req: &mut Request, env: &Env, method: &str, path: &str) -> Result<Response> {
    let Some(admin_token) = env_str(env, "PULSE_TRACE_ADMIN_TOKEN") else {
        return json_error(
            503,
            "Admin API is not configured (PULSE_TRACE_ADMIN_TOKEN is unset).",
        );
    };
    match extract_bearer(req.headers().get("authorization")?) {
        Some(provided) if secrets_equal(&provided, &admin_token) => {}
        Some(_) => return json_error(401, "Invalid admin token."),
        None => {
            return json_error(
                401,
                "Missing admin token. Send \"Authorization: Bearer <admin-token>\".",
            )
        }
    }

    let kv = env
        .kv("REGISTRY")
        .map_err(|e| werr(format!("REGISTRY KV binding missing: {e}")))?;

    if path == "/admin/v1/projects" {
        return match method {
            "GET" => admin_list_projects(&kv).await,
            "POST" => admin_register_project(req, &kv).await,
            _ => method_not_allowed("GET, POST"),
        };
    }
    if path == "/admin/v1/retention" {
        return match method {
            "POST" => admin_run_retention(req, env, &kv).await,
            _ => method_not_allowed("POST"),
        };
    }
    if let Some(rest) = path.strip_prefix("/admin/v1/projects/") {
        let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
        return match parts.as_slice() {
            [slug, "keys"] => match method {
                "GET" => admin_list_keys(&kv, slug).await,
                "POST" => admin_create_key(req, &kv, slug).await,
                _ => method_not_allowed("GET, POST"),
            },
            [slug, "keys", prefix, "revoke"] => match method {
                "POST" => admin_revoke_key(&kv, slug, prefix).await,
                _ => method_not_allowed("POST"),
            },
            [slug, "traces"] => match method {
                "GET" => admin_list_traces(req, &kv, slug).await,
                _ => method_not_allowed("GET"),
            },
            [slug, "traces", trace_id] => match method {
                "GET" => admin_get_trace(&kv, slug, trace_id).await,
                _ => method_not_allowed("GET"),
            },
            _ => json_error(404, "Not found."),
        };
    }
    json_error(404, "Not found.")
}

#[derive(Debug, Default, Deserialize)]
struct TraceListQuery {
    limit: Option<String>,
    include_spans: Option<String>,
    route: Option<String>,
    environment: Option<String>,
    errors: Option<String>,
    since_ms: Option<String>,
    min_duration_ms: Option<String>,
}

fn query_bool(raw: Option<&str>) -> bool {
    raw.map(|s| {
        matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
    .unwrap_or(false)
}

fn parse_list_filters(query: &TraceListQuery) -> std::result::Result<TraceFilters, String> {
    let limit = match query.limit.as_deref() {
        Some(raw) if !raw.trim().is_empty() => raw
            .trim()
            .parse::<u32>()
            .map_err(|_| format!("Invalid limit \"{raw}\" (expected an integer)."))?,
        _ => DEFAULT_QUERY_LIMIT,
    };
    let since_ms = match query.since_ms.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            Some(raw.trim().parse::<i64>().map_err(|_| {
                format!("Invalid since_ms \"{raw}\" (expected epoch milliseconds).")
            })?)
        }
        _ => None,
    };
    let min_duration_ms = match query.min_duration_ms.as_deref() {
        Some(raw) if !raw.trim().is_empty() => Some(
            raw.trim()
                .parse::<f64>()
                .ok()
                .filter(|f| f.is_finite())
                .ok_or_else(|| format!("Invalid min_duration_ms \"{raw}\"."))?,
        ),
        _ => None,
    };
    Ok(TraceFilters {
        route: query.route.clone(),
        environment: query.environment.clone(),
        errors_only: query_bool(query.errors.as_deref()),
        since_ms,
        min_duration_ms,
        limit: limit.min(MAX_QUERY_LIMIT),
    })
}

async fn admin_list_traces(req: &mut Request, kv: &KvStore, slug: &str) -> Result<Response> {
    let query: TraceListQuery = match req.query() {
        Ok(q) => q,
        Err(e) => return json_error(400, &format!("Invalid query string: {e}")),
    };
    let filters = match parse_list_filters(&query) {
        Ok(f) => f,
        Err(msg) => return json_error(400, &msg),
    };
    let include_spans = query_bool(query.include_spans.as_deref());
    let Some(project) = get_project(kv, slug).await? else {
        return json_error(404, &format!("Project \"{slug}\" is not registered."));
    };
    let stmt = build_trace_list_query(&filters, include_spans);
    let result = match turso::query_rows(&project.db_url, &project.db_token, &stmt).await {
        Ok(r) => r,
        Err(e) => {
            console_error!("pulse-trace: trace query failed project={slug}: {e}");
            return json_error(
                502,
                &format!("Could not query traces for project \"{slug}\": {e}"),
            );
        }
    };
    let traces = match parse_trace_rows(&result) {
        Ok(rows) => rows,
        Err(e) => {
            console_error!("pulse-trace: invalid stored trace data project={slug}: {e}");
            return json_error(500, &format!("Stored trace data is invalid: {e}"));
        }
    };
    let count = traces.len();
    json_response(
        200,
        &json!({
            "traces": traces,
            "count": count,
            "limit": filters.normalized_limit(),
            "include_spans": include_spans,
        }),
    )
}

async fn admin_get_trace(kv: &KvStore, slug: &str, trace_id: &str) -> Result<Response> {
    let normalized = trace_id.trim().to_ascii_lowercase();
    if !is_lower_hex(&normalized, 32) || normalized == "0".repeat(32) {
        return json_error(
            400,
            "Invalid trace id (expected 32 hex characters, not all zero).",
        );
    }
    let Some(project) = get_project(kv, slug).await? else {
        return json_error(404, &format!("Project \"{slug}\" is not registered."));
    };
    let stmt = build_trace_get_query(&normalized);
    let result = match turso::query_rows(&project.db_url, &project.db_token, &stmt).await {
        Ok(r) => r,
        Err(e) => {
            console_error!("pulse-trace: trace fetch failed project={slug}: {e}");
            return json_error(
                502,
                &format!("Could not query traces for project \"{slug}\": {e}"),
            );
        }
    };
    let mut traces = match parse_trace_rows(&result) {
        Ok(rows) => rows,
        Err(e) => {
            console_error!("pulse-trace: invalid stored trace data project={slug}: {e}");
            return json_error(500, &format!("Stored trace data is invalid: {e}"));
        }
    };
    let Some(trace) = traces.pop() else {
        return json_error(
            404,
            &format!("Trace \"{normalized}\" was not found in project \"{slug}\"."),
        );
    };
    json_response(200, &json!({ "trace": trace }))
}

async fn admin_list_projects(kv: &KvStore) -> Result<Response> {
    let mut projects = list_project_records(kv).await?;
    projects.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.slug.cmp(&b.slug))
    });
    let views: Vec<ProjectView> = projects.iter().map(ProjectView::from).collect();
    json_response(200, &json!({ "projects": views }))
}

async fn admin_register_project(req: &mut Request, kv: &KvStore) -> Result<Response> {
    let text = req.text().await?;
    let body = match json_body_or_error(text) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let slug = match body
        .get("slug")
        .and_then(|v| v.as_str())
        .map(normalize_slug)
    {
        Some(Ok(s)) => s,
        Some(Err(e)) => return json_error(400, &e),
        None => return json_error(400, "Missing \"slug\"."),
    };
    let db_url = body
        .get("db_url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| {
            s.starts_with("libsql://") || s.starts_with("https://") || s.starts_with("http://")
        });
    let Some(db_url) = db_url else {
        return json_error(
            400,
            "Missing or invalid \"db_url\" (expected libsql://... or https://...).",
        );
    };
    let db_token = body
        .get("db_token")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let Some(db_token) = db_token else {
        return json_error(400, "Missing \"db_token\" (Turso database auth token).");
    };
    let now = now_ms();
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(&slug)
        .chars()
        .take(128)
        .collect::<String>();
    let requested_id = body
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 64);
    let requested_created_at = body.get("created_at").and_then(|v| v.as_i64());

    let existing = get_project(kv, &slug).await?;
    let created = existing.is_none();
    let record = match existing {
        Some(mut existing) => {
            existing.name = name;
            existing.db_url = db_url;
            existing.db_token = db_token;
            existing
        }
        None => {
            let id = requested_id.unwrap_or_else(|| {
                let digest = hash_bytes_hex(format!("{slug}:{now}").as_bytes());
                format!("prj_{}", &digest[..16])
            });
            ProjectRecord {
                id,
                slug: slug.clone(),
                name,
                db_url,
                db_token,
                created_at: requested_created_at.unwrap_or(now),
            }
        }
    };

    // Initialise / migrate the project database schema before saving the registry entry.
    let schema_stmts = build_schema_statements(now);
    if let Err(e) = turso::execute_statements(&record.db_url, &record.db_token, &schema_stmts).await
    {
        return json_error(
            502,
            &format!("Could not initialise the Turso database for \"{slug}\": {e}"),
        );
    }

    put_json(kv, &project_key(&slug), &record).await?;
    invalidate_cached_project(&slug);
    let view = ProjectView::from(&record);
    json_response(
        if created { 201 } else { 200 },
        &json!({ "project": view, "created": created }),
    )
}

async fn admin_list_keys(kv: &KvStore, slug: &str) -> Result<Response> {
    if get_project(kv, slug).await?.is_none() {
        return json_error(404, &format!("Project \"{slug}\" is not registered."));
    }
    let mut keys: Vec<KeyRecord> = list_key_records(kv)
        .await?
        .into_iter()
        .filter(|k| k.project == slug)
        .collect();
    keys.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.key_prefix.cmp(&b.key_prefix))
    });
    let views: Vec<KeyView> = keys.iter().map(KeyView::from).collect();
    json_response(200, &json!({ "keys": views }))
}

async fn admin_create_key(req: &mut Request, kv: &KvStore, slug: &str) -> Result<Response> {
    if get_project(kv, slug).await?.is_none() {
        return json_error(404, &format!("Project \"{slug}\" is not registered."));
    }
    let text = req.text().await?;
    let body = match json_body_or_error(text) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let hash = body
        .get("hash")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !is_lower_hex(&hash, 64) {
        return json_error(
            400,
            "Missing or invalid \"hash\" (expected 64 hex chars, SHA-256 of the key).",
        );
    }
    let prefix = body
        .get("prefix")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !prefix.starts_with("ptk_") || prefix.chars().count() != 12 {
        return json_error(
            400,
            "Missing or invalid \"prefix\" (expected the 12-character ptk_ key prefix).",
        );
    }
    if get_json::<KeyRecord>(kv, &ingest_key_key(&hash))
        .await?
        .is_some()
    {
        return json_error(409, "This ingest key is already registered.");
    }
    let now = now_ms();
    let id = body
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .unwrap_or_else(|| format!("key_{}", &hash[..16]));
    let created_at = body
        .get("created_at")
        .and_then(|v| v.as_i64())
        .unwrap_or(now);

    let record = KeyRecord {
        id,
        project: slug.to_string(),
        key_prefix: prefix,
        hash,
        created_at,
        revoked_at: None,
    };
    put_json(kv, &ingest_key_key(&record.hash), &record).await?;
    json_response(201, &json!({ "key": KeyView::from(&record) }))
}

async fn admin_revoke_key(kv: &KvStore, slug: &str, prefix: &str) -> Result<Response> {
    if get_project(kv, slug).await?.is_none() {
        return json_error(404, &format!("Project \"{slug}\" is not registered."));
    }
    let now = now_ms();
    let mut revoked = 0u32;
    for mut record in list_key_records(kv).await? {
        if record.project == slug && record.key_prefix == prefix && record.revoked_at.is_none() {
            record.revoked_at = Some(now);
            put_json(kv, &ingest_key_key(&record.hash), &record).await?;
            revoked += 1;
        }
    }
    json_response(
        200,
        &json!({ "revoked": revoked, "project": slug, "prefix": prefix }),
    )
}

async fn admin_run_retention(req: &mut Request, env: &Env, kv: &KvStore) -> Result<Response> {
    let text = req.text().await.unwrap_or_default();
    let body = json_body_or_default(text);

    let days = body
        .get("days")
        .and_then(|v| v.as_i64())
        .map(|d| d.clamp(0, 3650))
        .unwrap_or(DEFAULT_RETENTION_DAYS);
    let max_traces = body
        .get("max_traces")
        .and_then(|v| v.as_u64())
        .map(|n| n as u32)
        .or_else(|| env_u32(env, "PULSE_TRACE_MAX_TRACES_PER_PROJECT"))
        .or(Some(DEFAULT_MAX_TRACES_PER_PROJECT));

    let now = now_ms();
    let cutoff_day = retention_cutoff_day(now, days);
    let stmts = build_retention_statements(Some(cutoff_day), max_traces);
    let mut projects = list_project_records(kv).await?;
    projects.sort_by(|a, b| a.slug.cmp(&b.slug));

    let mut results = Vec::new();
    let mut errors = Vec::new();
    let mut total_expired = 0u64;
    let mut total_capped = 0u64;

    for project in &projects {
        match turso::execute_statements(&project.db_url, &project.db_token, &stmts).await {
            Ok(counts) => {
                let expired = counts.first().copied().unwrap_or(0);
                let capped = if max_traces.is_some() {
                    counts.get(1).copied().unwrap_or(0)
                } else {
                    0
                };
                total_expired += expired;
                total_capped += capped;
                results.push(json!({
                    "slug": project.slug,
                    "expired": expired,
                    "capped": capped,
                }));
            }
            Err(e) => {
                console_error!(
                    "pulse-trace: retention failed project={}: {}",
                    project.slug,
                    e
                );
                errors.push(json!({ "slug": project.slug, "error": e }));
            }
        }
    }

    json_response(
        200,
        &json!({
            "days": days,
            "cutoff_day": cutoff_day,
            "max_traces": max_traces,
            "results": results,
            "total_expired": total_expired,
            "total_capped": total_capped,
            "errors": errors,
        }),
    )
}
