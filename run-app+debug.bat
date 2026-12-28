@echo off
setlocal
cd /d "%~dp0frontend"
if not exist "node_modules\.bin\tauri.cmd" (
  echo Installing frontend and Tauri dependencies...
  call npm install
  if errorlevel 1 goto failed
)
call npm run tauri:dev
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo vDot did not start. Check that Rust and Node.js are installed.
pause
exit /b 1