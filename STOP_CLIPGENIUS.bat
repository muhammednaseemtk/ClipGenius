@echo off
taskkill /FI "WINDOWTITLE eq ClipGenius API*" /F >nul 2>&1
taskkill /FI "WINDOWTITLE eq ClipGenius Web*" /F >nul 2>&1
echo Stopped.
pause
