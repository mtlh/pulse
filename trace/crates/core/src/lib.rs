//! pulse-trace-core: pure, wasm-friendly logic shared by the Cloudflare Worker
//! and the native CLI. No I/O, no runtime-specific dependencies.

pub mod analysis;
pub mod key;
pub mod limits;
pub mod otlp;
pub mod redact;
pub mod store;
pub mod time;

pub use limits::*;
pub use otlp::{
    parse_default, parse_otlp_bytes, parse_otlp_request, OtlpParseResult, ParsedSpan, ParsedTrace,
};
pub use store::{
    build_ingest_statements_default, build_pipeline_batch, build_pipeline_batch_json,
    build_pipeline_query, build_pipeline_query_json, build_retention_statements,
    build_schema_statements, parse_pipeline_batch_response, parse_pipeline_query_response,
    pipeline_url, Arg, QueryResult, Stmt,
};
