# Run the MVP against the test tenant: its own config and data under test-home/,
# Teams from the isolated test browser (never the Teams desktop app), the dashboard
# on its own port, no tunnel and no phone registration. Safe to run next to prod.
#
# Usage:  ./scripts/test-tenant-run.ps1 [-Port 9230] [-GuiPort 8092]
param(
    [int]$Port = 9230,      # debug port of the test browser signed in as the monitored test user
    [int]$GuiPort = 8092
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$testHome = Join-Path $repo 'test-home'
$configDir = Join-Path $testHome 'config'
New-Item -ItemType Directory -Force $configDir, (Join-Path $testHome 'data') | Out-Null

$config = Join-Path $configDir 'config.yaml'
if (-not (Test-Path $config)) {
    (Get-Content (Join-Path $repo 'config\config.example.yaml') -Raw) -replace 'port: 8090', "port: $GuiPort" |
        Set-Content -Encoding utf8 $config
}

& (Join-Path $PSScriptRoot 'test-tenant-browser.ps1') -Name admin -Port $Port

# Only the dashboard token and the agent's Claude token come from .env; never the tunnel token.
$envFile = Join-Path $repo '.env'
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*(GUI_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)\s*=\s*(.*)$') {
        Set-Item "env:$($Matches[1])" $Matches[2].Trim().Trim('"')
    }
}
Remove-Item env:TUNNEL_TOKEN -ErrorAction SilentlyContinue
$env:TEAMS_MONITOR_HOME = $testHome
$env:TEAMS_CDP_PORT = "$Port"

Write-Host "Test dashboard: http://127.0.0.1:$GuiPort (Teams from the test browser on port $Port)"
Set-Location $repo
bun src/cli.mjs gui
