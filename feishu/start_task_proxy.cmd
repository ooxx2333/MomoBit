@echo off
rem Start a DEDICATED clash instance for task traffic only (mixed port 7893).
rem It reads .proxy\config.yaml (generated from your subscription) and does NOT touch
rem the Clash-for-Windows GUI instance on 7890, nor the system proxy.
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "CORE=D:\clash\resources\static\files\win\x64\clash-win64.exe"
set "DIR=%~dp0.proxy"
if not exist "%CORE%" (
  echo [error] clash core not found: %CORE%
  pause
  exit /b 1
)
if not exist "%DIR%\config.yaml" (
  echo [error] missing %DIR%\config.yaml
  pause
  exit /b 1
)
echo starting dedicated proxy on 127.0.0.1:7893 ...
echo (API: http://127.0.0.1:9099, close this window to stop)
"%CORE%" -d "%DIR%" -f "%DIR%\config.yaml"
echo.
echo [proxy stopped] exit=%errorlevel%
pause
