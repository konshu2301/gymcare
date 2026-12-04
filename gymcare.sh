#!/usr/bin/env bash
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

# Ensure MongoDB and Ollama services are active if available
if command -v systemctl >/dev/null 2>&1; then
  systemctl is-active --quiet mongod || systemctl start mongod 2>/dev/null || true
  systemctl is-active --quiet ollama || systemctl start ollama 2>/dev/null || true
fi

# Run GymCare with Electron
ELECTRON_BIN="$DIR/node_modules/electron/dist/electron"
if [ ! -x "$ELECTRON_BIN" ]; then
  ELECTRON_BIN="npx electron"
fi

exec "$ELECTRON_BIN" "$DIR/main.js" --no-sandbox "$@"
