@echo off
rem Start the MomoBit Feishu bridge (hidden window).
rem Safe to double-click repeatedly: if it is already running, it only tells you so.
rem NOTE: keep this file pure ASCII - cmd.exe reads .cmd in the OEM codepage,
rem so UTF-8 Chinese comments break parsing (see README).
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

netstat -ano | findstr ":47653" | findstr LISTENING >nul 2>&1
if not errorlevel 1 goto already

start "" wscript.exe "%~dp0bridge_service.vbs"
timeout /t 4 >nul

netstat -ano | findstr ":47653" | findstr LISTENING >nul 2>&1
if not errorlevel 1 goto started
echo [FAILED] bridge did not start, see .cache\bridge.log
goto finish

:already
echo [ALREADY RUNNING] nothing to do
goto finish

:started
echo [STARTED] MomoBit bridge is running in background (no window)

:finish
echo log: %~dp0.cache\bridge.log
timeout /t 3 >nul
