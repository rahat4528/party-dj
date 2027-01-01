@echo off
setlocal
title Party DJ
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed.
  echo Download and install the LTS version from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo.
    echo Could not install dependencies. Check your internet connection and try again.
    echo.
    pause
    exit /b 1
  )
)

if not exist ".env" (
  if exist ".env.example" (
    copy ".env.example" ".env" >nul
    echo Created .env from .env.example.
    echo Open .env in Notepad, set HOST_PIN and YOUTUBE_API_KEY, then run this file again.
    echo.
    notepad ".env"
    pause
    exit /b 0
  )
)

echo Starting Party DJ...
echo Close this window to stop the server.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000/host"
node server.js

echo.
echo Party DJ stopped.
pause
