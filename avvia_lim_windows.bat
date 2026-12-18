@echo off
title CastBoard
cd /d "%~dp0"
where node >nul 2>nul || (echo Installa Node.js da https://nodejs.org & pause & exit /b)
if not exist node_modules call npm install --no-audit --no-fund
start "CastBoard server" /min node server.js
timeout /t 3 /nobreak >nul
set FLAGS=--kiosk --autoplay-policy=no-user-gesture-required --no-first-run --disable-features=Translate --overscroll-history-navigation=0 --user-data-dir="%LOCALAPPDATA%\CastBoardKiosk"
set CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe
if exist "%CHROME%" (start "" "%CHROME%" %FLAGS% http://localhost:8080) else (start "" msedge %FLAGS% http://localhost:8080)
