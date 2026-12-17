//! HTTP client helpers for the pt CLI.

use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde_json::Value;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn now_ns() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub struct AdminClient {
    base: String,
    token: String,
}

impl AdminClient {
    pub fn new(base: &str, token: &str) -> Result<Self> {
        let base = base.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            bail!("Worker URL is required: pass --url or set PULSE_TRACE_URL.");
        }
        if token.trim().is_empty() {
            bail!("Admin token is required: pass --admin-token or set PULSE_TRACE_ADMIN_TOKEN.");
        }
        Ok(AdminClient {
            base,
            token: token.trim().to_string(),
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    pub fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        let url = format!("{}{}", self.base, path);
        let req =
            ureq::request(method, &url).set("Authorization", &format!("Bearer {}", self.token));
        let response = match body {
            Some(b) => req
                .set("Content-Type", "application/json")
                .send_json(b.clone()),
            None => req.call(),
        };
        match response {
            Ok(resp) => resp
                .into_json::<Value>()
                .with_context(|| format!("{method} {path}: response was not valid JSON")),
            Err(ureq::Error::Status(code, resp)) => {
                let text = resp.into_string().unwrap_or_default();
                bail!("{method} {path} failed with HTTP {code}: {}", text.trim());
            }
            Err(err) => Err(err).with_context(|| format!("{method} {path} failed")),
        }
    }

    pub fn get(&self, path: &str) -> Result<Value> {
        self.request("GET", path, None)
    }

    pub fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.request("POST", path, Some(body))
    }
}

pub fn worker_get(base: &str, path: &str) -> Result<Value> {
    let url = format!("{}{}", base.trim().trim_end_matches('/'), path);
    match ureq::get(&url).call() {
        Ok(resp) => resp
            .into_json::<Value>()
            .context("response was not valid JSON"),
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();
            bail!("GET {path} failed with HTTP {code}: {}", text.trim());
        }
        Err(err) => Err(err).with_context(|| format!("GET {path} failed")),
    }
}

/// POST an OTLP JSON body with the project ingest key.
pub fn post_otlp(base: &str, ingest_key: &str, body: &[u8]) -> Result<(u16, String)> {
    let url = format!("{}/v1/traces", base.trim().trim_end_matches('/'));
    let req = ureq::post(&url)
        .set("Authorization", &format!("Bearer {}", ingest_key.trim()))
        .set("Content-Type", "application/json");
    match req.send_bytes(body) {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.into_string().unwrap_or_default();
            Ok((status, text))
        }
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();
            Ok((code, text))
        }
        Err(err) => Err(err).with_context(|| format!("POST {url} failed")),
    }
}
