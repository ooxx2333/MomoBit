@echo off
rem One-click installer for the "close bridge" desktop shortcut.
rem After the shortcut appears on the desktop, this file can be deleted.
setlocal
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install_desktop_button.ps1" %*
if errorlevel 1 pause
exit /b
