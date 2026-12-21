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

## Public access with OAuth (Claude, ChatGPT, …)

Hosted clients such as Claude (claude.ai, Desktop, mobile) and ChatGPT connect from their own servers. They need a **public HTTPS URL** and **OAuth**; they can't send a static API key. For them the gateway has a second, **public listener** (container port `7335`, published on `127.0.0.1` only). It serves nothing but:

* `/mcp` (OAuth access tokens and API keys are both accepted)
* `/.well-known/oauth-protected-resource[/mcp]` and `/.well-known/oauth-authorization-server` (RFC 9728 / RFC 8414)
* `/oauth/register` (dynamic client registration, RFC 7591), `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`
* `/health` (returns only `{"ok":true}`)

The admin UI and `/v1/rpc` are **not** reachable there. They stay on the tailnet listener.

```
Claude / ChatGPT ──HTTPS──▶ Tailscale Funnel ─────┐
                 ──HTTPS──▶ Cloudflare Tunnel ────┼─▶ gateway :7335 (MCP + OAuth only)
                                                  │
tailnet agents ─────────HTTP (API key)─────────▶ gateway :7333 (MCP, RPC, admin UI)
```

### Turning it on

```bash
scripts/expose.sh funnel on                              # https://<machine>.<tailnet>.ts.net/mcp
scripts/expose.sh cloudflare setup browser-mcp.example.com   # tunnel "noheadless" + DNS record + cloudflared container
scripts/expose.sh status
scripts/expose.sh funnel off | cloudflare off | cloudflare on
```

* `funnel on` runs `tailscale funnel --bg --https=443 http://127.0.0.1:7335`. The tailnet needs Funnel enabled in its ACL policy.
* `cloudflare setup` needs `cloudflared tunnel login` once (it runs it if `~/.cloudflared/cert.pem` is missing). It creates the tunnel, adds the DNS record, and stores the **tunnel token** (not the account certificate) in `.env` as `CLOUDFLARE_TUNNEL_TOKEN`. The `cloudflared` compose service (profile `cloudflare`) then forwards every request to `http://gateway:7335`.
* Both write the public origins to `NOHEAD_PUBLIC_URLS` in `.env`. The gateway uses that list as the OAuth issuer for each hostname; requests for any other host get the first URL.

### Second factor (TOTP)

```bash
scripts/totp-setup.sh            # shows the secret (and a QR code if qrencode is installed) once, then asks for a code to activate
scripts/totp-setup.sh status
scripts/totp-setup.sh reset      # existing grants stay; new approvals are blocked until it's set up again
```

The secret lives in the gateway volume (`/data/totp.json`). The same commands are available as `nohead gateway totp status|setup|activate <code>|reset`.

### Authorizing a client

1. Add `https://<public host>/mcp` as a custom connector in the client.
2. The client registers itself and opens the gateway's **approval page**.
3. Pick the browser instances it may use. Unlabeled instances are preselected; labeled ones (e.g. `chrome:main`, your logged-in profile) must be ticked explicitly.
4. Type an **admin API key** and the **6-digit code from your authenticator app** (TOTP), then approve.

The client receives a 1-hour access token (`nho_…`) and a 30-day rotating refresh token (`nhr_…`). Tune with `NOHEAD_OAUTH_ACCESS_MINUTES` / `NOHEAD_OAUTH_REFRESH_DAYS`. A grant behaves like a non-admin API key that can only see the instances you picked. Its tabs live in their own session namespace (`oauth-<client>-xxxx/…`).

* **Two factors.** The approval needs both the admin key and a TOTP code.
  * Until TOTP is set up, new approvals are **blocked**. Set `NOHEAD_OAUTH_REQUIRE_TOTP=0` to allow the admin key alone.
  * Each code (30-second step) can approve only once.
  * A failed attempt doesn't say which factor was wrong.
  * This matters when the connector is registered in a shared workspace (e.g. a Claude Team organization): every member sees it and can start the OAuth flow, but only someone holding both factors can finish it. Each member's tokens are their own, so approving for yourself grants nothing to the others.
* PKCE (`S256`) is required. Redirect URIs must be `https`, `http` loopback, or a private-use scheme.
* Five wrong admin keys from one IP (or 30 in total) lock the approval page for 10 minutes.
* Grants and clients are listed, revoked and deleted on the admin UI's **OAuth** page, or with `docker exec noheadless-gateway node /app/nohead.mjs gateway oauth list | revoke <grant> | delete-client <client_id>`. They're stored hashed in `/data/oauth.json`.

