use serde_json::{json, Value};
use worker::wasm_bindgen::JsValue;
use worker::{Error, Response};

pub fn werr(message: impl Into<String>) -> Error {
    Error::from(JsValue::from_str(&message.into()))
}

pub fn json_response(status: u16, body: &Value) -> worker::Result<Response> {
    let mut resp = Response::from_json(body)?;
    resp = resp.with_status(status);
    Ok(resp)
}

pub fn json_error(status: u16, message: &str) -> worker::Result<Response> {
    json_response(status, &json!({ "error": message }))
}

pub fn json_response_with_headers(
    status: u16,
    body: &Value,
    headers: &[(&str, &str)],
) -> worker::Result<Response> {
    let mut resp = Response::from_json(body)?;
    resp = resp.with_status(status);
    for (k, v) in headers {
        resp.headers_mut().set(k, v)?;
    }
    Ok(resp)
}

pub fn json_error_with_headers(
    status: u16,
    message: &str,
    headers: &[(&str, &str)],
) -> worker::Result<Response> {
    json_response_with_headers(status, &json!({ "error": message }), headers)
}

pub fn method_not_allowed(allow: &str) -> worker::Result<Response> {
    json_error_with_headers(405, "Method not allowed.", &[("allow", allow)])
}

/// Extract a bearer token from an Authorization header value.
/// Mirrors `^Bearer\s+(\S+)\s*$` case-insensitively.
pub fn extract_bearer(header: Option<String>) -> Option<String> {
    let raw = header?;
    let trimmed = raw.trim();
    let mut parts = trimmed.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() {
        Some(token.to_string())
    } else {
        None
    }
}

/// Constant-time-ish comparison of two secrets (compares SHA-256 digests).
pub fn secrets_equal(a: &str, b: &str) -> bool {
    let ah = pulse_trace_core::key::hash_bytes_hex(a.as_bytes());
    let bh = pulse_trace_core::key::hash_bytes_hex(b.as_bytes());
    ah == bh
}

pub fn json_body_or_default(text: String) -> Value {
    if text.trim().is_empty() {
        return json!({});
    }
    serde_json::from_str(&text).unwrap_or_else(|_| json!({}))
}

/// Truncate for log lines.
pub fn snippet(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}
