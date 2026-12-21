@echo off
title NEXUS AGENT DEV
cd /d D:\nexus
echo ========================================================
echo   NEXUS AGENT - Starting Desktop Dev Server
echo   source: D:\nexus  (electron-vite watches src/ and auto-restarts)
echo ========================================================
echo.
call "D:\nodejs\npm.cmd" run dev
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [ERROR] Dev server exited with code %ERRORLEVEL%
)
pause
