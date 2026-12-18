//! `pt` — separate CLI for pulse-trace.
//!
//! Admin commands talk to the Worker's `/admin/v1/*` API with the admin bearer
//! token. Ingest keys are generated locally here; only their SHA-256 hash and
//! display prefix are ever sent to the Worker.

mod client;
mod fixture;
mod insights;
mod setup;
mod turso;

use std::fs;
use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use pulse_trace_core::key::generate::{generate_ingest_key, random_id};
use pulse_trace_core::key::normalize_slug;
use serde_json::{json, Value};

use client::{now_ms, now_ns, post_otlp, worker_get, AdminClient};
use fixture::{newest_end_ns, shift_timestamps_to, DEFAULT_FIXTURE};

#[derive(Parser)]
#[command(
    name = "pt",
    version,
    about = "pulse-trace CLI — register projects, mint/revoke ingest keys, run retention"
)]
struct Cli {
    /// Base URL of the pulse-trace Worker.
    #[arg(long, global = true, env = "PULSE_TRACE_URL")]
    url: Option<String>,

    /// Admin bearer token for /admin/v1/* (PULSE_TRACE_ADMIN_TOKEN).
    #[arg(
        long,
        global = true,
        env = "PULSE_TRACE_ADMIN_TOKEN",
        hide_env_values = true
    )]
    admin_token: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Guided setup: check prerequisites or register a whole project in one go.
    Setup {
        #[command(subcommand)]
        command: Option<SetupCmd>,
    },
    /// Manage projects (register a Turso database, list projects).
    Projects {
        #[command(subcommand)]
        command: ProjectsCmd,
    },
    /// Manage project ingest keys.
    Keys {
        #[command(subcommand)]
        command: KeysCmd,
    },
    /// Run retention across every registered project.
    Retention {
        #[command(subcommand)]
        command: RetentionCmd,
    },
    /// Send the bundled OTLP fixture to /v1/traces.
    Fixture {
        #[command(subcommand)]
        command: FixtureCmd,
    },
    /// List, inspect and summarise stored traces.
    Traces {
        #[command(subcommand)]
        command: insights::TracesCmd,
    },
    /// Check the Worker health endpoint.
    Health,
}

#[derive(Subcommand)]
enum SetupCmd {
    /// Check Worker health, admin token and Turso Platform API credentials.
    Check,
    /// One-command onboarding: create `<slug>-trace` on Turso, mint its DB token,
    /// register the project with the Worker (creates the schema), and mint the
    /// first ingest key. Pass --fixture to also POST the sample traces.
    Project {
        /// Project slug (lowercase letters, digits, hyphens; e.g. olantis).
        slug: String,
        /// Display name / OTEL_SERVICE_NAME suggestion (defaults to the slug).
        #[arg(long)]
        name: Option<String>,
        /// Turso organization slug (TURSO_ORG). Auto-selected if the token has one org.
        #[arg(long)]
        org: Option<String>,
        /// Turso database group (defaults to "default" when it exists).
        #[arg(long)]
        group: Option<String>,
        /// Turso database name (defaults to <slug>-trace).
        #[arg(long)]
        db_name: Option<String>,
        /// Turso Platform API token (TURSO_API_TOKEN or TURSO_PLATFORM_TOKEN).
        #[arg(long, env = "TURSO_API_TOKEN", hide_env_values = true)]
        turso_token: Option<String>,
        /// Also POST the bundled fixture to /v1/traces to verify ingest end-to-end.
        #[arg(long)]
        fixture: bool,
    },
}

#[derive(Subcommand)]
enum ProjectsCmd {
    /// Register (or update) a project and initialise its Turso database schema.
    ///
    /// Create the Turso database first, e.g.:
    ///   turso db create olantis-trace
    ///   turso db show olantis-trace --url
    ///   turso db tokens create olantis-trace
    Add {
        /// Project slug (lowercase letters, digits, hyphens; e.g. olantis).
        slug: String,
        /// Display name (defaults to the slug).
        #[arg(long)]
        name: Option<String>,
        /// Turso database URL, e.g. libsql://olantis-trace-<org>.turso.io
        #[arg(long, env = "PULSE_TRACE_DB_URL")]
        db_url: String,
        /// Turso database auth token (not the platform API token).
        #[arg(long, env = "PULSE_TRACE_DB_TOKEN", hide_env_values = true)]
        db_token: String,
    },
    /// List registered projects.
    List,
}