### Client setup

| client | how |
|---|---|
| Claude (claude.ai, Desktop, mobile) | Settings → Connectors → *Add custom connector* → URL `https://<public host>/mcp`. Leave the OAuth client ID/secret empty (dynamic registration). |
| ChatGPT | Settings → Apps & Connectors → Advanced → turn on *Developer mode*. Create a connector with the URL `https://<public host>/mcp` and authentication *OAuth*. |
| Gemini CLI | `~/.gemini/settings.json`: `{"mcpServers":{"noheadless":{"httpUrl":"https://<public host>/mcp"}}}` (it discovers OAuth by itself). On the tailnet you can use `"httpUrl":"http://<machine>:7333/mcp","headers":{"Authorization":"Bearer nhk_..."}` instead. |
| Local LLM apps (LM Studio, Open WebUI, …) | Use a Streamable HTTP MCP entry with the URL `http://<machine>.<tailnet>.ts.net:7333/mcp` and header `Authorization: Bearer nhk_...`. Apps that only speak stdio can run `nohead mcp` with `NOHEAD_URL` / `NOHEAD_API_KEY` set. |

Test the whole flow (it opens no tabs): `NOHEAD_TOTP_SECRET=<base32> node tests/e2e/oauth.mjs https://<public host> chrome`.

## Endpoints

| path | auth | |
|---|---|---|
| `GET /health` | none | version and linked browsers |
| `GET /v1/browsers` | key | linked browsers visible to this key |
| `POST /v1/rpc` | key | a single JSON-RPC call (see `docs/API.md`) |
| `POST/GET/DELETE /mcp` | key or OAuth token | MCP Streamable HTTP |
| `/.well-known/oauth-*`, `/oauth/*` | none / OAuth | OAuth 2.1 server (also on the public listener) |

## Upstream MCP servers and path routes

The gateway can be the single front door of a machine that offers more than a browser. [Full Computer](https://github.com/410-dev/FullComputer) uses both features below.

**Upstream MCP servers** (`NOHEAD_UPSTREAMS` or `<data>/upstreams.json`): their tools are listed on `/mcp` next to the browser tools, and calls are forwarded with progress notifications. The gateway's own tools win on a name clash. An unreachable upstream offers no tools until it comes back.

```json
[{ "name": "computer", "url": "http://127.0.0.1:8765/mcp",
   "headers": { "Authorization": "Bearer @/var/lib/full-computer/vm-key", "X-NNUI-User": "full-computer" },
   "instructions": "Text appended to the server instructions." }]
```

A header value containing `@/path` is replaced by that file's contents, read on every connection.

**Path routes** (`NOHEAD_PROXIES` or `<data>/proxies.json`): HTTP and WebSocket requests under a prefix are forwarded to a local service, with the prefix removed.

```json
[{ "prefix": "/vm", "target": "http://127.0.0.1:8765", "auth": "upstream", "public": true },
 { "prefix": "/desktop", "target": "http://127.0.0.1:6080", "auth": "admin", "public": true,
   "index": "/vnc.html?autoconnect=1&resize=scale&path=desktop/websockify" }]
```

| field | meaning |
|---|---|
| `auth: "upstream"` | passed through unchanged; the service checks its own credentials |
| `auth: "admin"` | the gateway asks for an admin key (and the TOTP code when TOTP is set up) on `<prefix>/`, then sets an HttpOnly session cookie (`NOHEAD_PROXY_SESSION_HOURS`, default 12). The cookie and `Authorization` header are not forwarded. `<prefix>/__logout` signs out. |
| `public` | also served on the public listener |
| `index` | where `<prefix>/` redirects |

Reserved prefixes (`/mcp`, `/admin`, `/oauth`, `/v1`, `/health`, `/.well-known`) are ignored.

## Operations

* **Downloads** (`download_media`) land on the **browser machine**, in the `downloadDir` from its `~/.nohead/config.json`.
* **Restarting the container.** Native hosts relink automatically (with backoff up to 60 s). Restarting the browser or reloading the extension also relinks.
* **Turning it off** on the browser machine: `nohead link off`, then `docker compose down`.
* **Other environments.** On a Linux browser machine you can run the gateway without Docker: `nohead gateway --host <tailscale-ip>`. As an alternative to binding the Tailscale IP, you can put a Tailscale sidecar container in front of it.
