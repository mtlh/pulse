//! Minimal Turso (libSQL) client over the Hrana HTTP `/v2/pipeline` API.
//! Runs in the Worker via the global `fetch`.

use pulse_trace_core::store::{
    build_pipeline_batch, parse_pipeline_batch_response, pipeline_url, Stmt,
};
use serde_json::Value;
use worker::wasm_bindgen::JsValue;
use worker::{Fetch, Headers, Method, Request, RequestInit};

use crate::util::snippet;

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
    let url = pipeline_url(db_url);
    let body = build_pipeline_batch(stmts).to_string();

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
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Turso returned invalid JSON ({e}): {}", snippet(&text, 200)))?;
    parse_pipeline_batch_response(&value, stmts.len())
}
