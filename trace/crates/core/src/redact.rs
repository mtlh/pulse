//! Attribute redaction. This is a fail-safe denylist: anything that looks like
//! a credential, a header carrying credentials, a request/response body, URL
//! query parameters, or raw SQL/DB parameters is dropped before storage.
//! Everything else is truncated to the per-value / per-span caps.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Number, Value};

static USERINFO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(//)[^/@\s]+@").expect("valid regex"));
static QUERY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\?[^#]*").expect("valid regex"));
static FRAGMENT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"#.*$").expect("valid regex"));

/// Lowercase and strip everything that is not an ASCII alphanumeric.
pub fn normalize_key(key: &str) -> String {
    let mut normalized = String::with_capacity(key.len());
    for byte in key.bytes() {
        if byte.is_ascii_alphanumeric() {
            normalized.push(byte.to_ascii_lowercase() as char);
        }
    }
    normalized
}

const INLINE_KEY_CAP: usize = 256;
const MAX_SENSITIVE_TOKEN_LEN: usize = 16;
const MAX_SENSITIVE_SUBSTRING_LEN: usize = 16;
const MAX_SQL_PREFIX_LEN: usize = 16;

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

fn is_sensitive_exact(normalized: &str) -> bool {
    matches!(
        normalized,
        "auth" | "pwd" | "urlquery" | "queryparams" | "query"
    )
}

fn contains_sensitive_substring(normalized: &str) -> bool {
    let bytes = normalized.as_bytes();
    for index in 0..bytes.len() {
        let rest = &bytes[index..];
        let matched = match bytes[index] {
            b'a' => {
                rest.starts_with(b"authorization")
                    || rest.starts_with(b"apikey")
                    || rest.starts_with(b"accesstoken")
                    || rest.starts_with(b"authtoken")
            }
            b'b' => rest.starts_with(b"bearer"),
            b'c' => {
                rest.starts_with(b"cookie")
                    || rest.starts_with(b"credential")
                    || rest.starts_with(b"clientsecret")
                    || rest.starts_with(b"csrf")
                    || rest.starts_with(b"connectionstring")
            }
            b'i' => rest.starts_with(b"idtoken"),
            b'j' => rest.starts_with(b"jwt"),
            b'p' => {
                rest.starts_with(b"password")
                    || rest.starts_with(b"passwd")
                    || rest.starts_with(b"passphrase")
                    || rest.starts_with(b"privatekey")
            }
            b'r' => rest.starts_with(b"refreshtoken"),
            b's' => {
                rest.starts_with(b"secret")
                    || rest.starts_with(b"sessiontoken")
                    || rest.starts_with(b"sessionid")
                    || rest.starts_with(b"signature")
            }
            b't' => rest.starts_with(b"token"),
            b'x' => rest.starts_with(b"xsrf"),
            _ => false,
        };
        if matched {
            return true;
        }
    }
    false
}

fn has_sql_denylist_prefix(normalized: &str) -> bool {
    match normalized.as_bytes().first() {
        Some(b'd') => {
            normalized.starts_with("dbstatement")
                || normalized.starts_with("dbquerytext")
                || normalized.starts_with("dbqueryparam")
                || normalized.starts_with("dbstatementparam")
                || normalized.starts_with("dbparams")
        }
        Some(b's') => {
            normalized.starts_with("sqlstatement")
                || normalized.starts_with("sqlquery")
                || normalized.starts_with("sqltext")
        }
        Some(b'r') => normalized.starts_with("rawsql"),
        _ => false,
    }
}

/// Normalised key bytes kept inline for typical attribute keys so the hot
/// path does not allocate while classifying every attribute. Pathologically
/// long keys fall back to streaming scans over the raw key.
pub(crate) struct NormalizedKey {
    inline: [u8; INLINE_KEY_CAP],
    len: usize,
    overflow: bool,
}

impl NormalizedKey {
    pub(crate) fn new(key: &str) -> Self {
        let mut inline = [0u8; INLINE_KEY_CAP];
        let mut len = 0usize;
        let mut overflow = false;
        for byte in key.bytes() {
            if !byte.is_ascii_alphanumeric() {
                continue;
            }
            if len < INLINE_KEY_CAP {
                inline[len] = byte.to_ascii_lowercase();
                len += 1;
            } else {
                overflow = true;
                break;
            }
        }
        Self {
            inline,
            len,
            overflow,
        }
    }

