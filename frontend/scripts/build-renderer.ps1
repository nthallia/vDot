$ErrorActionPreference = "Stop"

$frontendRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$tauriRoot = Join-Path $frontendRoot "src-tauri"
$sdkRoot = $env:GSTREAMER_1_0_ROOT_MSVC_X86_64
if (-not $sdkRoot) {
    $sdkRoot = Join-Path $env:LOCALAPPDATA "Programs\gstreamer\1.0\msvc_x86_64"
}
if (-not (Test-Path -LiteralPath (Join-Path $sdkRoot "bin\pkg-config.exe"))) {
    throw "GStreamer 1.28+ MSVC development SDK not found. Set GSTREAMER_1_0_ROOT_MSVC_X86_64 or install it under %LOCALAPPDATA%\Programs\gstreamer\1.0\msvc_x86_64."
}

# The Microsoft Store "python" alias exists on PATH without being a real interpreter,
# so pick the first candidate that actually runs.
$python = $null
foreach ($candidate in @(@("py", "-3"), @("python"), @("python3"))) {
    if (-not (Get-Command $candidate[0] -ErrorAction SilentlyContinue)) { continue }
    $prefix = @($candidate | Select-Object -Skip 1)
    try {
        & $candidate[0] @prefix -c "import sys; sys.exit(sys.version_info < (3, 9))" 2>$null
        if ($LASTEXITCODE -eq 0) { $python = $candidate; break }
    } catch { }
}
if (-not $python) {
    throw "Python 3.9+ is required to stage the GStreamer runtime. Install it from python.org, then retry."
}
$pythonPrefix = @($python | Select-Object -Skip 1)

$sdkRoot = (Resolve-Path -LiteralPath $sdkRoot).Path
$env:GSTREAMER_1_0_ROOT_MSVC_X86_64 = $sdkRoot
$env:PKG_CONFIG_PATH = "$sdkRoot\lib\pkgconfig;$sdkRoot\lib\gstreamer-1.0\pkgconfig"
$env:PKG_CONFIG = Join-Path $sdkRoot "bin\pkg-config.exe"
$env:PATH = "$sdkRoot\bin;$env:PATH"

Push-Location $frontendRoot
try {
    & cargo build --release --manifest-path "src-tauri\render-engine\Cargo.toml"
    if ($LASTEXITCODE -ne 0) {
        throw "Rust renderer build failed with exit code $LASTEXITCODE."
    }

    & $python[0] @pythonPrefix "scripts\stage-gstreamer.py" `
        --sdk-root $sdkRoot `
        --renderer (Join-Path $tauriRoot "render-engine\target\release\vdot-renderer.exe") `
        --target (Join-Path $tauriRoot "runtime\gstreamer")
    if ($LASTEXITCODE -ne 0) {
        throw "GStreamer runtime staging failed with exit code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}
