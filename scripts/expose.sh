#!/bin/sh
# Expose the gateway's public listener (MCP + OAuth only, 127.0.0.1:7335) to the internet so hosted clients
# (Claude, ChatGPT, …) can connect with OAuth. The admin UI and /v1/rpc stay on the tailnet listener.
#
#   scripts/expose.sh status
#   scripts/expose.sh funnel on|off                 Tailscale Funnel  -> https://<machine>.<tailnet>.ts.net/mcp
#   scripts/expose.sh cloudflare setup <hostname>   create tunnel "noheadless" + DNS route (needs `cloudflared tunnel login`)
#   scripts/expose.sh cloudflare on|off             start/stop the cloudflared container
set -e
cd "$(dirname "$0")/.."
PORT=${NOHEAD_PUBLIC_HOST_PORT:-7335}
CF_NAME=${CF_TUNNEL_NAME:-noheadless}
touch .env && chmod 600 .env

env_get() { sed -n "s/^$1=//p" .env | tail -1; }
env_set() {
  if grep -q "^$1=" .env; then
    tmp=$(mktemp); awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="} $1==k{print k"="v; next} {print}' .env >"$tmp" && cat "$tmp" >.env && rm -f "$tmp"
  else echo "$1=$2" >>.env; fi
}
env_del() { tmp=$(mktemp); grep -v "^$1=" .env >"$tmp" || true; cat "$tmp" >.env; rm -f "$tmp"; }
url_add() {
  cur=$(env_get NOHEAD_PUBLIC_URLS)
  echo ",$cur," | grep -q ",$1," || env_set NOHEAD_PUBLIC_URLS "$(echo "$cur,$1" | sed 's/^,//')"
}
url_del() { env_set NOHEAD_PUBLIC_URLS "$(echo ",$(env_get NOHEAD_PUBLIC_URLS)," | sed "s#,$1,#,#; s/^,//; s/,$//")"; }
profiles() { # profiles add|del cloudflare
  cur=$(env_get COMPOSE_PROFILES)
  if [ "$1" = add ]; then echo ",$cur," | grep -q ",$2," || env_set COMPOSE_PROFILES "$(echo "$cur,$2" | sed 's/^,//')"
  else env_set COMPOSE_PROFILES "$(echo ",$cur," | sed "s/,$2,/,/; s/^,//; s/,$//")"; fi
}
ts_dns() { tailscale status --self --json | python3 -c "import json,sys;print(json.load(sys.stdin)['Self']['DNSName'].rstrip('.'))"; }
restart_gateway() { docker compose up -d >/dev/null; }

case "$1 $2" in
"funnel on")
  DNS=$(ts_dns)
  tailscale funnel --bg --https=443 "http://127.0.0.1:$PORT"
  url_add "https://$DNS"
  restart_gateway
  echo "Funnel on: https://$DNS/mcp"
  ;;
"funnel off")
  DNS=$(ts_dns)
  tailscale funnel --https=443 off || true
  url_del "https://$DNS"
  restart_gateway
  echo "Funnel off"
  ;;
"cloudflare setup")
  HOST=$3
  [ -n "$HOST" ] || { echo "usage: $0 cloudflare setup <hostname>"; exit 1; }
  [ -f "$HOME/.cloudflared/cert.pem" ] || cloudflared tunnel login
  cloudflared tunnel info "$CF_NAME" >/dev/null 2>&1 || cloudflared tunnel create "$CF_NAME"
  cloudflared tunnel route dns "$CF_NAME" "$HOST"
  env_set CLOUDFLARE_TUNNEL_TOKEN "$(cloudflared tunnel token "$CF_NAME")"
  env_set CLOUDFLARE_HOSTNAME "$HOST"
  url_add "https://$HOST"
  profiles add cloudflare
  restart_gateway
  echo "Cloudflare Tunnel on: https://$HOST/mcp"
  ;;
"cloudflare on")
  HOST=$(env_get CLOUDFLARE_HOSTNAME)
  [ -n "$(env_get CLOUDFLARE_TUNNEL_TOKEN)" ] || { echo "run: $0 cloudflare setup <hostname>"; exit 1; }
  url_add "https://$HOST"
  profiles add cloudflare
  restart_gateway
  echo "Cloudflare Tunnel on: https://$HOST/mcp"
  ;;
"cloudflare off")
  HOST=$(env_get CLOUDFLARE_HOSTNAME)
  docker compose --profile cloudflare stop cloudflared >/dev/null 2>&1 || true
  docker compose --profile cloudflare rm -f cloudflared >/dev/null 2>&1 || true
  [ -n "$HOST" ] && url_del "https://$HOST"
  profiles del cloudflare
  restart_gateway
  echo "Cloudflare Tunnel off (tunnel and DNS record are kept; 'cloudflare on' re-enables)"
  ;;
"status "*|" ")
  echo "public URLs: $(env_get NOHEAD_PUBLIC_URLS)"
  docker ps -a --filter name=noheadless --format '  {{.Names}}: {{.Status}}'
  echo "funnel:"; tailscale funnel status 2>&1 | sed 's/^/  /'
  for u in $(env_get NOHEAD_PUBLIC_URLS | tr ',' ' '); do
    printf '  %s/health -> ' "$u"; curl -s -m 10 -o /dev/null -w '%{http_code}\n' "$u/health" || echo fail
  done
  ;;
*)
  sed -n '2,9p' "$0"; exit 1 ;;
esac
