@echo off
rem Install the desktop "close bridge" shortcut. Double-click this file once.
setlocal
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install_desktop_button.ps1" %*
if errorlevel 1 pause
exit /b
