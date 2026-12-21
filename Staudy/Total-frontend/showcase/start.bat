@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >/dev/null 2>nul
if errorlevel 1 (
  echo Node.js not found. Please install Node.js 20+ from https://nodejs.org/
  pause
  exit /b 1
)
start "" http://localhost:5180/
node server.mjs 5180
pause
