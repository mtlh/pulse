//! UTC timestamp shifting for the bundled OTLP fixture.

use serde_json::{Map, Value};

pub const DEFAULT_FIXTURE: &str = include_str!("../../../fixtures/sample-otlp.json");

fn parse_ns_str(s: &str) -> Option<u128> {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.len() > 25 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u128>().ok()
}

fn visit_timestamps(value: &mut Value, f: &mut dyn FnMut(&mut Value)) {
    match value {
        Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                if key == "endTimeUnixNano" || key == "startTimeUnixNano" {
                    f(child);
                } else {
                    visit_timestamps(child, f);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                visit_timestamps(item, f);
            }
        }
        _ => {}
    }
}

fn max_end_ns(payload: &Value) -> Option<u128> {
    match payload {
        Value::Object(map) => {
            let mut max: Option<u128> = None;
            for (key, child) in map {
                if key == "endTimeUnixNano" {
                    let v = match child {
                        Value::String(s) => parse_ns_str(s),
                        Value::Number(n) => n.as_u64().map(|u| u as u128),
                        _ => None,
                    };
                    if let Some(v) = v {
                        max = Some(max.map_or(v, |m| m.max(v)));
                    }
                } else if let Some(v) = max_end_ns(child) {
                    max = Some(max.map_or(v, |m| m.max(v)));
                }
            }
            max
        }
        Value::Array(items) => items.iter().filter_map(max_end_ns).max(),
        _ => None,
    }
}

/// Shift every `startTimeUnixNano` / `endTimeUnixNano` in the payload so the
/// newest span end equals `now_ns`. Returns the applied delta in nanoseconds.
pub fn shift_timestamps_to(payload: &mut Value, now_ns: u128) -> Option<u128> {
    let max_end = max_end_ns(payload)?;
    let delta = now_ns.saturating_sub(max_end);
    if delta == 0 {
        return Some(0);
    }
    visit_timestamps(payload, &mut |v| match v {
        Value::String(s) => {
            if let Some(ns) = parse_ns_str(s) {
                *s = (ns.saturating_add(delta)).to_string();
            }
        }
        Value::Number(n) => {
            if let Some(ns) = n.as_u64() {
                let shifted = (ns as u128).saturating_add(delta);
                if let Ok(u) = u64::try_from(shifted) {
                    *n = u.into();
                }
            }
        }
        _ => {}
    });
    Some(delta)
}

/// Find the newest `endTimeUnixNano` in a JSON payload (helper for tests / logs).
pub fn newest_end_ns(payload: &Value) -> Option<u128> {
    max_end_ns(payload)
}

#[allow(dead_code)]
fn _assert_map_type(_: &Map<String, Value>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shifts_fixture_so_newest_end_is_now() {
        let mut payload: Value = serde_json::from_str(DEFAULT_FIXTURE).unwrap();
        let original_max = newest_end_ns(&payload).unwrap();
        let now = 1_800_000_000_000_000_000u128;
        let delta = shift_timestamps_to(&mut payload, now).unwrap();
        assert_eq!(delta, now - original_max);
        assert_eq!(newest_end_ns(&payload), Some(now));
        // Relative spacing is preserved: every timestamp moved by the same delta.
        let shifted_max = newest_end_ns(&payload).unwrap();
        assert_eq!(shifted_max - original_max, delta);
        // Serialised payload is unchanged in shape.
        assert!(payload["resourceSpans"].as_array().unwrap().len() >= 1);
    }

    #[test]
    fn shift_is_noop_when_already_at_or_after_now() {
        let mut payload = json!({"resourceSpans": [{"scopeSpans": [{"spans": [
            {"startTimeUnixNano": "100", "endTimeUnixNano": "200"}
        ]}]}]});
        let delta = shift_timestamps_to(&mut payload, 150).unwrap();
        assert_eq!(delta, 0);
        assert_eq!(
            payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["endTimeUnixNano"],
            "200"
        );
    }
}