    fn as_bytes(&self) -> &[u8] {
        &self.inline[..self.len]
    }

    fn as_str(&self) -> &str {
        // Only ASCII alphanumerics are retained.
        std::str::from_utf8(self.as_bytes()).expect("normalised key is ASCII")
    }

    pub(crate) fn is_sensitive(&self, key: &str) -> bool {
        if self.overflow {
            return is_sensitive_key_streaming(key);
        }
        let normalized = self.as_str();
        if normalized.is_empty() {
            return true;
        }
        if is_sensitive_exact(normalized) {
            return true;
        }
        if has_sensitive_token(key) {
            return true;
        }
        if contains_sensitive_substring(normalized) {
            return true;
        }
        has_sql_denylist_prefix(normalized)
    }

    pub(crate) fn is_url_like(&self, key: &str) -> bool {
        if self.overflow {
            return is_url_like_key_streaming(key);
        }
        let normalized = self.as_str();
        let bytes = normalized.as_bytes();
        for window in bytes.windows(3) {
            if window[0] == b'u' && window[1] == b'r' && (window[2] == b'l' || window[2] == b'i') {
                return true;
            }
        }
        normalized == "httptarget" || normalized == "target"
    }
}

fn normalized_key_bytes(key: &str) -> impl Iterator<Item = u8> + '_ {
    key.bytes()
        .filter(|byte| byte.is_ascii_alphanumeric())
        .map(|byte| byte.to_ascii_lowercase())
}

fn stream_contains_normalized(key: &str, needle: &[u8]) -> bool {
    let mut prefix = [0usize; MAX_SENSITIVE_SUBSTRING_LEN];
    let mut matched = 0usize;
    for (index, &byte) in needle.iter().enumerate().skip(1) {
        while matched > 0 && needle[matched] != byte {
            matched = prefix[matched - 1];
        }
        if needle[matched] == byte {
            matched += 1;
        }
        prefix[index] = matched;
    }
    matched = 0;
    for byte in normalized_key_bytes(key) {
        while matched > 0 && needle[matched] != byte {
            matched = prefix[matched - 1];
        }
        if needle[matched] == byte {
            matched += 1;
            if matched == needle.len() {
                return true;
            }
        }
    }
    false
}

fn is_sensitive_key_streaming(key: &str) -> bool {
    // Called only when the normalised key is longer than INLINE_KEY_CAP, so it
    // cannot match any of the short exact keys.
    if has_sensitive_token(key) {
        return true;
    }
    if SENSITIVE_SUBSTRINGS
        .iter()
        .any(|fragment| stream_contains_normalized(key, fragment.as_bytes()))
    {
        return true;
    }
    let mut prefix = [0u8; MAX_SQL_PREFIX_LEN];
    let mut len = 0usize;
    for byte in normalized_key_bytes(key) {
        if len == MAX_SQL_PREFIX_LEN {
            break;
        }
        prefix[len] = byte;
        len += 1;
    }
    let prefix = std::str::from_utf8(&prefix[..len]).expect("normalised key is ASCII");
    has_sql_denylist_prefix(prefix)
}

fn is_url_like_key_streaming(key: &str) -> bool {
    // Called only when the normalised key is longer than INLINE_KEY_CAP, so it
    // cannot equal "httptarget" or "target".
    let mut prev2 = 0u8;
    let mut prev1 = 0u8;
    for byte in normalized_key_bytes(key) {
        if prev2 == b'u' && prev1 == b'r' && (byte == b'l' || byte == b'i') {
            return true;
        }
        prev2 = prev1;
        prev1 = byte;
    }
    false
}

fn push_token_byte(
    token: &mut [u8; MAX_SENSITIVE_TOKEN_LEN],
    len: &mut usize,
    overflow: &mut bool,
    byte: u8,
) {
    if *len < MAX_SENSITIVE_TOKEN_LEN {
        token[*len] = byte;
        *len += 1;
    } else {
        *overflow = true;
    }
}

