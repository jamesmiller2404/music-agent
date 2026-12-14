@echo off
setlocal
title Music Agent Runner [STARTING]
cd /d "%~dp0"

set "CLOUDFLARE_TUNNEL_TOKEN="

REM Load CLOUDFLARE_TUNNEL_TOKEN from root .env (or runner\.env if present)
if exist "..\.env" call :load_env "..\.env"
if not defined CLOUDFLARE_TUNNEL_TOKEN if exist ".env" call :load_env ".env"

echo Starting Music Agent Local Windows Runner (http://127.0.0.1:8787)...
echo Close this window or right-click the System Tray icon to stop.
echo.

if defined CLOUDFLARE_TUNNEL_TOKEN (
    echo Starting Cloudflare Tunnel...
    start "Cloudflare Tunnel" /min cloudflared tunnel run --token "%CLOUDFLARE_TUNNEL_TOKEN%"
) else (
    echo INFO: CLOUDFLARE_TUNNEL_TOKEN not set in .env - starting local runner only.
)

python server.py
pause
goto :eof

:load_env
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~1") do (
    if /i "%%~A"=="CLOUDFLARE_TUNNEL_TOKEN" call :set_token "%%~B"
)
goto :eof

:set_token
set "CLOUDFLARE_TUNNEL_TOKEN=%~1"
goto :eof
