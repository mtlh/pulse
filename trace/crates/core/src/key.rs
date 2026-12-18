//! Ingest key format, hashing, project slugs and (feature `gen`) random generation.

use sha2::{Digest, Sha256};

pub const INGEST_KEY_PREFIX: &str = "ptk_";

/// SHA-256 hex of the full ingest key; this is what the registry stores.
pub fn hash_ingest_key(key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn hash_bytes_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// A slug is 1–40 lowercase letters, digits or hyphens, starting alphanumeric.
pub fn is_valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 40 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Normalise user input into a slug, or return an explanatory error.
pub fn normalize_slug(input: &str) -> Result<String, String> {
    let normalized = input.trim().to_ascii_lowercase();
    if !is_valid_slug(&normalized) {
        return Err(format!(
            "Invalid project slug \"{input}\". Use 1-40 lowercase letters, digits or hyphens, starting with a letter or digit."
        ));
    }
    Ok(normalized)
}

/// Suggested Turso database name for a project, e.g. `olantis` -> `olantis-trace`.
pub fn database_name_for(slug: &str) -> String {
    format!("{slug}-trace")
}

#[cfg(feature = "gen")]
pub mod generate {
    use base64::Engine as _;
    use rand::RngCore;

    use super::{hash_ingest_key, INGEST_KEY_PREFIX};

    pub struct GeneratedIngestKey {
        /// Full secret. Shown once and never stored.
        pub key: String,
        /// Short non-secret prefix stored for display.
        pub prefix: String,
        /// SHA-256 hex of the full key.
        pub hash: String,
    }

    fn random_bytes(buf: &mut [u8]) {
        rand::thread_rng().fill_bytes(buf);
    }

    pub fn generate_ingest_key() -> GeneratedIngestKey {
        // 24 random bytes -> 32 base64url chars, 192 bits of entropy.
        let mut raw = [0u8; 24];
        random_bytes(&mut raw);
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        let key = format!("{INGEST_KEY_PREFIX}{encoded}");
        let prefix: String = key.chars().take(12).collect();
        let hash = hash_ingest_key(&key);
        GeneratedIngestKey { key, prefix, hash }
    }

    pub fn random_id(prefix: &str) -> String {
        let mut raw = [0u8; 8];
        random_bytes(&mut raw);
        format!("{prefix}_{}", hex::encode(raw))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_known_value() {
        assert_eq!(
            hash_ingest_key("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn validates_slugs() {
        assert!(is_valid_slug("olantis"));
        assert!(is_valid_slug("portfolio-v2"));
        assert!(is_valid_slug("a"));
        assert!(is_valid_slug(&"a".repeat(40)));
        assert!(!is_valid_slug(""));
        assert!(!is_valid_slug("-a"));
        assert!(!is_valid_slug("Upper"));
        assert!(!is_valid_slug("has space"));
        assert!(!is_valid_slug(&"a".repeat(41)));
        assert_eq!(normalize_slug("  Olantis ").unwrap(), "olantis");
        assert!(normalize_slug("bad_slug").is_err());
        assert_eq!(database_name_for("olantis"), "olantis-trace");
    }

    #[cfg(feature = "gen")]
    #[test]
    fn generates_prefixed_keys_with_matching_hash() {
        let generated = generate::generate_ingest_key();
        assert!(generated.key.starts_with("ptk_"));
        assert_eq!(generated.key.len(), 4 + 32);
        assert_eq!(generated.prefix.len(), 12);
        assert!(generated.key.starts_with(&generated.prefix));
        assert_eq!(generated.hash, hash_ingest_key(&generated.key));
        let other = generate::generate_ingest_key();
        assert_ne!(generated.key, other.key);
        assert!(generate::random_id("prj").starts_with("prj_"));
    }
}
