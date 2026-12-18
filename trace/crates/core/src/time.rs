//! OTLP JSON carries timestamps as 64-bit nanosecond values (often as strings),
//! which exceed JavaScript's safe integer range. All conversion happens in
//! `u128` before narrowing to epoch milliseconds.

use serde_json::Value;

pub const NANOS_PER_MILLI: u128 = 1_000_000;
pub const MS_PER_DAY: i64 = 86_400_000;

/// Parse a Unix-nanosecond value given as a decimal string or non-negative integer number.
pub fn parse_unix_nano(value: &Value) -> Option<u128> {
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty()
                || trimmed.len() > 25
                || !trimmed.bytes().all(|b| b.is_ascii_digit())
            {
                return None;
            }
            trimmed.parse::<u128>().ok()
        }
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                return Some(u as u128);
            }
            if let Some(i) = n.as_i64() {
                return if i >= 0 { Some(i as u128) } else { None };
            }
            let f = n.as_f64()?;
            if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= u64::MAX as f64 {
                Some(f as u128)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Floor a Unix-nanosecond count to epoch milliseconds.
pub fn nano_to_epoch_ms(nanos: u128) -> i64 {
    match i64::try_from(nanos / NANOS_PER_MILLI) {
        Ok(ms) => ms,
        Err(_) => i64::MAX,
    }
}

/// Convert a nanosecond delta to milliseconds with microsecond precision.
pub fn nano_delta_to_ms(start: u128, end: u128) -> f64 {
    let delta = end.saturating_sub(start);
    // Microsecond-precision deltas are far below f64's exact integer range.
    round_ms(delta as f64 / 1_000_000.0)
}

/// Round to 3 decimals (microsecond precision) to avoid float noise in storage.
pub fn round_ms(ms: f64) -> f64 {
    if !ms.is_finite() {
        return 0.0;
    }
    (ms * 1000.0).round() / 1000.0
}

/// Unix day number (UTC) used for retention ordering and listing.
pub fn unix_day(epoch_ms: i64) -> i64 {
    epoch_ms.div_euclid(MS_PER_DAY)
}

/// Format epoch milliseconds as `YYYY-MM-DD HH:MM:SS.mmm UTC`.
pub fn format_unix_ms_utc(epoch_ms: i64) -> String {
    let millis = epoch_ms.rem_euclid(1000);
    let total_secs = epoch_ms.div_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}.{millis:03} UTC")
}

/// Days since 1970-01-01 to proleptic Gregorian (year, month, day).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if month <= 2 { 1 } else { 0 };
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_large_nano_strings_beyond_js_safe_integer() {
        let v = json!("1734444000123456789");
        let ns = parse_unix_nano(&v).unwrap();
        assert_eq!(ns, 1_734_444_000_123_456_789);
        assert_eq!(nano_to_epoch_ms(ns), 1_734_444_000_123);
    }

    #[test]
    fn keeps_sub_millisecond_precision_in_durations() {
        let start = parse_unix_nano(&json!("1734444000000000000")).unwrap();
        let end = parse_unix_nano(&json!("1734444000001500000")).unwrap();
        assert_eq!(nano_delta_to_ms(start, end), 1.5);
    }

    #[test]
    fn rejects_negative_and_malformed_timestamps() {
        assert!(parse_unix_nano(&json!("abc")).is_none());
        assert!(parse_unix_nano(&json!("-1")).is_none());
        assert!(parse_unix_nano(&json!(1.5)).is_none());
        assert!(parse_unix_nano(&json!(-5)).is_none());
        assert!(parse_unix_nano(&json!(null)).is_none());
        assert!(parse_unix_nano(&json!("")).is_none());
    }

    #[test]
    fn accepts_integral_numbers() {
        assert_eq!(parse_unix_nano(&json!(123456789)), Some(123_456_789));
        assert_eq!(parse_unix_nano(&json!(" 42 ")), Some(42));
    }

    #[test]
    fn clock_skew_clamps_delta_to_zero() {
        let start = parse_unix_nano(&json!("200")).unwrap();
        let end = parse_unix_nano(&json!("100")).unwrap();
        assert_eq!(nano_delta_to_ms(start, end), 0.0);
    }

    #[test]
    fn unix_day_is_utc_day_number() {
        assert_eq!(unix_day(0), 0);
        assert_eq!(unix_day(MS_PER_DAY - 1), 0);
        assert_eq!(unix_day(MS_PER_DAY), 1);
        assert_eq!(unix_day(-1), -1);
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(format_unix_ms_utc(0), "1970-01-01 00:00:00.000 UTC");
        assert_eq!(
            format_unix_ms_utc(1_797_539_400_000),
            "2026-12-17 20:30:00.000 UTC"
        );
        assert_eq!(
            format_unix_ms_utc(1_797_539_400_123),
            "2026-12-17 20:30:00.123 UTC"
        );
    }
}
