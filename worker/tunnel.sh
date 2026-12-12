#!/usr/bin/env bash
# Starts a quick Cloudflare tunnel to LiteLLM and publishes its (random) URL to Workers KV, so no redeploy is needed.
# Usage: ./tunnel.sh      (LiteLLM must already be running on 127.0.0.1:4000)
set -euo pipefail
cd "$(dirname "$0")"
PORT="${LITELLM_PORT:-4000}"

if ! grep -q 'binding = "CONFIG"' wrangler.toml; then
  echo "Creating KV namespace CONFIG..."
  out=$(npx wrangler kv namespace create CONFIG 2>&1) || { echo "$out"; exit 1; }
  id=$(echo "$out" | grep -oE '[0-9a-f]{32}' | head -1)
  [ -n "$id" ] || { echo "$out"; echo "could not read the namespace id"; exit 1; }
  printf '\n[[kv_namespaces]]\nbinding = "CONFIG"\nid = "%s"\n' "$id" >> wrangler.toml
  echo "KV added to wrangler.toml. Run 'npx wrangler deploy' once to bind it, then re-run ./tunnel.sh"
  exit 0
fi

log=$(mktemp)
cloudflared tunnel --url "http://127.0.0.1:$PORT" >"$log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null; rm -f "$log"' EXIT INT TERM

url=""
for _ in $(seq 1 60); do
  url=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$log" | head -1 || true)
  [ -n "$url" ] && break
  sleep 1
done
[ -n "$url" ] || { echo "no tunnel URL found:"; cat "$log"; exit 1; }

npx wrangler kv key put --binding CONFIG --remote litellm_url "$url"
echo "Tunnel live: $url (Worker picks it up within ~1 minute). Ctrl+C stops the tunnel."
wait $pid
