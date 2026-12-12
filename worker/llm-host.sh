#!/usr/bin/env bash
# One command for the model machine: starts Ollama (if needed), LiteLLM and the Cloudflare tunnel.
# Usage: ./llm-host.sh      Ctrl+C stops LiteLLM and the tunnel.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${LITELLM_PORT:-4000}"
CFG="${LITELLM_CONFIG:-$HOME/litellm.yaml}"
BIN="${LITELLM_BIN:-$HOME/konshupy/bin/litellm}"
KEYFILE="$HOME/.config/gymcare/litellm.key"
LOG="$HOME/.cache/gymcare-litellm.log"
TLOG="$HOME/.cache/gymcare-tunnel.log"
WLOG="$HOME/.cache/gymcare-wrangler.log"

# ---------- looks ----------
if [ -t 1 ]; then B=$'\e[1m'; D=$'\e[2m'; G=$'\e[32m'; R=$'\e[31m'; C=$'\e[36m'; Y=$'\e[33m'; N=$'\e[0m'; else B= D= G= R= C= Y= N=; fi
line() { printf '%s  %s%s\n' "$D" "────────────────────────────────────────────────────" "$N"; }
step() { printf '  %s…%s %s' "$Y" "$N" "$1"; }
ok()   { printf '\r\e[K  %s✔%s %-10s %s%s%s\n' "$G" "$N" "$1" "$D" "$2" "$N"; }
die()  { printf '\r\e[K  %s✘ %s%s\n' "$R" "$1" "$N"; [ -n "${2:-}" ] && [ -f "$2" ] && tail -15 "$2" | sed 's/^/    /'; exit 1; }
alive() { curl -fs -m 2 "http://127.0.0.1:$PORT/health/liveliness" >/dev/null; }

printf '\n  %s%sGymCare%s %s· model host%s\n' "$B" "$C" "$N" "$D" "$N"
line

# ---------- checks ----------
mkdir -p "$HOME/.cache"
[ -x "$BIN" ] || BIN=$(command -v litellm) || die "litellm not found"
[ -f "$CFG" ] || die "missing config: $CFG"
for c in cloudflared npx curl openssl; do command -v "$c" >/dev/null || die "$c is not installed"; done
alive && die "Port $PORT is already in use. Stop the old LiteLLM (Ctrl+C) and try again."

step "Ollama"
if command -v systemctl >/dev/null; then systemctl is-active --quiet ollama || systemctl start ollama >/dev/null 2>&1 || true; fi
curl -fs -m 3 "${OLLAMA_URL:-http://127.0.0.1:11434}/api/version" >/dev/null || die "Ollama is not answering"
ok "Ollama" "running"

# The key is created once, sent to the Worker, then reused on every start
if [ ! -s "$KEYFILE" ]; then
  step "Creating a key and saving it to the Worker"
  key="sk-$(openssl rand -hex 32)"
  printf %s "$key" | npx wrangler secret put LITELLM_API_KEY >"$WLOG" 2>&1 || die "could not save the key to the Worker" "$WLOG"
  mkdir -p "$(dirname "$KEYFILE")"
  (umask 077; printf %s "$key" > "$KEYFILE")
  ok "Key" "created"
fi

llm= tun= watch=
cleanup() {
  trap - EXIT INT TERM
  kill $llm $tun $watch 2>/dev/null || true
  printf '\n  %sStopped.%s\n\n' "$D" "$N"
}
trap cleanup EXIT
trap 'exit 0' INT TERM

step "LiteLLM"
LITELLM_MASTER_KEY=$(cat "$KEYFILE") "$BIN" --config "$CFG" --host 127.0.0.1 --port "$PORT" >"$LOG" 2>&1 &
llm=$!
for _ in $(seq 1 90); do
  kill -0 $llm 2>/dev/null || die "LiteLLM stopped" "$LOG"
  alive && break
  sleep 1
done
alive || die "LiteLLM did not start" "$LOG"
ok "LiteLLM" "port $PORT"

step "Tunnel"
cloudflared tunnel --url "http://127.0.0.1:$PORT" >"$TLOG" 2>&1 &
tun=$!
url=""
for _ in $(seq 1 60); do
  url=$(grep -oE 'https://[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com' "$TLOG" | head -1 || true)
  [ -n "$url" ] && break
  kill -0 $tun 2>/dev/null || die "cloudflared stopped" "$TLOG"
  sleep 1
done
[ -n "$url" ] || die "no tunnel address found" "$TLOG"
ok "Tunnel" "connected"

step "Worker"
npx wrangler kv key put --binding CONFIG --remote litellm_url "$url" >"$WLOG" 2>&1 || die "could not send the address to the Worker" "$WLOG"
ok "Worker" "address updated (live in about 1 minute)"

line
printf '  %sPublic URL%s  %s%s%s\n' "$B" "$N" "$C" "$url" "$N"
printf '  %sLogs%s        %s%s%s\n' "$B" "$N" "$D" "$LOG" "$N"
line
printf '  %sCtrl+C to stop. Chat requests appear below.%s\n\n' "$D" "$N"

( tail -n0 -F "$LOG" 2>/dev/null | grep --line-buffered 'POST /v1/chat/completions' | while read -r l; do
    if [[ $l == *" 200"* ]]; then mark="${G}●${N} reply sent"; else mark="${R}●${N} request failed (see log)"; fi
    printf '  %s%s%s  %s\n' "$D" "$(date +%H:%M:%S)" "$N" "$mark"
  done ) &
watch=$!

# stop everything if either service dies
while kill -0 $llm 2>/dev/null && kill -0 $tun 2>/dev/null; do sleep 2; done
die "A service stopped unexpectedly" "$LOG"
