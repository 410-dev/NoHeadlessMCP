# Gateway: sharing browsers over a Tailscale tailnet

```
browser machine (macOS)                                   other tailnet machines
┌──────────────────────────────────────────┐
│ Chrome/Firefox ─ extension ─ native host ─┼─TCP link──┐
│                         (dials out, link token)       │
│ ┌──────── Docker: noheadless-gateway ─────────────┐   │
│ │ :7334 link listener (published on 127.0.0.1)  ◀─┘   │
│ │ :7333 HTTP API (published on the Tailscale IP)  ◀───┼── agents / scripts (API key)
│ └─────────────────────────────────────────────────┘
└──────────────────────────────────────────┘
```

**Why a reverse link?** A container on Docker Desktop (macOS) can't connect to the host's Unix sockets. So each native host dials *out* to the gateway's link port and authenticates with a **link token**. The gateway then multiplexes remote sessions over that link.

## Start

```bash
./scripts/gateway-up.sh
```

The script does the following:

1. Writes `TS_IP=<tailscale ip -4>` to `.env` and runs `docker compose up -d --build`.
2. Binds the API port **only on the Tailscale IP** (`TS_IP:7333`). The link port is bound only on `127.0.0.1:7334`.
3. Runs `nohead link set tcp://127.0.0.1:7334 <link-token>` (saved in `~/.nohead/gateway.json`). It then reloads the extensions so the native hosts link.
4. On the first run, creates an API key named `default` and prints it once.

Check: `curl http://<machine>.<tailnet>.ts.net:7333/health` should return `{"ok":true,"browsers":["chrome","firefox"]}`.

## Admin web UI

Open `http://<machine>.<tailnet>.ts.net:7333/admin/` and sign in with an **admin** key. `scripts/gateway-up.sh` creates one named `admin` on the first run. The UI has five pages:

* **Overview**: linked browsers and machines, key count, active MCP sessions, the current TTL.
* **Settings**: the policy of each linked browser machine, saved to that machine's `~/.nohead/config.json`. It covers:
  * tab TTL: idle, orphaned, per-session limit, max lifetime
  * user-tab access, `evaluate`, closing tabs when a session ends, the audit log
  * domain allow and block lists
  * the download folder and limits, and blocked file extensions
* **Agent tabs**: every agent-owned tab with its session, last use and expiry, plus keep/unkeep, close and "sweep now".
* **API keys**: create a key (optionally Chrome-only or Firefox-only, or admin). The key is shown once. You can also revoke keys. The last admin key and the key you're signed in with can't be revoked.
* **Access log**: the latest 200 requests, including rejected ones.

The admin API behind the UI is `/admin/api/{whoami,overview,keys,hosts/:host/policy,tabs,tabs/close,tabs/keep,sweep,access}`. It requires an admin key; any other key gets `403`. Normal keys can't call `host.setPolicy` or `admin.*` over RPC either.

MCP sessions idle for more than `NOHEAD_MCP_IDLE_MINUTES` (default 60) are closed. Their tabs become orphaned, and the tab TTL then cleans them up.

## API keys

```bash
docker exec noheadless-gateway node /app/nohead.mjs gateway keys add laptop               # prints nhk_... once
docker exec noheadless-gateway node /app/nohead.mjs gateway keys add ci --browsers chrome  # restrict to Chrome
docker exec noheadless-gateway node /app/nohead.mjs gateway keys add ops --admin            # admin UI access
docker exec noheadless-gateway node /app/nohead.mjs gateway keys list
docker exec noheadless-gateway node /app/nohead.mjs gateway keys revoke laptop
```

* Keys are stored as SHA-256 hashes in the `nohead-data` volume (`/data/keys.json`). Revocation takes effect immediately.
* For simple setups, pass `NOHEAD_API_KEYS=name:key,name2:key2` as environment variables.
* Send the key as `Authorization: Bearer nhk_...` or `X-API-Key: nhk_...`.
* Each request is logged to `/data/access.log`.
* Sessions are namespaced per key (`<key>/mcp-xxxx`, `<key>/<session>`). One key's sessions can't touch another key's tabs.
* `dev.reload` and `session.set` are blocked through the gateway.
* The browser machine's `~/.nohead/config.json` policy still applies to remote calls. That covers user tabs, `evaluate`, domains and downloads.

## Using it from another machine

**MCP (Streamable HTTP)**, for example Claude Code on another tailnet machine:

```bash
claude mcp add --transport http noheadless http://m1max.<tailnet>.ts.net:7333/mcp --header "Authorization: Bearer nhk_..."
# pin a browser: .../mcp?browser=firefox   (or header X-Nohead-Browser: firefox)
```

**Stdio MCP, CLI, and SDKs through the gateway.** Set two environment variables and everything uses the gateway:

```bash
export NOHEAD_URL=http://m1max.<tailnet>.ts.net:7333 NOHEAD_API_KEY=nhk_...
nohead status
nohead open https://example.com && nohead snapshot
nohead mcp            # stdio MCP server backed by the remote gateway
```

```python
from nohead import NoHead          # packages/sdk-python (no dependencies)
with NoHead(url="http://m1max.<tailnet>.ts.net:7333", api_key="nhk_...", browser="chrome", session="job1") as nh:
    nh.open("https://example.com"); print(nh.content()["markdown"])
```

**Raw JSON-RPC over HTTP:**

```bash
curl -s http://m1max.<tailnet>.ts.net:7333/v1/rpc -H "Authorization: Bearer nhk_..." \
  -H "X-Nohead-Session: job1" -H "X-Nohead-Browser: chrome" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tabs.open","params":{"url":"https://example.com"}}'
```

`X-Nohead-Session` names a persistent session: the same name reuses the same tabs across requests.

## Endpoints

| path | auth | |
|---|---|---|
| `GET /health` | none | version and linked browsers |
| `GET /v1/browsers` | key | linked browsers visible to this key |
| `POST /v1/rpc` | key | a single JSON-RPC call (see `docs/API.md`) |
| `POST/GET/DELETE /mcp` | key | MCP Streamable HTTP |

## Operations

* **Downloads** (`download_media`) land on the **browser machine**, in the `downloadDir` from its `~/.nohead/config.json`.
* **Restarting the container.** Native hosts relink automatically (with backoff up to 60 s). Restarting the browser or reloading the extension also relinks.
* **Turning it off** on the browser machine: `nohead link off`, then `docker compose down`.
* **Other environments.** On a Linux browser machine you can run the gateway without Docker: `nohead gateway --host <tailscale-ip>`. As an alternative to binding the Tailscale IP, you can put a Tailscale sidecar container in front of it.