fn finish_sensitive_token(
    token: &[u8; MAX_SENSITIVE_TOKEN_LEN],
    len: &mut usize,
    overflow: &mut bool,
) -> bool {
    let matched = !*overflow && is_sensitive_token(&token[..*len]);
    *len = 0;
    *overflow = false;
    matched
}

fn is_sensitive_token(token: &[u8]) -> bool {
    matches!(
        token,
        b"authorization"
            | b"cookie"
            | b"cookies"
            | b"password"
            | b"passwd"
            | b"pwd"
            | b"secret"
            | b"secrets"
            | b"token"
            | b"tokens"
            | b"credential"
            | b"credentials"
            | b"jwt"
            | b"bearer"
            | b"csrf"
            | b"xsrf"
            | b"passphrase"
            | b"body"
            | b"payload"
            | b"setcookie"
    )
}

/// Allocation-free equivalent of `tokenize_key(key)` + membership test in
/// the sensitive token list: camelCase splits after lowercase/digit, then
/// tokens split on any non-ASCII-alphanumeric character, lowercased.
fn has_sensitive_token(key: &str) -> bool {
    let mut token = [0u8; MAX_SENSITIVE_TOKEN_LEN];
    let mut len = 0usize;
    let mut overflow = false;
    let mut prev_is_lower_or_digit = false;

    for byte in key.bytes() {
        if byte.is_ascii_uppercase() {
            if prev_is_lower_or_digit {
                if finish_sensitive_token(&token, &mut len, &mut overflow) {
                    return true;
                }
            }
            push_token_byte(
                &mut token,
                &mut len,
                &mut overflow,
                byte.to_ascii_lowercase(),
            );
            prev_is_lower_or_digit = false;
        } else if byte.is_ascii_lowercase() || byte.is_ascii_digit() {
            push_token_byte(&mut token, &mut len, &mut overflow, byte);
            prev_is_lower_or_digit = true;
        } else {
            if finish_sensitive_token(&token, &mut len, &mut overflow) {
                return true;
            }
            prev_is_lower_or_digit = false;
        }
    }
    finish_sensitive_token(&token, &mut len, &mut overflow)
}

/// Returns true when an attribute key must be dropped before storage.
pub fn is_sensitive_key(key: &str) -> bool {
    NormalizedKey::new(key).is_sensitive(key)
}

pub fn is_url_like_key(key: &str) -> bool {
    NormalizedKey::new(key).is_url_like(key)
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

fn truncate_owned_string(mut value: String, max_chars: usize) -> (String, bool) {
    if value.len() <= max_chars || value.chars().count() <= max_chars {
        return (value, false);
    }
    let end = value
        .char_indices()
        .nth(max_chars)
        .map(|(index, _)| index)
        .unwrap_or(value.len());
    value.truncate(end);
    (value, true)
}

fn truncate_str_to_owned(value: &str, max_chars: usize) -> (String, bool) {
    if value.len() <= max_chars || value.chars().count() <= max_chars {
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
            let (v, truncated) = truncate_owned_string(s, max_chars);
            (Value::String(v), truncated)
        }
        Value::Number(_) | Value::Bool(_) => (value, false),
        other => {
            let serialized = serde_json::to_string(&other).unwrap_or_default();
            if serialized.len() <= max_chars || serialized.chars().count() <= max_chars {
                (other, false)
            } else {
                let sliced: String = serialized.chars().take(max_chars).collect();
                (Value::String(sliced), true)
            }
        }
    }
}

fn sanitize_string_value(value: &str, url_like: bool, max_chars: usize) -> (String, bool) {
    if url_like {
        truncate_owned_string(redact_url_value(value), max_chars)
    } else {
        truncate_str_to_owned(value, max_chars)
    }
}

