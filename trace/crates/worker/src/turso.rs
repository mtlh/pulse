//! Minimal Turso (libSQL) client over the Hrana HTTP `/v2/pipeline` API.
//! Runs in the Worker via the global `fetch`.

use pulse_trace_core::store::{
    build_pipeline_batch, build_pipeline_query, parse_pipeline_batch_response,
    parse_pipeline_query_response, pipeline_url, QueryResult, Stmt,
};
use serde_json::Value;
use worker::wasm_bindgen::JsValue;
use worker::{Fetch, Headers, Method, Request, RequestInit};

use crate::util::snippet;

async fn send_pipeline(db_url: &str, db_token: &str, body: String) -> Result<Value, String> {
    let url = pipeline_url(db_url);
    let headers = Headers::new();
    headers
        .set("content-type", "application/json")
        .map_err(|e| e.to_string())?;
    headers
        .set("authorization", &format!("Bearer {db_token}"))
        .map_err(|e| e.to_string())?;

    let mut init = RequestInit::new();
    init.with_method(Method::Post);
    init.with_headers(headers);
    init.with_body(Some(JsValue::from_str(&body)));

    let req = Request::new_with_init(&url, &init).map_err(|e| e.to_string())?;
    let mut resp = Fetch::Request(req)
        .send()
        .await
        .map_err(|e| format!("Turso request failed: {e}"))?;

    let status = resp.status_code();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Turso response read failed: {e}"))?;
    if !(200..300).contains(&status) {
        return Err(format!("Turso HTTP {status}: {}", snippet(&text, 300)));
    }
    serde_json::from_str(&text)
        .map_err(|e| format!("Turso returned invalid JSON ({e}): {}", snippet(&text, 200)))
}

/// Execute statements inside one batched transaction against a project DB.
/// Returns each statement's affected-row count.
pub async fn execute_statements(
    db_url: &str,
    db_token: &str,
    stmts: &[Stmt],
) -> Result<Vec<u64>, String> {
    if stmts.is_empty() {
        return Ok(Vec::new());
    }
    let body = build_pipeline_batch(stmts).to_string();
    let value = send_pipeline(db_url, db_token, body).await?;
    parse_pipeline_batch_response(&value, stmts.len())
}

/// Run one read-only query statement and return decoded rows.
pub async fn query_rows(db_url: &str, db_token: &str, stmt: &Stmt) -> Result<QueryResult, String> {
    let body = build_pipeline_query(stmt).to_string();
    let value = send_pipeline(db_url, db_token, body).await?;
    parse_pipeline_query_response(&value)
}
