@echo off
cd /d "%~dp0"
start "ClipGenius API" cmd /k "npm --workspace=server run dev"
timeout /t 3 >nul
start "ClipGenius Web" cmd /k "npm --workspace=client run dev"
echo Open http://localhost:5173
pause
