@echo off
title vDot Video Editor - Build
color 0B

REM Run PowerShell script with execution policy bypass
powershell -ExecutionPolicy Bypass -File "%~dp0build-app.ps1"

if %ERRORLEVEL% NEQ 0 (
    echo.
    echo Build failed! See errors above.
    pause
    exit /b 1
)

pause
