# Open Teams on the web for one of the test tenant's other people (alice, bob) in its own
# Chrome profile under test-home/browsers/<Name> and its own debug port, so
# scripts/test-tenant-as.mjs can act as them. The monitored user's window is the monitor's
# own (test-home/data/teams-browser), started by the monitor itself.
#
# Usage:  ./scripts/test-tenant-browser.ps1 -Name alice -Port 9231
param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][int]$Port,
    [string]$Url = 'https://teams.cloud.microsoft/'
)
$ErrorActionPreference = 'Stop'

$root = Join-Path (Split-Path $PSScriptRoot -Parent) 'test-home'
$profileDir = Join-Path $root "browsers\$Name"
New-Item -ItemType Directory -Force $profileDir | Out-Null

try {
    Invoke-RestMethod "http://127.0.0.1:$Port/json/version" -TimeoutSec 2 | Out-Null
    Write-Host "Test browser '$Name' is already running on port $Port."
    exit 0
} catch {}

$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
Start-Process $chrome -ArgumentList @(
    "--user-data-dir=`"$profileDir`"",
    "--remote-debugging-port=$Port",
    '--remote-allow-origins=http://127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--mute-audio',
    $Url
)
Write-Host "Started test browser '$Name' on port $Port ($profileDir)."
