//! Attribute redaction. This is a fail-safe denylist: anything that looks like
//! a credential, a header carrying credentials, a request/response body, URL
//! query parameters, or raw SQL/DB parameters is dropped before storage.
//! Everything else is truncated to the per-value / per-span caps.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Number, Value};

const SENSITIVE_TOKENS: &[&str] = &[
    "authorization",
    "cookie",
    "cookies",
    "password",
    "passwd",
    "pwd",
    "secret",
    "secrets",
    "token",
    "tokens",
    "credential",
    "credentials",
    "jwt",
    "bearer",
    "csrf",
    "xsrf",
    "passphrase",
    "body",
    "payload",
    "setcookie",
];

const SENSITIVE_SUBSTRINGS: &[&str] = &[
    "authorization",
    "cookie",
    "password",
    "passwd",
    "passphrase",
    "secret",
    "apikey",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "authtoken",
    "sessiontoken",
    "sessionid",
    "credential",
    "privatekey",
    "clientsecret",
    "bearer",
    "jwt",
    "csrf",
    "xsrf",
    "token",
    "signature",
    "connectionstring",
];

const SENSITIVE_EXACT: &[&str] = &["auth", "pwd", "urlquery", "queryparams", "query"];

const SQL_DENYLIST_PREFIXES: &[&str] = &[
    "dbstatement",
    "dbquerytext",
    "dbqueryparam",
    "dbstatementparam",
    "dbparams",
    "sqlstatement",
    "sqlquery",
    "sqltext",
    "rawsql",
];