#[derive(Subcommand)]
enum KeysCmd {
    /// Mint a new ingest key for a project. The plaintext key is printed once.
    Create { slug: String },
    /// List ingest key prefixes (including revoked state) for a project.
    List { slug: String },
    /// Revoke active keys with the given 12-character display prefix.
    Revoke { slug: String, prefix: String },
}

#[derive(Subcommand)]
enum RetentionCmd {
    /// Delete traces older than --days and keep at most --max-traces per project.
    Run {
        /// Delete traces received more than this many days ago.
        #[arg(long, default_value_t = 14)]
        days: i64,
        /// Keep only the newest N traces per project database.
        #[arg(long, default_value_t = 20_000)]
        max_traces: u32,
    },
}

#[derive(Subcommand)]
enum FixtureCmd {
    /// POST the fixture JSON to /v1/traces. Timestamps are shifted so the newest
    /// span ends "now" unless --raw keeps the pinned timestamps.
    Post {
        /// Project ingest key (ptk_...).
        #[arg(long, env = "PULSE_TRACE_INGEST_KEY", hide_env_values = true)]
        key: String,
        /// Worker URL override (defaults to the global --url).
        #[arg(long)]
        url: Option<String>,
        /// Path to an OTLP JSON file (defaults to the bundled fixtures/sample-otlp.json).
        #[arg(long)]
        file: Option<PathBuf>,
        /// Keep the fixture timestamps unchanged.
        #[arg(long)]
        raw: bool,
    },
}

