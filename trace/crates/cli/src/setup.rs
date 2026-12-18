//! Guided setup flows for the `pt` CLI (`pt setup check`, `pt setup project`).

use std::io::{IsTerminal, Write};

use anyhow::{bail, Context, Result};
use pulse_trace_core::key::generate::{generate_ingest_key, random_id};
use pulse_trace_core::key::normalize_slug;
use serde_json::{json, Value};

use crate::client::{now_ms, now_ns, post_otlp, worker_get, AdminClient};
use crate::fixture::{newest_end_ns, shift_timestamps_to, DEFAULT_FIXTURE};
use crate::turso::{Org, TursoClient};

pub struct SetupProjectArgs {
    pub slug: String,
    pub name: Option<String>,
    pub org: Option<String>,
    pub group: Option<String>,
    pub db_name: Option<String>,
    pub turso_token: Option<String>,
    pub fixture: bool,
}

fn step(n: usize, total: usize, title: &str) {
    println!("[{n}/{total}] {title}");
}

fn ok(detail: &str) {
    println!("      ok  {detail}");
}

fn info(detail: &str) {
    println!("      ..  {detail}");
}

fn fail_line(detail: &str) {
    println!("      !!  {detail}");
}

pub fn resolve_turso_token(flag: Option<&str>) -> Option<String> {
    flag.map(str::to_string)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("TURSO_API_TOKEN").ok())
        .or_else(|| std::env::var("TURSO_PLATFORM_TOKEN").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn resolve_org(turso: &TursoClient, requested: Option<&str>) -> Result<Org> {
    let orgs = turso
        .list_organizations()
        .context("could not list Turso organizations")?;
    if orgs.is_empty() {
        bail!("This Turso Platform API token has no organizations.");
    }
    if let Some(wanted) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = orgs.iter().find(|o| o.slug.eq_ignore_ascii_case(wanted)) {
            return Ok(found.clone());
        }
        let available: Vec<&str> = orgs.iter().map(|o| o.slug.as_str()).collect();
        bail!(
            "Turso organization \"{wanted}\" was not found for this token. Available: {}",
            available.join(", ")
        );
    }
    if let Ok(env_org) = std::env::var("TURSO_ORG") {
        let wanted = env_org.trim();
        if !wanted.is_empty() {
            if let Some(found) = orgs.iter().find(|o| o.slug.eq_ignore_ascii_case(wanted)) {
                return Ok(found.clone());
            }
            let available: Vec<&str> = orgs.iter().map(|o| o.slug.as_str()).collect();
            bail!(
                "TURSO_ORG=\"{wanted}\" was not found for this token. Available: {}",
                available.join(", ")
            );
        }
    }
    if orgs.len() == 1 {
        return Ok(orgs[0].clone());
    }
    // Multiple organizations: prompt when interactive, otherwise ask for --org.
    if std::io::stdin().is_terminal() {
        println!("      Multiple Turso organizations are available:");
        for (i, org) in orgs.iter().enumerate() {
            println!("        {}. {} ({})", i + 1, org.slug, org.name);
        }
        print!("      Choose organization [1-{}]: ", orgs.len());
        std::io::stdout().flush().ok();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        if let Ok(choice) = line.trim().parse::<usize>() {
            if choice >= 1 && choice <= orgs.len() {
                return Ok(orgs[choice - 1].clone());
            }
        }
        bail!("No valid organization selected. Pass --org <slug> (or set TURSO_ORG).");
    }
    let available: Vec<&str> = orgs.iter().map(|o| o.slug.as_str()).collect();
    bail!(
        "Multiple Turso organizations are available ({}). Pick one with --org <slug> or TURSO_ORG.",
        available.join(", ")
    );
}

fn resolve_group(turso: &TursoClient, org: &str, requested: Option<&str>) -> Result<String> {
    let groups = turso
        .list_groups(org)
        .with_context(|| format!("could not list database groups for organization \"{org}\""))?;
    if groups.is_empty() {
        bail!(
            "Organization \"{org}\" has no database groups yet. Create one first, e.g. with the Turso CLI: `turso group create default --location aws-us-east-1` (or via the Turso dashboard), then re-run this command."
        );
    }
    if let Some(wanted) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if groups.iter().any(|g| g == wanted) {
            return Ok(wanted.to_string());
        }
        bail!(
            "Database group \"{wanted}\" does not exist in organization \"{org}\". Available groups: {}",
            groups.join(", ")
        );
    }
    if groups.iter().any(|g| g == "default") {
        return Ok("default".to_string());
    }
    if groups.len() == 1 {
        info(&format!("using the only group in \"{org}\": {}", groups[0]));
        return Ok(groups[0].clone());
    }
    bail!(
        "Organization \"{org}\" has multiple groups ({}); choose one with --group <name>.",
        groups.join(", ")
    );
}

