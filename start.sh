#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ ! -d "signaling-server/node_modules" ] || [ ! -d "client/node_modules" ]; then
  echo "[WarpMesh] Installing dependencies..."
  npm run install:all
fi

exec node scripts/dev-launcher.mjs
