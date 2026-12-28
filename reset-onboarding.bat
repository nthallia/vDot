@echo off
setlocal
rem Shows the welcome screen again the next time vDot starts. Other settings are kept.
set "SETTINGS=%APPDATA%\com.vdot.videoeditor\settings.json"

if not exist "%SETTINGS%" (
    echo vDot has no settings yet, so the welcome screen will show anyway.
    goto end
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = 'Stop'; $settings = Get-Content -Raw -LiteralPath $env:SETTINGS | ConvertFrom-Json; $settings | Add-Member onboardingCompleted $false -Force; $settings | ConvertTo-Json | Set-Content -LiteralPath $env:SETTINGS -Encoding ascii"
if errorlevel 1 (
    echo The settings could not be changed: %SETTINGS%
) else (
    echo Done. The welcome screen will show the next time vDot starts.
)

:end
if /i not "%~1"=="/quiet" pause