fn main() {
    if let Err(err) = run() {
        eprintln!("error: {err:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let cli = Cli::parse();
    match &cli.command {
        Commands::Setup { command } => match command {
            None | Some(SetupCmd::Check) => {
                setup::run_setup_check(cli.url.as_deref(), cli.admin_token.as_deref())
            }
            Some(SetupCmd::Project {
                slug,
                name,
                org,
                group,
                db_name,
                turso_token,
                fixture,
            }) => setup::run_setup_project(
                cli.url.as_deref(),
                cli.admin_token.as_deref(),
                setup::SetupProjectArgs {
                    slug: slug.clone(),
                    name: name.clone(),
                    org: org.clone(),
                    group: group.clone(),
                    db_name: db_name.clone(),
                    turso_token: turso_token.clone(),
                    fixture: *fixture,
                },
            ),
        },
        Commands::Projects { command } => match command {
            ProjectsCmd::Add {
                slug,
                name,
                db_url,
                db_token,
            } => {
                let admin = admin_client(&cli)?;
                let slug = slug_or_err(slug)?;
                let body = json!({
                    "id": random_id("prj"),
                    "slug": slug,
                    "name": name.clone().unwrap_or_else(|| slug.clone()),
                    "db_url": db_url,
                    "db_token": db_token,
                    "created_at": now_ms(),
                });
                let resp = admin.post("/admin/v1/projects", &body)?;
                println!("{}", serde_json::to_string_pretty(&resp)?);
                Ok(())
            }
            ProjectsCmd::List => {
                let admin = admin_client(&cli)?;
                let resp = admin.get("/admin/v1/projects")?;
                let projects = resp
                    .get("projects")
                    .and_then(|p| p.as_array())
                    .cloned()
                    .unwrap_or_default();
                if projects.is_empty() {
                    println!("No projects registered yet. Add one with `pt projects add <slug> --db-url ... --db-token ...`.");
                    return Ok(());
                }
                for p in &projects {
                    let slug = p.get("slug").and_then(|v| v.as_str()).unwrap_or("?");
                    let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("?");
                    let url = p.get("db_url").and_then(|v| v.as_str()).unwrap_or("?");
                    println!("{slug}\t{name}\t{url}");
                }
                Ok(())
            }
        },
        Commands::Keys { command } => match command {
            KeysCmd::Create { slug } => {
                let admin = admin_client(&cli)?;
                let slug = slug_or_err(slug)?;
                let generated = generate_ingest_key();
                let body = json!({
                    "id": random_id("key"),
                    "prefix": generated.prefix,
                    "hash": generated.hash,
                    "created_at": now_ms(),
                });
                admin.post(&format!("/admin/v1/projects/{slug}/keys"), &body)?;
                setup::print_key_block(
                    admin.base(),
                    &slug,
                    &generated.key,
                    &generated.prefix,
                    &slug,
                );
                Ok(())
            }
            KeysCmd::List { slug } => {
                let admin = admin_client(&cli)?;
                let slug = slug_or_err(slug)?;
                let resp = admin.get(&format!("/admin/v1/projects/{slug}/keys"))?;
                let keys = resp
                    .get("keys")
                    .and_then(|k| k.as_array())
                    .cloned()
                    .unwrap_or_default();
                if keys.is_empty() {
                    println!("No keys for {slug}. Mint one with `pt keys create {slug}`.");
                    return Ok(());
                }
                for k in &keys {
                    let prefix = k.get("key_prefix").and_then(|v| v.as_str()).unwrap_or("?");
                    let id = k.get("id").and_then(|v| v.as_str()).unwrap_or("?");
                    let state = match k.get("revoked_at") {
                        Some(Value::Null) | None => "active".to_string(),
                        Some(v) => format!("revoked_at={v}"),
                    };
                    println!("{prefix}\t{id}\t{state}");
                }
                Ok(())
            }
            KeysCmd::Revoke { slug, prefix } => {
                let admin = admin_client(&cli)?;
                let slug = slug_or_err(slug)?;
                let resp = admin.post(
                    &format!("/admin/v1/projects/{slug}/keys/{prefix}/revoke"),
                    &json!({}),
                )?;
                let revoked = resp.get("revoked").and_then(|v| v.as_u64()).unwrap_or(0);
                println!("Revoked {revoked} key(s) with prefix {prefix} for {slug}.");
                Ok(())
            }
        },
        Commands::Retention { command } => match command {
            RetentionCmd::Run { days, max_traces } => {
                let admin = admin_client(&cli)?;
                let resp = admin.post(
                    "/admin/v1/retention",
                    &json!({ "days": days, "max_traces": max_traces }),
                )?;
                println!("{}", serde_json::to_string_pretty(&resp)?);
                Ok(())
            }
        },
        Commands::Fixture { command } => match command {
            FixtureCmd::Post {
                key,
                url,
                file,
                raw,
            } => {
                let base = url
                    .clone()
                    .or_else(|| cli.url.clone())
                    .context("Worker URL is required: pass --url or set PULSE_TRACE_URL.")?;
                let raw_text = match file {
                    Some(path) => fs::read_to_string(path)
                        .with_context(|| format!("could not read fixture {}", path.display()))?,
                    None => DEFAULT_FIXTURE.to_string(),
                };
                let mut payload: Value =
                    serde_json::from_str(&raw_text).context("fixture is not valid JSON")?;
                if *raw {
                    println!("Posting raw fixture (pinned timestamps).");
                } else {
                    let original_max = newest_end_ns(&payload)
                        .context("fixture has no endTimeUnixNano values to shift")?;
                    let delta = shift_timestamps_to(&mut payload, now_ns()).unwrap_or(0);
                    println!(
                        "Shifted fixture timestamps by +{:.3}s so the newest span ends now.",
                        delta as f64 / 1_000_000_000.0
                    );
                    let _ = original_max;
                }
                let body = serde_json::to_vec(&payload)?;
                let (status, text) = post_otlp(&base, key, &body)?;
                println!("HTTP {status}");
                if !text.trim().is_empty() {
                    println!("{}", text.trim());
                }
                if !(200..300).contains(&status) {
                    bail!("ingest failed with HTTP {status}");
                }
                Ok(())
            }
        },
        Commands::Traces { command } => {
            let admin = admin_client(&cli)?;
            insights::run_traces(&admin, command.clone())
        }
        Commands::Health => {
            let base = cli
                .url
                .clone()
                .context("Worker URL is required: pass --url or set PULSE_TRACE_URL.")?;
            let resp = worker_get(&base, "/healthz")?;
            println!("{}", serde_json::to_string_pretty(&resp)?);
            Ok(())
        }
    }
}

fn slug_or_err(input: &str) -> Result<String> {
    normalize_slug(input).map_err(anyhow::Error::msg)
}

fn admin_client(cli: &Cli) -> Result<AdminClient> {
    let url = cli
        .url
        .as_deref()
        .context("Worker URL is required: pass --url or set PULSE_TRACE_URL.")?;
    let token = cli
        .admin_token
        .as_deref()
        .context("Admin token is required: pass --admin-token or set PULSE_TRACE_ADMIN_TOKEN.")?;
    AdminClient::new(url, token)
}
