#!/bin/sh
# Build & start the gateway container bound to this machine's Tailscale IP, link local browsers to it,
# and (first run) create an API key.
set -e
cd "$(dirname "$0")/.."
TS_IP=$(tailscale ip -4 2>/dev/null | head -1)
[ -n "$TS_IP" ] || { echo "tailscale IP not found (is Tailscale up?)"; exit 1; }
grep -q "^TS_IP=" .env 2>/dev/null && sed -i '' "s/^TS_IP=.*/TS_IP=$TS_IP/" .env || echo "TS_IP=$TS_IP" >> .env
docker compose up -d --build
for i in 1 2 3 4 5 6 7 8 9 10; do docker exec noheadless-gateway node -e "fetch('http://127.0.0.1:7333/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" && break; sleep 1; done
TOKEN=$(docker exec noheadless-gateway node /app/nohead.mjs gateway link-token)
node packages/host/dist/nohead.mjs link set tcp://127.0.0.1:${NOHEAD_LINK_PORT:-7334} "$TOKEN" >/dev/null
for b in chrome firefox; do node packages/host/dist/nohead.mjs reload-extension --browser $b >/dev/null 2>&1 || true; done
KEYS=$(docker exec noheadless-gateway node /app/nohead.mjs gateway keys list)
if [ "$KEYS" = "[]" ]; then
  echo "Creating first API key 'default':"
  docker exec noheadless-gateway node /app/nohead.mjs gateway keys add default
fi
if ! echo "$KEYS" | grep -q '"admin": true'; then
  echo "Creating admin key 'admin' (for the web UI at /admin):"
  docker exec noheadless-gateway node /app/nohead.mjs gateway keys add admin --admin
fi
DNS=$(tailscale status --self --json 2>/dev/null | python3 -c "import json,sys;print(json.load(sys.stdin)['Self']['DNSName'].rstrip('.'))" 2>/dev/null || echo "$TS_IP")
echo "Gateway: http://$DNS:${NOHEAD_PORT:-7333}  (admin UI: /admin, MCP: /mcp, RPC: /v1/rpc, health: /health)"
