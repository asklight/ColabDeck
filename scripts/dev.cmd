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

echo [ColabDeck] Building shared contracts...
call pnpm --filter @colab-deck/shared build

echo [ColabDeck] Starting backend watch server and Vite dev server...
start "ColabDeck Server" cmd /k "pnpm dev:server"
start "ColabDeck Web" cmd /k "pnpm dev:web"
start "" "http://127.0.0.1:5173"
