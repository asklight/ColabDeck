@echo off
setlocal enabledelayedexpansion

where node >nul 2>nul
if errorlevel 1 (
  echo [ColabDeck] Error: Node.js ^(^>=22, 24+ recommended^) was not found in PATH.
  echo Please install Node.js from https://nodejs.org/ and reopen your terminal.
  exit /b 1
)

where pnpm >nul 2>nul
if errorlevel 1 (
  echo [ColabDeck] Error: pnpm was not found in PATH.
  echo Enable Corepack ^(`corepack enable`^) or install pnpm ^(`npm install -g pnpm`^).
  exit /b 1
)

cd /d "%~dp0.."

if not exist "node_modules" (
  echo [ColabDeck] Installing dependencies...
  call pnpm install
)

if not exist "packages\web\dist\index.html" (
  echo [ColabDeck] Building packages...
  call pnpm build
) else if not exist "packages\server\dist\index.js" (
  echo [ColabDeck] Building packages...
  call pnpm build
)

if "%COLAB_DECK_PORT%"=="" set "COLAB_DECK_PORT=3845"

echo [ColabDeck] Starting server on http://127.0.0.1:%COLAB_DECK_PORT% ...
start "" "http://127.0.0.1:%COLAB_DECK_PORT%"
call pnpm start