fn valid_db_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Print the plaintext ingest key, exporter env block and suggested next steps.
pub fn print_key_block(base: &str, slug: &str, key: &str, prefix: &str, service_name: &str) {
    let endpoint = format!("{}/v1/traces", base.trim_end_matches('/'));
    println!();
    println!("Ingest key for {slug} (prefix {prefix}) - shown once, save it now:");
    println!();
    println!("  {key}");
    println!();
    println!("App exporter environment:");
    println!("  OTEL_SERVICE_NAME={service_name}");
    println!(
        "  OTEL_RESOURCE_ATTRIBUTES=deployment.environment=production,service.version=<version>"
    );
    println!("  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT={endpoint}");
    println!("  OTEL_EXPORTER_OTLP_PROTOCOL=http/json");
    println!("  OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer {key}");
    println!("  OTEL_EXPORTER_OTLP_COMPRESSION=gzip");
    println!("  OTEL_BSP_MAX_EXPORT_BATCH_SIZE=512");
    println!("  OTEL_BSP_SCHEDULE_DELAY=5000");
    println!("  OTEL_TRACES_SAMPLER=parentbased_traceidratio");
    println!("  OTEL_TRACES_SAMPLER_ARG=1.0");
    println!();
    println!("Useful next commands:");
    println!("  pt keys create {slug}                 # mint another ingest key later");
    println!("  pt keys list {slug}                   # list key prefixes / revocation state");
    println!("  pt fixture post --key <key>          # send 3 sample traces");
    println!("  pt retention run                     # prune traces older than 14 days");
}

/// `pt setup check`: verify Worker, admin token and Turso Platform API access.
pub fn run_setup_check(url: Option<&str>, admin_token: Option<&str>) -> Result<()> {
    let total = 4usize;
    let mut failures = 0usize;

    step(1, total, "Worker health (GET /healthz)");
    let base = match url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(u) => u.trim_end_matches('/').to_string(),
        None => {
            fail_line("PULSE_TRACE_URL / --url is not set");
            println!("          Example: export PULSE_TRACE_URL=https://pulse-trace.<subdomain>.workers.dev");
            bail!("Worker URL is not configured.");
        }
    };
    match worker_get(&base, "/healthz") {
        Ok(resp) => ok(&format!(
            "{} {} at {}",
            resp.get("service")
                .and_then(|v| v.as_str())
                .unwrap_or("pulse-trace"),
            resp.get("version").and_then(|v| v.as_str()).unwrap_or("?"),
            base
        )),
        Err(e) => {
            fail_line(&format!("{e}"));
            failures += 1;
        }
    }

    step(2, total, "Worker admin token (GET /admin/v1/projects)");
    match admin_token.map(str::trim).filter(|s| !s.is_empty()) {
        Some(token) => match AdminClient::new(&base, token) {
            Ok(admin) => match admin.get("/admin/v1/projects") {
                Ok(resp) => {
                    let n = resp
                        .get("projects")
                        .and_then(|p| p.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);
                    ok(&format!("admin token accepted; {n} project(s) registered"));
                }
                Err(e) => {
                    fail_line(&format!("{e}"));
                    failures += 1;
                }
            },
            Err(e) => {
                fail_line(&format!("{e}"));
                failures += 1;
            }
        },
        None => {
            fail_line("PULSE_TRACE_ADMIN_TOKEN / --admin-token is not set");
            failures += 1;
        }
    }

    step(3, total, "Turso Platform API token (GET /v1/organizations)");
    let token_opt = resolve_turso_token(None);
    let mut orgs: Vec<Org> = Vec::new();
    let mut turso_ready = false;
    match token_opt.as_deref() {
        Some(token) => match TursoClient::new(token).and_then(|t| t.list_organizations()) {
            Ok(list) => {
                orgs = list;
                turso_ready = true;
                let names: Vec<&str> = orgs.iter().map(|o| o.slug.as_str()).collect();
                ok(&format!(
                    "token accepted; organizations: {}",
                    names.join(", ")
                ));
            }
            Err(e) => {
                fail_line(&format!("{e}"));
                println!(
                    "          Mint a token with: turso auth api-tokens mint pulse-trace-setup"
                );
                println!("          Then: export TURSO_API_TOKEN=<token>");
                failures += 1;
            }
        },
        None => {
            fail_line("TURSO_API_TOKEN is not set (needed only for `pt setup project`)");
            println!("          Create one with: turso auth api-tokens mint pulse-trace-setup");
            println!("          Then: export TURSO_API_TOKEN=<token>");
        }
    }

    step(4, total, "Turso organizations / groups");
    if orgs.is_empty() {
        info("skipped: no Turso Platform API token available");
    } else {
        let client = TursoClient::new(token_opt.as_deref().unwrap_or_default())?;
        for org in &orgs {
            match client.list_groups(&org.slug) {
                Ok(groups) if groups.is_empty() => info(&format!(
                    "{}: no groups yet (create one with `turso group create default --location aws-us-east-1`)",
                    org.slug
                )),
                Ok(groups) => ok(&format!("{}: groups {}", org.slug, groups.join(", "))),
                Err(e) => fail_line(&format!("{}: {e}", org.slug)),
            }
        }
    }

    println!();
    if failures == 0 && turso_ready {
        println!("All checks passed. Register a project with:");
        println!("  pt setup project olantis --name \"Olantis\" --fixture");
    } else if failures == 0 {
        println!(
            "Worker checks passed, but `pt setup project` still needs a Turso Platform API token:"
        );
        println!("  turso auth api-tokens mint pulse-trace-setup");
        println!("  export TURSO_API_TOKEN=<token>");
    } else {
        println!("{failures} check(s) still need attention (see above).");
    }
    Ok(())
}

