@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "node_modules\vite\bin\vite.js" (
  echo Dependencies missing. Run npm install in the project folder first.
  pause
  exit /b 1
)
call npm.cmd run dev -- --open
if errorlevel 1 pause
