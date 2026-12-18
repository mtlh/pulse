//! KV registry: control plane mapping project slugs to Turso databases and
//! ingest key hashes to projects.
//!
//! KV layout:
//!   `project:<slug>` -> ProjectRecord (includes the Turso URL + DB token)
//!   `key:<sha256>`   -> KeyRecord

use std::cell::RefCell;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use worker::kv::KvStore;
use worker::Result;

use crate::util::werr;

pub const PROJECT_PREFIX: &str = "project:";
pub const KEY_PREFIX: &str = "key:";

/// Bounded, short-lived isolate cache for project records.
///
/// Ingest always reads `key:<sha256>` fresh (auth + revocation), then uses this
/// cache to avoid re-reading `project:<slug>` on every request. Project updates
/// (DB URL/token) are visible to other isolates after at most this TTL, which is
/// within KV's existing eventual-consistency window; admin writes invalidate the
/// local isolate immediately. This cache must never hold key records.
pub const PROJECT_CACHE_TTL_MS: i64 = 30_000;
pub const PROJECT_CACHE_MAX_ENTRIES: usize = 256;

#[derive(Debug, Clone)]
struct CachedProject {
    record: ProjectRecord,
    fetched_at_ms: i64,
}

#[derive(Debug)]
pub struct ProjectCache {
    entries: HashMap<String, CachedProject>,
    max_entries: usize,
    ttl_ms: i64,
}

impl ProjectCache {
    pub fn new(max_entries: usize, ttl_ms: i64) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries,
            ttl_ms,
        }
    }

    fn is_fresh(fetched_at_ms: i64, now_ms: i64, ttl_ms: i64) -> bool {
        ttl_ms > 0 && now_ms >= fetched_at_ms && now_ms.saturating_sub(fetched_at_ms) < ttl_ms
    }

    pub fn get(&self, slug: &str, now_ms: i64) -> Option<ProjectRecord> {
        let entry = self.entries.get(slug)?;
        if !Self::is_fresh(entry.fetched_at_ms, now_ms, self.ttl_ms) {
            return None;
        }
        Some(entry.record.clone())
    }

    pub fn insert(&mut self, slug: &str, record: ProjectRecord, now_ms: i64) {
        if self.max_entries == 0 || self.ttl_ms <= 0 {
            return;
        }
        if !self.entries.contains_key(slug) && self.entries.len() >= self.max_entries {
            self.entries
                .retain(|_, e| Self::is_fresh(e.fetched_at_ms, now_ms, self.ttl_ms));
            if self.entries.len() >= self.max_entries {
                if let Some(oldest) = self
                    .entries
                    .iter()
                    .min_by(|a, b| {
                        a.1.fetched_at_ms
                            .cmp(&b.1.fetched_at_ms)
                            .then_with(|| a.0.cmp(b.0))
                    })
                    .map(|(k, _)| k.clone())
                {
                    self.entries.remove(&oldest);
                }
            }
        }
        self.entries.insert(
            slug.to_string(),
            CachedProject {
                record,
                fetched_at_ms: now_ms,
            },
        );
    }

    pub fn invalidate(&mut self, slug: &str) {
        self.entries.remove(slug);
    }
}

thread_local! {
    static PROJECT_CACHE: RefCell<ProjectCache> = RefCell::new(ProjectCache::new(
        PROJECT_CACHE_MAX_ENTRIES,
        PROJECT_CACHE_TTL_MS
    ));
}

pub fn invalidate_cached_project(slug: &str) {
    PROJECT_CACHE.with(|cell| cell.borrow_mut().invalidate(slug));
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRecord {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub db_url: String,
    pub db_token: String,
    pub created_at: i64,
}

/// Public projection returned by the admin API (never includes the DB token).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectView {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub db_url: String,
    pub created_at: i64,
}