static USERINFO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(//)[^/@\s]+@").expect("valid regex"));
static QUERY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\?[^#]*").expect("valid regex"));
static FRAGMENT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#.*$").expect("valid regex"));

/// Lowercase and strip everything that is not an ASCII alphanumeric.
pub fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Split a camelCase / snake_case / dotted key into lowercase tokens.
fn tokenize_key(key: &str) -> Vec<String> {
    let chars: Vec<char> = key.chars().collect();
    let mut spaced = String::with_capacity(key.len() + 8);
    for (i, &c) in chars.iter().enumerate() {
        if c.is_ascii_uppercase() {
            if i > 0 {
                let prev = chars[i - 1];
                if prev.is_ascii_lowercase() || prev.is_ascii_digit() {
                    spaced.push(' ');
                }
            }
            spaced.push(c.to_ascii_lowercase());
        } else {
            spaced.push(c);
        }
    }
    spaced
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect()
}

/// Returns true when an attribute key must be dropped before storage.
pub fn is_sensitive_key(key: &str) -> bool {
    let normalized = normalize_key(key);
    if normalized.is_empty() {
        return true;
    }
    if SENSITIVE_EXACT.contains(&normalized.as_str()) {
        return true;
    }
    for token in tokenize_key(key) {
        if SENSITIVE_TOKENS.contains(&token.as_str()) {
            return true;
        }
    }
    for fragment in SENSITIVE_SUBSTRINGS {
        if normalized.contains(fragment) {
            return true;
        }
    }
    for prefix in SQL_DENYLIST_PREFIXES {
        if normalized.starts_with(prefix) {
            return true;
        }
    }
    false
}

pub fn is_url_like_key(key: &str) -> bool {
    let normalized = normalize_key(key);
    normalized.contains("url")
        || normalized.contains("uri")
        || normalized == "httptarget"
        || normalized == "target"
}

/// Strip userinfo, query string and fragment from a URL-like attribute value.
pub fn redact_url_value(value: &str) -> String {
    let out = USERINFO_RE.replacen(value, 1, "${1}[redacted]@");
    let out = QUERY_RE.replacen(&out, 1, "?[redacted]");
    FRAGMENT_RE.replace(&out, "").into_owned()
}

/// Truncate to `max_chars` characters (Unicode scalar values).
pub fn truncate_string(value: &str, max_chars: usize) -> (String, bool) {
    if value.len() <= max_chars {
        // Byte length >= char count, so this can never be over the character cap.
        return (value.to_string(), false);
    }
    if value.chars().count() <= max_chars {
        return (value.to_string(), false);
    }
    (value.chars().take(max_chars).collect(), true)
}

fn number_from_f64(n: f64) -> Value {
    if n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
        return Value::Number(Number::from(n as i64));
    }
    match Number::from_f64(n) {
        Some(num) => Value::Number(num),
        None => Value::String(String::new()),
    }
}

/// Cap a single decoded attribute value, keeping primitives intact.
/// Composite values are serialised as JSON and sliced to `max_chars`.
pub fn cap_attribute_value(value: Value, max_chars: usize) -> (Value, bool) {
    match value {
        Value::String(s) => {
            let (v, truncated) = truncate_string(&s, max_chars);
            (Value::String(v), truncated)
        }
        Value::Number(_) | Value::Bool(_) => (value, false),
        other => {
            let serialized = serde_json::to_string(&other).unwrap_or_default();
            if serialized.chars().count() <= max_chars {
                (other, false)
            } else {
                let sliced: String = serialized.chars().take(max_chars).collect();
                (Value::String(sliced), true)
            }
        }
    }
}

/// Decode a proto-JSON `AnyValue` (`stringValue`, `intValue`, …) into a plain JSON value.
pub fn decode_any_value(value: &Value, depth: usize) -> Option<Value> {
    let obj = value.as_object()?;
    if let Some(v) = obj.get("stringValue") {
        return Some(Value::String(match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        }));
    }
    if let Some(v) = obj.get("boolValue") {
        return Some(Value::Bool(match v {
            Value::Bool(b) => *b,
            Value::Null => false,
            _ => true,
        }));
    }
    if let Some(v) = obj.get("intValue") {
        return Some(match v {
            Value::String(s) => match s.parse::<f64>() {
                Ok(n) if n.is_finite() => number_from_f64(n),
                _ => Value::String(s.clone()),
            },
            Value::Number(n) => Value::Number(n.clone()),
            Value::Null => Value::Number(0.into()),
            other => Value::String(other.to_string()),
        });
    }
    if let Some(v) = obj.get("doubleValue") {
        return Some(match v {
            Value::String(s) => match s.parse::<f64>() {
                Ok(n) if n.is_finite() => number_from_f64(n),
                _ => Value::String(s.clone()),
            },
            Value::Number(n) => Value::Number(n.clone()),
            Value::Null => Value::Number(0.into()),
            other => Value::String(other.to_string()),
        });
    }
    if obj.contains_key("bytesValue") {
        // Arbitrary binary blobs may hold sensitive data and are not useful for hotspots.
        return Some(Value::String("[bytes omitted]".to_string()));
    }
    if let Some(array_value) = obj.get("arrayValue") {
        if depth >= 2 {
            return Some(Value::String("[array]".to_string()));
        }
        let values = array_value
            .as_object()
            .and_then(|a| a.get("values"))
            .and_then(|v| v.as_array());
        let mut out = Vec::new();
        if let Some(values) = values {
            for item in values.iter().take(16) {
                if let Some(decoded) = decode_any_value(item, depth + 1) {
                    out.push(decoded);
                }
            }
        }
        return Some(Value::Array(out));
    }
    if let Some(kvlist_value) = obj.get("kvlistValue") {
        if depth >= 2 {
            return Some(Value::String("[kvlist]".to_string()));
        }
        let values = kvlist_value
            .as_object()
            .and_then(|k| k.get("values"))
            .and_then(|v| v.as_array());
        let mut out = Map::new();
        if let Some(values) = values {
            for entry in values.iter().take(16) {
                let Some(entry) = entry.as_object() else {
                    continue;
                };
                let Some(key) = entry.get("key").and_then(|k| k.as_str()) else {
                    continue;
                };
                if is_sensitive_key(key) {
                    continue;
                }
                if let Some(decoded) = entry
                    .get("value")
                    .and_then(|v| decode_any_value(v, depth + 1))
                {
                    out.insert(key.to_string(), decoded);
                }
            }
        }
        return Some(Value::Object(out));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn drops_sensitive_keys() {
        for key in [
            "authorization",
            "http.request.header.authorization",
            "cookie",
            "set-cookie",
            "password",
            "db.password",
            "apiKey",
            "access_token",
            "session_id",
            "x-api-key",
            "jwt",
            "client_secret",
            "http.request.body",
            "http.response.body.size",
            "request.payload",
            "db.statement",
            "db.query.text",
            "db.query.parameter.0",
            "db.params",
            "sql.query",
            "raw_sql",
            "url.query",
            "http.request.header.x-csrf-token",
            "",
        ] {
            assert!(is_sensitive_key(key), "expected sensitive: {key}");
        }
    }

    #[test]
    fn keeps_benign_keys() {
        for key in [
            "http.request.method",
            "http.route",
            "http.response.status_code",
            "service.name",
            "service.version",
            "deployment.environment",
            "db.system",
            "db.operation.name",
            "db.collection.name",
            "http.request.header.accept",
            "url.full",
            "http.target",
        ] {
            assert!(!is_sensitive_key(key), "expected benign: {key}");
        }
    }

    #[test]
    fn redacts_url_userinfo_query_and_fragment() {
        assert_eq!(
            redact_url_value("https://user:pass@example.com/a?token=1#frag"),
            "https://[redacted]@example.com/a?[redacted]"
        );
        assert_eq!(
            redact_url_value("https://example.com/path"),
            "https://example.com/path"
        );
        assert_eq!(redact_url_value("?a=1"), "?[redacted]");
    }

    #[test]
    fn truncates_strings_and_caps_composites() {
        let (v, t) = truncate_string("abcdef", 3);
        assert_eq!((v.as_str(), t), ("abc", true));
        let (v, t) = truncate_string("abc", 3);
        assert_eq!((v.as_str(), t), ("abc", false));

        let (v, t) = cap_attribute_value(json!({"a": "long value"}), 5);
        assert_eq!(v, json!("{\"a\":"));
        assert!(t);

        let (v, t) = cap_attribute_value(json!(1.5), 5);
        assert_eq!(v, json!(1.5));
        assert!(!t);
    }

    #[test]
    fn decodes_any_value_shapes() {
        assert_eq!(
            decode_any_value(&json!({"stringValue": "hi"}), 0),
            Some(json!("hi"))
        );
        assert_eq!(
            decode_any_value(&json!({"boolValue": false}), 0),
            Some(json!(false))
        );
        assert_eq!(
            decode_any_value(&json!({"intValue": "42"}), 0),
            Some(json!(42))
        );
        assert_eq!(
            decode_any_value(&json!({"intValue": "nope"}), 0),
            Some(json!("nope"))
        );
        assert_eq!(
            decode_any_value(&json!({"doubleValue": 1.5}), 0),
            Some(json!(1.5))
        );
        assert_eq!(
            decode_any_value(&json!({"bytesValue": "AQID"}), 0),
            Some(json!("[bytes omitted]"))
        );
        assert_eq!(
            decode_any_value(
                &json!({"arrayValue": {"values": [{"intValue": "1"}, {"stringValue": "a"}]}}),
                0
            ),
            Some(json!([1, "a"]))
        );
        assert_eq!(
            decode_any_value(&json!({"arrayValue": {"values": []}}), 2),
            Some(json!("[array]"))
        );
        assert_eq!(
            decode_any_value(
                &json!({"kvlistValue": {"values": [
                    {"key": "ok", "value": {"intValue": "1"}},
                    {"key": "authorization", "value": {"stringValue": "secret"}}
                ]}}),
                0
            ),
            Some(json!({"ok": 1}))
        );
        assert_eq!(decode_any_value(&json!("not-a-record"), 0), None);
        assert_eq!(decode_any_value(&json!({}), 0), None);
    }
}
