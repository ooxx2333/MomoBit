@echo off
rem Start the Feishu <-> DSH Agent bridge (long connection). Close this window to stop.
rem Run it only when you need it - nothing runs in the background.
rem NOTE: use the system Python, never a venv inside this workspace (see README, Low integrity).
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "PY=C:\Python314\python.exe"
set "PYTHONIOENCODING=utf-8"
set "PYTHONUTF8=1"
cd /d "%~dp0"
"%PY%" "%~dp0bridge.py" %*
set "RC=%errorlevel%"
echo.
echo [bridge stopped] exit=%RC%
pause
