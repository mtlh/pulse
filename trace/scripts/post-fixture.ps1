# POST the sample OTLP/HTTP JSON fixture with curl (raw, pinned timestamps).
#
# Usage:
#   scripts/post-fixture.ps1 -Key <project-ingest-key> [-Url http://localhost:3000]
#
# Requires curl.exe (bundled with Windows 10 1803+ and Git for Windows).
# For timestamps shifted to "now" (keeps the sample inside the 24h hotspot
# window), use: npm run post-fixture -- --key <project-ingest-key>

param(
  [Parameter(Mandatory = $true)][string]$Key,
  [string]$Url = "http://localhost:3000"
)

$ErrorActionPreference = "Stop"
$fixture = Join-Path $PSScriptRoot "..\fixtures\sample-otlp.json"
$endpoint = "$($Url.TrimEnd('/'))/v1/traces"

& curl.exe -sS -i -X POST $endpoint `
  -H "Authorization: Bearer $Key" `
  -H "Content-Type: application/json" `
  --data-binary "@$fixture"
Write-Host
exit $LASTEXITCODE