/// `pt setup project <slug>`: guided end-to-end registration.
pub fn run_setup_project(
    url: Option<&str>,
    admin_token: Option<&str>,
    args: SetupProjectArgs,
) -> Result<()> {
    let total_without_fixture = 7usize;
    let total = if args.fixture {
        8
    } else {
        total_without_fixture
    };

    let base = url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .context("Worker URL is required: pass --url or set PULSE_TRACE_URL.")?
        .trim_end_matches('/')
        .to_string();
    let token = admin_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .context("Admin token is required: pass --admin-token or set PULSE_TRACE_ADMIN_TOKEN.")?;
    let admin = AdminClient::new(&base, token)?;
    let slug = normalize_slug(&args.slug).map_err(anyhow::Error::msg)?;
    let service_name = args
        .name
        .clone()
        .unwrap_or_else(|| slug.clone())
        .trim()
        .to_string();
    let db_name = args
        .db_name
        .clone()
        .unwrap_or_else(|| pulse_trace_core::key::database_name_for(&slug));
    if !valid_db_name(&db_name) {
        bail!("Invalid Turso database name \"{db_name}\": use 1-64 lowercase letters, digits or hyphens.");
    }
    let turso_token = resolve_turso_token(args.turso_token.as_deref()).context(
        "Missing Turso Platform API token. Run `turso auth api-tokens mint pulse-trace-setup`, then export TURSO_API_TOKEN=<token> (or pass --turso-token).",
    )?;
    let turso = TursoClient::new(&turso_token)?;

    // 1. Worker health
    step(1, total, &format!("Checking Worker at {base}"));
    let health = worker_get(&base, "/healthz").with_context(|| {
        format!(
            "Worker is not reachable at {base}. Deploy the Worker first or check PULSE_TRACE_URL."
        )
    })?;
    ok(&format!(
        "{} {} is healthy",
        health
            .get("service")
            .and_then(|v| v.as_str())
            .unwrap_or("pulse-trace"),
        health
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("?")
    ));

    // 2. Admin token
    step(2, total, "Checking Worker admin token");
    let projects = admin.get("/admin/v1/projects").context(
        "Admin token was rejected. Use the same value as the Worker secret PULSE_TRACE_ADMIN_TOKEN.",
    )?;
    let existing = projects
        .get("projects")
        .and_then(|p| p.as_array())
        .map(|a| {
            a.iter()
                .any(|p| p.get("slug").and_then(|s| s.as_str()) == Some(slug.as_str()))
        })
        .unwrap_or(false);
    if existing {
        info(&format!(
            "project \"{slug}\" is already registered; its registration will be updated"
        ));
    } else {
        ok("admin token accepted");
    }

    // 3. Turso org + group
    step(3, total, "Resolving Turso organization and group");
    let org = resolve_org(&turso, args.org.as_deref())?;
    let group = resolve_group(&turso, &org.slug, args.group.as_deref())?;
    ok(&format!(
        "organization \"{}\", group \"{}\"",
        org.slug, group
    ));

    // 4. Turso database
    step(4, total, &format!("Ensuring Turso database \"{db_name}\""));
    let (db, created) = turso
        .ensure_database(&org.slug, &db_name, &group)
        .with_context(|| {
            format!("could not create/fetch Turso database \"{db_name}\" in group \"{group}\"")
        })?;
    let db_url = db.url();
    if created {
        ok(&format!("created {db_url}"));
    } else {
        ok(&format!("already exists: {db_url}"));
    }

    // 5. Turso DB auth token
    step(5, total, "Minting Turso database auth token");
    let db_token = turso
        .create_token(&org.slug, &db_name)
        .context("could not mint a Turso database auth token")?;
    ok("database token minted (stored in the Worker KV registry, never printed)");

    // 6. Register with the Worker (runs schema init against Turso)
    step(
        6,
        total,
        "Registering project with the Worker (initialises trace schema)",
    );
    let project_body = json!({
        "id": random_id("prj"),
        "slug": slug,
        "name": service_name,
        "db_url": db_url,
        "db_token": db_token,
        "created_at": now_ms(),
    });
    let registered = admin
        .post("/admin/v1/projects", &project_body)
        .with_context(|| format!("could not register project \"{slug}\" with the Worker"))?;
    let project_id = registered
        .get("project")
        .and_then(|p| p.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("?")
        .to_string();
    ok(&format!("project \"{slug}\" ready (id {project_id})"));

    // 7. Mint ingest key (generated locally; only hash + prefix sent)
    step(7, total, "Minting ingest key");
    let generated = generate_ingest_key();
    let key_body = json!({
        "id": random_id("key"),
        "prefix": generated.prefix,
        "hash": generated.hash,
        "created_at": now_ms(),
    });
    admin
        .post(&format!("/admin/v1/projects/{slug}/keys"), &key_body)
        .with_context(|| format!("could not store ingest key for \"{slug}\""))?;
    ok(&format!("ingest key created (prefix {})", generated.prefix));

    // 8. Optional fixture post
    let mut fixture_error: Option<String> = None;
    if args.fixture {
        step(8, total, "Posting sample OTLP fixture to verify ingest");
        let mut payload: Value =
            serde_json::from_str(DEFAULT_FIXTURE).context("bundled fixture is invalid")?;
        let _ = newest_end_ns(&payload);
        shift_timestamps_to(&mut payload, now_ns());
        let body = serde_json::to_vec(&payload)?;
        match post_otlp(&base, &generated.key, &body) {
            Ok((status, text)) if (200..300).contains(&status) => {
                ok(&format!(
                    "HTTP {status} {}",
                    if text.trim().is_empty() {
                        "{}"
                    } else {
                        text.trim()
                    }
                ));
            }
            Ok((status, text)) => {
                let msg = format!("HTTP {status} {}", text.trim());
                fail_line(&msg);
                fixture_error = Some(msg);
            }
            Err(e) => {
                let msg = format!("{e}");
                fail_line(&msg);
                fixture_error = Some(msg);
            }
        }
    }

    println!();
    println!("Done - project \"{slug}\" is ready.");
    println!("  Worker:   {base}");
    println!("  Endpoint: {base}/v1/traces");
    println!("  Turso:    {db_url} (group {group}, org {})", org.slug);
    print_key_block(
        &base,
        &slug,
        &generated.key,
        &generated.prefix,
        &service_name,
    );

    if let Some(err) = fixture_error {
        bail!("fixture verification failed: {err}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_name_validation() {
        assert!(valid_db_name("olantis-trace"));
        assert!(valid_db_name("a"));
        assert!(!valid_db_name(""));
        assert!(!valid_db_name("Olantis"));
        assert!(!valid_db_name("has space"));
        assert!(!valid_db_name(&"a".repeat(65)));
    }
}
