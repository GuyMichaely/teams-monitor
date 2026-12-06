# Open an isolated Chrome for the test tenant: its own profile folder under
# test-home/browsers/<Name> and its own debug port, so it shares no sign-in,
# cookies or process with your Chrome or with the Teams desktop app.
#
# Usage:  ./scripts/test-tenant-browser.ps1 -Name monitor -Port 9230 [-Url https://teams.microsoft.com]
param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][int]$Port,
    [string]$Url = 'https://teams.microsoft.com/v2/'
)
$ErrorActionPreference = 'Stop'
if ($Port -eq 9222) { throw 'Port 9222 belongs to the Teams desktop app.' }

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
    '--no-first-run', '--no-default-browser-check',
    $Url
)
Write-Host "Started test browser '$Name' on port $Port ($profileDir)."
