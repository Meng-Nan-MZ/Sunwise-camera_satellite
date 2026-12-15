@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "node_modules\vite\bin\vite.js" (
  echo Dependencies missing. Run npm install in the project folder first.
  pause
  exit /b 1
)
rem Keep the default loopback address. Let Vite choose the next free port on a second launch.
node "node_modules\vite\bin\vite.js" --host 127.0.0.1 --port 5180 --no-strictPort --open
if errorlevel 1 pause
