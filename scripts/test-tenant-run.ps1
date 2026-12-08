# Run the monitor against the test tenant, exactly as an install runs: the same dashboard and
# monitor with test-home/ as their home. The monitor's Teams window is test-home/data/teams-browser
# (signed in as userb, debug port 9230 from test-home/config). Dashboard on port 8092, no
# tunnel and no phone, so it runs next to the live install.
#
# Usage:  ./scripts/test-tenant-run.ps1 [-GuiPort 8092] [-TeamsPort 9230]
param(
    [int]$GuiPort = 8092,
    [int]$TeamsPort = 9230
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$testHome = Join-Path $repo 'test-home'
$configDir = Join-Path $testHome 'config'
New-Item -ItemType Directory -Force $configDir, (Join-Path $testHome 'data') | Out-Null

$config = Join-Path $configDir 'config.yaml'
if (-not (Test-Path $config)) {
    (Get-Content (Join-Path $repo 'config\config.example.yaml') -Raw) -replace 'port: 8090', "port: $GuiPort" -replace 'debugPort: 9240', "debugPort: $TeamsPort" |
        Set-Content -Encoding utf8 $config
}

# Only the dashboard token and the agent's Claude token come from .env; never the tunnel token.
foreach ($line in Get-Content (Join-Path $repo '.env')) {
    if ($line -match '^\s*(GUI_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)\s*=\s*(.*)$') {
        Set-Item "env:$($Matches[1])" $Matches[2].Trim().Trim('"')
    }
}
Remove-Item env:TUNNEL_TOKEN -ErrorAction SilentlyContinue
$env:TEAMS_MONITOR_HOME = $testHome

Write-Host "Test dashboard: http://127.0.0.1:$GuiPort"
Set-Location $repo
bun src/cli.mjs gui
