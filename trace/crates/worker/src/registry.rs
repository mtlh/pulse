//! KV registry: control plane mapping project slugs to Turso databases and
//! ingest key hashes to projects.
//!
//! KV layout:
//!   `project:<slug>` -> ProjectRecord (includes the Turso URL + DB token)
//!   `key:<sha256>`   -> KeyRecord

use serde::{Deserialize, Serialize};
use worker::kv::KvStore;
use worker::Result;

use crate::util::werr;

pub const PROJECT_PREFIX: &str = "project:";
pub const KEY_PREFIX: &str = "key:";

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
