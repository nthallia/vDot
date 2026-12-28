# Builds the installer of vDot.
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "frontend")

foreach ($tool in @("node", "npm", "cargo")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "$tool is required. Install Node.js and Rust, then try again."
    }
}

npm.cmd install
if ($LASTEXITCODE -ne 0) { throw "The dependencies could not be installed." }

npm.cmd run tauri:build
if ($LASTEXITCODE -ne 0) { throw "The build failed." }

Write-Host ""
Write-Host "The installer is in frontend\src-tauri\target\release\bundle\nsis" -ForegroundColor Green
