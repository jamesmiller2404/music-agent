@echo off
setlocal
title Music Agent Runner [STARTING]
cd /d "%~dp0"

set "CLOUDFLARE_TUNNEL_TOKEN="
set "CLOUDFLARED_EXE="

REM Load CLOUDFLARE_TUNNEL_TOKEN from root .env (or runner\.env if present)
if exist "..\.env" call :load_env "..\.env"
if not defined CLOUDFLARE_TUNNEL_TOKEN if exist ".env" call :load_env ".env"

echo Starting Music Agent Local Windows Runner (http://127.0.0.1:8787)...
echo Close this window or right-click the System Tray icon to stop.
echo.

if not defined CLOUDFLARE_TUNNEL_TOKEN goto :no_token

call :find_cloudflared
if not defined CLOUDFLARED_EXE goto :missing_cloudflared

tasklist /FI "IMAGENAME eq cloudflared.exe" 2>nul | find /I "cloudflared.exe" >nul
if not errorlevel 1 goto :tunnel_already_running

echo Starting Cloudflare Tunnel using "%CLOUDFLARED_EXE%"...
start "Cloudflare Tunnel" /min "%CLOUDFLARED_EXE%" tunnel run --token "%CLOUDFLARE_TUNNEL_TOKEN%"
timeout /t 2 /nobreak >nul
tasklist /FI "IMAGENAME eq cloudflared.exe" 2>nul | find /I "cloudflared.exe" >nul
if errorlevel 1 (
    echo [WARNING] cloudflared.exe exited right after starting!
    echo           Test it manually to see the error:
    echo           "%CLOUDFLARED_EXE%" tunnel run --token YOUR_TOKEN
    echo.
) else (
    echo Cloudflare Tunnel started successfully.
    echo.
)
goto :start_python

:tunnel_already_running
echo Cloudflare Tunnel (cloudflared.exe) is already running.
echo.
goto :start_python

:missing_cloudflared
echo [WARNING] CLOUDFLARE_TUNNEL_TOKEN is set in .env, but cloudflared.exe was not found!
echo           Local dev (http://localhost:5173) will work, but remote *.workers.dev users cannot connect.
echo           Install it with: winget install Cloudflare.cloudflared
echo.
goto :start_python

:no_token
echo INFO: CLOUDFLARE_TUNNEL_TOKEN not set in .env - starting local runner only.
echo.

:start_python
where python >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python was not found in PATH. Install Python 3 and retry.
    pause
    exit /b 1
)

python server.py
pause
goto :eof

:find_cloudflared
for /f "delims=" %%F in ('where cloudflared 2^>nul') do (
    if not defined CLOUDFLARED_EXE set "CLOUDFLARED_EXE=%%F"
)
if not defined CLOUDFLARED_EXE if exist "C:\Program Files (x86)\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=C:\Program Files (x86)\cloudflared\cloudflared.exe"
if not defined CLOUDFLARED_EXE if exist "C:\Program Files\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=C:\Program Files\cloudflared\cloudflared.exe"
if not defined CLOUDFLARED_EXE if exist "%USERPROFILE%\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=%USERPROFILE%\cloudflared\cloudflared.exe"
goto :eof

:load_env
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~1") do (
    if /i "%%~A"=="CLOUDFLARE_TUNNEL_TOKEN" call :set_token "%%~B"
)
goto :eof

:set_token
set "CLOUDFLARE_TUNNEL_TOKEN=%~1"
goto :eof
