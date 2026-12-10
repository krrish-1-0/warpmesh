@echo off
setlocal
cd /d "%~dp0"

if not exist "signaling-server\node_modules" goto install_deps
if not exist "client\node_modules" goto install_deps
goto launch

:install_deps
echo [WarpMesh] Installing dependencies...
call npm run install:all
if errorlevel 1 (
  echo [WarpMesh] Dependency installation failed.
  pause
  exit /b 1
)

:launch
node scripts\dev-launcher.mjs
endlocal