impl From<&ProjectRecord> for ProjectView {
    fn from(record: &ProjectRecord) -> Self {
        ProjectView {
            id: record.id.clone(),
            slug: record.slug.clone(),
            name: record.name.clone(),
            db_url: record.db_url.clone(),
            created_at: record.created_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyRecord {
    pub id: String,
    pub project: String,
    pub key_prefix: String,
    pub hash: String,
    pub created_at: i64,
    #[serde(default)]
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeyView {
    pub id: String,
    pub project: String,
    pub key_prefix: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
}

impl From<&KeyRecord> for KeyView {
    fn from(record: &KeyRecord) -> Self {
        KeyView {
            id: record.id.clone(),
            project: record.project.clone(),
            key_prefix: record.key_prefix.clone(),
            created_at: record.created_at,
            revoked_at: record.revoked_at,
        }
    }
}

pub async fn get_json<T: for<'de> Deserialize<'de>>(kv: &KvStore, key: &str) -> Result<Option<T>> {
    kv.get(key)
        .json::<T>()
        .await
        .map_err(|e| werr(format!("KV get {key} failed: {e}")))
}

pub async fn put_json<T: Serialize>(kv: &KvStore, key: &str, value: &T) -> Result<()> {
    kv.put(key, value)
        .map_err(|e| werr(format!("KV put {key} failed: {e}")))?
        .execute()
        .await
        .map_err(|e| werr(format!("KV put {key} failed: {e}")))
}

pub fn project_key(slug: &str) -> String {
    format!("{PROJECT_PREFIX}{slug}")
}

pub fn ingest_key_key(hash: &str) -> String {
    format!("{KEY_PREFIX}{hash}")
}

pub async fn get_project(kv: &KvStore, slug: &str) -> Result<Option<ProjectRecord>> {
    get_json(kv, &project_key(slug)).await
}

/// Ingest-path project lookup: fresh key records are still verified on every
/// request, but the (non-auth) project record is reused for a short bounded TTL
/// per isolate. Missing projects are not cached.
pub async fn get_project_cached(
    kv: &KvStore,
    slug: &str,
    now_ms: i64,
) -> Result<Option<ProjectRecord>> {
    let cached = PROJECT_CACHE.with(|cell| cell.borrow().get(slug, now_ms));
    if let Some(record) = cached {
        return Ok(Some(record));
    }
    let fetched = get_project(kv, slug).await?;
    if let Some(record) = &fetched {
        PROJECT_CACHE.with(|cell| {
            cell.borrow_mut().insert(slug, record.clone(), now_ms);
        });
    }
    Ok(fetched)
}

pub async fn list_project_records(kv: &KvStore) -> Result<Vec<ProjectRecord>> {
    let listed = kv
        .list()
        .prefix(PROJECT_PREFIX.to_string())
        .execute()
        .await
        .map_err(|e| werr(format!("KV list projects failed: {e}")))?;
    let mut out = Vec::new();
    for key in listed.keys {
        if let Some(record) = get_json::<ProjectRecord>(kv, &key.name).await? {
            out.push(record);
        }
    }
    Ok(out)
}

pub async fn list_key_records(kv: &KvStore) -> Result<Vec<KeyRecord>> {
    let listed = kv
        .list()
        .prefix(KEY_PREFIX.to_string())
        .execute()
        .await
        .map_err(|e| werr(format!("KV list keys failed: {e}")))?;
    let mut out = Vec::new();
    for key in listed.keys {
        if let Some(record) = get_json::<KeyRecord>(kv, &key.name).await? {
            out.push(record);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(slug: &str, token: &str) -> ProjectRecord {
        ProjectRecord {
            id: format!("prj_{slug}"),
            slug: slug.to_string(),
            name: format!("Project {slug}"),
            db_url: format!("libsql://{slug}-trace.turso.io"),
            db_token: token.to_string(),
            created_at: 1_797_539_400_000,
        }
    }

    #[test]
    fn cache_hit_expires_after_ttl() {
        let mut cache = ProjectCache::new(4, 30_000);
        let record = project("olantis", "tok-1");
        cache.insert("olantis", record.clone(), 1_000);

        let hit = cache.get("olantis", 30_999).expect("fresh before TTL");
        assert_eq!(hit.slug, record.slug);
        assert_eq!(hit.db_token, "tok-1");
        assert!(cache.get("olantis", 31_000).is_none(), "expires at TTL");
        assert!(cache.get("missing", 1_000).is_none());
    }

    #[test]
    fn cache_is_bounded_and_evicts_oldest_entry() {
        let mut cache = ProjectCache::new(2, 30_000);
        cache.insert("a", project("a", "ta"), 100);
        cache.insert("b", project("b", "tb"), 200);
        cache.insert("c", project("c", "tc"), 300);

        assert!(cache.get("a", 300).is_none(), "oldest evicted");
        assert_eq!(cache.get("b", 300).unwrap().db_token, "tb");
        assert_eq!(cache.get("c", 300).unwrap().db_token, "tc");

        // Re-inserting an existing slug refreshes it without evicting another.
        cache.insert("b", project("b", "tb-new"), 400);
        assert_eq!(cache.get("b", 400).unwrap().db_token, "tb-new");
        assert_eq!(cache.get("c", 400).unwrap().db_token, "tc");
    }

    #[test]
    fn cache_prefers_evicting_expired_entries_when_full() {
        let mut cache = ProjectCache::new(2, 100);
        cache.insert("a", project("a", "ta"), 0);
        cache.insert("b", project("b", "tb"), 1);
        // At t=150 both expired; "a" is older anyway and should be dropped,
        // never exceeding the max entry bound.
        cache.insert("c", project("c", "tc"), 150);
        assert!(cache.get("a", 150).is_none());
        assert!(cache.get("b", 150).is_none());
        assert_eq!(cache.get("c", 150).unwrap().db_token, "tc");
        assert_eq!(cache.entries.len(), 1);
    }

    #[test]
    fn cache_invalidate_and_disabled_configs() {
        let mut cache = ProjectCache::new(4, 30_000);
        cache.insert("olantis", project("olantis", "tok"), 1_000);
        cache.invalidate("olantis");
        assert!(cache.get("olantis", 1_000).is_none());

        let mut disabled_ttl = ProjectCache::new(4, 0);
        disabled_ttl.insert("olantis", project("olantis", "tok"), 1_000);
        assert!(disabled_ttl.get("olantis", 1_000).is_none());

        let mut disabled_cap = ProjectCache::new(0, 30_000);
        disabled_cap.insert("olantis", project("olantis", "tok"), 1_000);
        assert!(disabled_cap.get("olantis", 1_000).is_none());
    }
}
