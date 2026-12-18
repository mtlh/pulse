//! Minimal client for the Turso Platform API (https://api.turso.tech).
//!
//! Used by `pt setup project` to create `<slug>-trace` databases and mint
//! database auth tokens automatically. Authenticates with a Platform API
//! token (created with `turso auth api-tokens mint <name>`).

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

pub const DEFAULT_BASE: &str = "https://api.turso.tech";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Org {
    pub slug: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DbInfo {
    pub name: String,
    pub hostname: String,
}

impl DbInfo {
    /// `libsql://<hostname>` URL used by the Worker's Hrana HTTP client.
    pub fn url(&self) -> String {
        let host = self
            .hostname
            .trim()
            .trim_end_matches('/')
            .trim_start_matches("libsql://")
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        format!("libsql://{host}")
    }
}

pub struct TursoClient {
    base: String,
    token: String,
}

impl TursoClient {
    pub fn new(token: &str) -> Result<Self> {
        let token = token.trim();
        if token.is_empty() {
            bail!("Turso Platform API token is empty.");
        }
        Ok(TursoClient {
            base: DEFAULT_BASE.to_string(),
            token: token.to_string(),
        })
    }

    fn request_allowing(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        allowed_statuses: &[u16],
    ) -> Result<(u16, Value)> {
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
            Ok(resp) => {
                let status = resp.status();
                let value = resp.into_json::<Value>().unwrap_or(Value::Null);
                Ok((status, value))
            }
            Err(ureq::Error::Status(code, resp)) => {
                let text = resp.into_string().unwrap_or_default();
                if allowed_statuses.contains(&code) {
                    Ok((code, Value::String(text)))
                } else {
                    bail!(
                        "Turso API {method} {path} failed with HTTP {code}: {}",
                        extract_error(&text)
                    );
                }
            }
            Err(err) => Err(err).with_context(|| format!("Turso API {method} {path} failed")),
        }
    }

    fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        let (_, value) = self.request_allowing(method, path, body, &[])?;
        Ok(value)
    }

    /// List organizations the Platform API token can access.
    pub fn list_organizations(&self) -> Result<Vec<Org>> {
        let value = self.request("GET", "/v1/organizations", None)?;
        let items = value
            .as_array()
            .cloned()
            .or_else(|| {
                value
                    .get("organizations")
                    .and_then(|v| v.as_array())
                    .cloned()
            })
            .unwrap_or_default();
        let mut orgs = Vec::new();
        for item in items {
            let slug = item
                .get("slug")
                .and_then(|v| v.as_str())
                .or_else(|| item.get("name").and_then(|v| v.as_str()))
                .unwrap_or("")
                .trim()
                .to_string();
            if slug.is_empty() {
                continue;
            }
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(&slug)
                .to_string();
            orgs.push(Org { slug, name });
        }
        Ok(orgs)
    }

    /// List database groups (a database must be created inside an existing group).
    pub fn list_groups(&self, org: &str) -> Result<Vec<String>> {
        let value = self.request("GET", &format!("/v1/organizations/{org}/groups"), None)?;
        let items = value
            .get("groups")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::new();
        for item in items {
            if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                out.push(name.to_string());
            }
        }
        Ok(out)
    }

    /// Fetch one database by name, or `None` when it does not exist.
    pub fn find_database(&self, org: &str, name: &str) -> Result<Option<DbInfo>> {
        let (status, value) = self.request_allowing(
            "GET",
            &format!("/v1/organizations/{org}/databases/{name}"),
            None,
            &[404],
        )?;
        if status == 404 {
            return Ok(None);
        }
        let db = value.get("database").cloned().unwrap_or(value);
        parse_database(&db).map(Some)
    }

    /// Create a database inside `group`; if it already exists, fetch and return it.
    /// Returns `(database, created)`.
    pub fn ensure_database(&self, org: &str, name: &str, group: &str) -> Result<(DbInfo, bool)> {
        let path = format!("/v1/organizations/{org}/databases");
        let body = json!({ "name": name, "group": group });
        let (status, value) = self.request_allowing("POST", &path, Some(&body), &[409])?;
        if status == 409 {
            let existing = self.find_database(org, name)?.with_context(|| {
                format!(
                    "Turso reported database \"{name}\" already exists but could not be fetched"
                )
            })?;
            return Ok((existing, false));
        }
        let db = value.get("database").cloned().unwrap_or(value);
        Ok((parse_database(&db)?, true))
    }

    /// Mint a database-scoped full-access auth token (never expires by default).
    pub fn create_token(&self, org: &str, database: &str) -> Result<String> {
        let path = format!("/v1/organizations/{org}/databases/{database}/auth/tokens");
        let value = self.request("POST", &path, Some(&json!({})))?;
        let jwt = value
            .get("jwt")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("Turso API returned no database token (missing \"jwt\")")?;
        Ok(jwt.to_string())
    }
}

fn parse_database(db: &Value) -> Result<DbInfo> {
    let get = |upper: &str, lower: &str| {
        db.get(upper)
            .and_then(|v| v.as_str())
            .or_else(|| db.get(lower).and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let name = get("Name", "name")
        .context("Turso API response did not include the database name")?
        .to_string();
    let hostname = get("Hostname", "hostname")
        .context("Turso API response did not include the database hostname")?
        .to_string();
    Ok(DbInfo { name, hostname })
}

pub fn extract_error(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return "(empty response)".to_string();
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if let Some(err) = value.get("error") {
            if let Some(s) = err.as_str() {
                return s.to_string();
            }
            if let Some(s) = err.get("message").and_then(|m| m.as_str()) {
                return s.to_string();
            }
        }
        if let Some(s) = value.get("message").and_then(|m| m.as_str()) {
            return s.to_string();
        }
    }
    trimmed.chars().take(300).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn database_url_handles_hostname_and_full_urls() {
        let db = DbInfo {
            name: "olantis-trace".into(),
            hostname: "olantis-trace-org.turso.io".into(),
        };
        assert_eq!(db.url(), "libsql://olantis-trace-org.turso.io");
        let db = DbInfo {
            name: "olantis-trace".into(),
            hostname: "libsql://olantis-trace-org.turso.io/".into(),
        };
        assert_eq!(db.url(), "libsql://olantis-trace-org.turso.io");
    }

    #[test]
    fn parses_capitalised_database_fields() {
        let db = parse_database(&json!({
            "Name": "olantis-trace",
            "Hostname": "olantis-trace-org.turso.io",
            "DbId": "abc"
        }))
        .unwrap();
        assert_eq!(db.name, "olantis-trace");
        assert_eq!(db.url(), "libsql://olantis-trace-org.turso.io");
        assert!(parse_database(&json!({"Name": "x"})).is_err());
    }

    #[test]
    fn extracts_error_messages() {
        assert_eq!(
            extract_error(r#"{"error":"database with name x already exists"}"#),
            "database with name x already exists"
        );
        assert_eq!(
            extract_error(r#"{"error":{"message":"Unauthorized"}}"#),
            "Unauthorized"
        );
        assert_eq!(extract_error("plain failure"), "plain failure");
        assert_eq!(extract_error(""), "(empty response)");
    }
}
