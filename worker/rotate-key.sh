#!/usr/bin/env bash
# Rotates the LiteLLM master key: new random key into ~/litellm.yaml, same key into the Worker secret. The key is never printed.
set -euo pipefail
cd "$(dirname "$0")"
CFG="${LITELLM_CONFIG:-$HOME/litellm.yaml}"
grep -qE '^\s*master_key:' "$CFG" || { echo "no master_key line in $CFG"; exit 1; }
key="sk-$(openssl rand -hex 32)"
cp "$CFG" "$CFG.bak" && chmod 600 "$CFG.bak"
sed -i -E "s|^(\s*master_key:).*|\1 \"$key\"|" "$CFG"
printf %s "$key" | npx wrangler secret put LITELLM_API_KEY >/dev/null
echo "Rotated. Restart LiteLLM now (Ctrl+C, then start it again). Old key backed up in $CFG.bak: delete it when done."
