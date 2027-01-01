@echo off
setlocal EnableExtensions
title Party DJ
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js 22+ is not installed.
  echo Download and install Node.js 22 or newer from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%M in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%M"
if %NODE_MAJOR% LSS 22 (
  echo.
  echo Node.js %NODE_MAJOR% is too old. Party DJ needs Node.js 22 or newer.
  echo Download the latest LTS version from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\express\" goto :install_deps
if not exist "node_modules\helmet\" goto :install_deps
goto :check_env

:install_deps
echo Installing dependencies...
if exist "package-lock.json" (
  call npm ci
) else (
  call npm install
)
if errorlevel 1 (
  echo.
  echo Could not install dependencies. Check your internet connection and try again.
  echo.
  pause
  exit /b 1
)

:check_env
if not exist ".env" (
  if exist ".env.example" (
    copy ".env.example" ".env" >nul
    echo Created .env from .env.example.
    echo Set HOST_PIN ^(at least 4 characters^) and YOUTUBE_API_KEY, save, then run this file again.
    echo.
    notepad ".env"
    pause
    exit /b 0
  )
)

set "PORT=3000"
for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  if /i "%%A"=="PORT" if not "%%B"=="" set "PORT=%%B"
)
set "PORT=%PORT: =%"

echo Starting Party DJ on port %PORT%...
echo Close this window to stop the server.
echo.

start "" powershell -NoProfile -ExecutionPolicy Bypass -Command "$url='http://localhost:%PORT%/api/health'; for ($i=0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { Start-Process 'http://localhost:%PORT%/host'; break } } catch {}; Start-Sleep -Milliseconds 500 }"
node server.js

echo.
echo Party DJ stopped.
pause
