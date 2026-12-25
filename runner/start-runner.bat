@echo off
setlocal
title Music Agent Runner [STARTING]
cd /d "%~dp0"

echo Starting Music Agent Local Windows Runner (http://127.0.0.1:8787)...
echo The runner manages its own Cloudflare Tunnel process when configured.
echo Close this window only if you intend to force-stop the runner.
echo.

where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python was not found in PATH. Install Python 3 and retry.
    pause
    exit /b 1
)

python server.py
echo.
echo Music Agent Runner has stopped.
pause