/// Decode and cap a top-level attribute `AnyValue` in one pass, avoiding the
/// clone made by decode + cap for the common `stringValue` case.
pub(crate) fn decode_any_value_capped(
    value: &Value,
    url_like: bool,
    max_chars: usize,
) -> Option<(Value, bool)> {
    if let Some(obj) = value.as_object() {
        if let Some(raw) = obj.get("stringValue") {
            let (capped, truncated) = match raw {
                Value::String(s) => sanitize_string_value(s, url_like, max_chars),
                Value::Null => sanitize_string_value("", url_like, max_chars),
                other => {
                    let owned = other.to_string();
                    sanitize_string_value(&owned, url_like, max_chars)
                }
            };
            return Some((Value::String(capped), truncated));
        }
    }
    let decoded = decode_any_value(value, 0)?;
    let candidate = if url_like {
        match decoded {
            Value::String(s) => Value::String(redact_url_value(&s)),
            other => other,
        }
    } else {
        decoded
    };
    Some(cap_attribute_value(candidate, max_chars))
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

    const REFERENCE_TOKENS: &[&str] = &[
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
    const REFERENCE_SUBSTRINGS: &[&str] = &[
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
    const REFERENCE_EXACT: &[&str] = &["auth", "pwd", "urlquery", "queryparams", "query"];
    const REFERENCE_SQL_PREFIXES: &[&str] = &[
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

    fn reference_normalize_key(key: &str) -> String {
        key.chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .map(|c| c.to_ascii_lowercase())
            .collect()
    }

    fn reference_tokenize_key(key: &str) -> Vec<String> {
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

    fn reference_is_sensitive_key(key: &str) -> bool {
        let normalized = reference_normalize_key(key);
        if normalized.is_empty() {
            return true;
        }
        if REFERENCE_EXACT.contains(&normalized.as_str()) {
            return true;
        }
        for token in reference_tokenize_key(key) {
            if REFERENCE_TOKENS.contains(&token.as_str()) {
                return true;
            }
        }
        for fragment in REFERENCE_SUBSTRINGS {
            if normalized.contains(fragment) {
                return true;
            }
        }
        for prefix in REFERENCE_SQL_PREFIXES {
            if normalized.starts_with(prefix) {
                return true;
            }
        }
        false
    }

    fn reference_is_url_like_key(key: &str) -> bool {
        let normalized = reference_normalize_key(key);
        normalized.contains("url")
            || normalized.contains("uri")
            || normalized == "httptarget"
            || normalized == "target"
    }

    #[test]
    fn key_classification_matches_reference_semantics() {
        assert!(REFERENCE_TOKENS
            .iter()
            .all(|token| token.len() <= MAX_SENSITIVE_TOKEN_LEN));
        let mut production_substrings = SENSITIVE_SUBSTRINGS.to_vec();
        let mut reference_substrings = REFERENCE_SUBSTRINGS.to_vec();
        production_substrings.sort_unstable();
        reference_substrings.sort_unstable();
        assert_eq!(production_substrings, reference_substrings);
        assert!(SENSITIVE_SUBSTRINGS
            .iter()
            .all(|fragment| fragment.len() <= MAX_SENSITIVE_SUBSTRING_LEN));
        assert!(REFERENCE_SQL_PREFIXES
            .iter()
            .all(|prefix| prefix.len() <= MAX_SQL_PREFIX_LEN));
        for fragment in REFERENCE_SUBSTRINGS {
            assert!(
                contains_sensitive_substring(fragment),
                "fragment not matched: {fragment}"
            );
        }
        for prefix in REFERENCE_SQL_PREFIXES {
            assert!(
                has_sql_denylist_prefix(prefix),
                "prefix not matched: {prefix}"
            );
        }

        let fixed_keys = [
            "",
            "authorization",
            "http.request.header.authorization",
            "HTTPRequestHeaderAuthorization",
            "accessToken",
            "access_token",
            "refresh-token",
            "idToken",
            "authToken",
            "sessionToken",
            "sessionId",
            "x-api-key",
            "apiKey",
            "API_KEY",
            "clientSecret",
            "privateKey",
            "connectionString",
            "x-csrf-token",
            "x-xsrf-token",
            "set-cookie",
            "setCookie",
            "SETCOOKIE",
            "requestBody",
            "request.body",
            "responsePayload",
            "http.request.header.cookie",
            "db.statement",
            "db.query.text",
            "db.query.parameter.0",
            "db.params",
            "raw_sql",
            "sql.query",
            "sqlText",
            "auth",
            "x-auth",
            "pwd",
            "url.query",
            "queryParams",
            "query",
            "http.request.method",
            "http.route",
            "http.response.status_code",
            "service.name",
            "service.version",
            "deployment.environment",
            "db.system",
            "db.operation.name",
            "http.request.header.accept",
            "url.full",
            "http.target",
            "httptarget",
            "target",
            "myTarget",
            "secure",
            "curious",
            "curl",
            "café",
            "CAFÉ",
            "🔥",
            "authorization🔥",
            "éToken",
            "tokené",
            "ÉToken",
            "camelCaseDBQueryText",
            "myDbStatement",
            "someURLValue",
            "URIValue",
        ];
        for key in fixed_keys {
            assert_eq!(
                normalize_key(key),
                reference_normalize_key(key),
                "normalize_key mismatch: {key}"
            );
            assert_eq!(
                is_sensitive_key(key),
                reference_is_sensitive_key(key),
                "is_sensitive_key mismatch: {key}"
            );
            assert_eq!(
                is_url_like_key(key),
                reference_is_url_like_key(key),
                "is_url_like_key mismatch: {key}"
            );
        }

        let long_prefix = "x".repeat(300);
        let long_keys = [
            format!("{long_prefix}token"),
            format!("{long_prefix}url"),
            format!("{long_prefix}_Authorization"),
            format!("{}Z", "a".repeat(300)),
            format!("dbstatement{long_prefix}"),
            format!("sqlquery{long_prefix}"),
            format!("rawsql{long_prefix}"),
        ];
        for key in &long_keys {
            assert_eq!(normalize_key(key), reference_normalize_key(key));
            assert_eq!(is_sensitive_key(key), reference_is_sensitive_key(key));
            assert_eq!(is_url_like_key(key), reference_is_url_like_key(key));
        }

        // Deterministic fuzz over key shapes (camelCase, punctuation, unicode).
        let alphabet: Vec<char> = "aAbBcCdDeEiIjJkKpPrRsStTxXzZ0123456789._-/: éÉ🔥|"
            .chars()
            .collect();
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = || {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            state
        };
        for _ in 0..1500 {
            let len = (next() % 28) as usize;
            let mut key = String::new();
            for _ in 0..len {
                key.push(alphabet[(next() as usize) % alphabet.len()]);
            }
            assert_eq!(
                is_sensitive_key(&key),
                reference_is_sensitive_key(&key),
                "sensitive mismatch: {key:?}"
            );
            assert_eq!(
                is_url_like_key(&key),
                reference_is_url_like_key(&key),
                "url-like mismatch: {key:?}"
            );
        }
    }

    fn reference_decode_capped(
        value: &Value,
        url_like: bool,
        max_chars: usize,
    ) -> Option<(Value, bool)> {
        let decoded = decode_any_value(value, 0)?;
        let candidate = if url_like {
            match decoded {
                Value::String(s) => Value::String(redact_url_value(&s)),
                other => other,
            }
        } else {
            decoded
        };
        Some(cap_attribute_value(candidate, max_chars))
    }

    #[test]
    fn decode_capped_matches_decode_redact_cap_pipeline() {
        let values = [
            json!({"stringValue": "https://u:p@example.com/a?token=1#frag"}),
            json!({"stringValue": "short"}),
            json!({"stringValue": "é".repeat(600)}),
            json!({"stringValue": null}),
            json!({"stringValue": 42}),
            json!({"boolValue": false}),
            json!({"intValue": "42"}),
            json!({"intValue": "not-a-number"}),
            json!({"intValue": null}),
            json!({"doubleValue": 1.5}),
            json!({"bytesValue": "AQID"}),
            json!({"arrayValue": {"values": [{"intValue": "1"}, {"stringValue": "a"}]}}),
            json!({"kvlistValue": {"values": [
                {"key": "ok", "value": {"intValue": "1"}},
                {"key": "authorization", "value": {"stringValue": "secret"}}
            ]}}),
            json!({"unknownValue": 1}),
            json!("not-a-record"),
        ];
        for url_like in [false, true] {
            for max_chars in [0usize, 5, 512] {
                for value in &values {
                    assert_eq!(
                        decode_any_value_capped(value, url_like, max_chars),
                        reference_decode_capped(value, url_like, max_chars),
                        "mismatch for {value} (url_like={url_like}, max={max_chars})"
                    );
                }
            }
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
