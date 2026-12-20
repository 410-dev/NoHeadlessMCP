# NoHeadlessMCP

Let agents (via MCP) and scripts (CLI / TypeScript / Python) read and control your **real, non-headless Chrome or Firefox** — with your actual profile, logins and cookies — instead of a separate headless browser.

```
Chrome / Firefox ── NoHeadless extension ──(native messaging)── nohead native-host ──(Unix socket JSON-RPC)── nohead mcp | nohead CLI | SDKs
```

* Works with the browser you already run. No `--remote-debugging-port`, no relaunch.
* Agents work in their **own tabs** (a dedicated window per session). They can't touch your tabs unless you grant one.
* Page reading: accessibility snapshot with element refs, Markdown (Readability), text, links, rendered/source HTML, screenshots.
* Actions: click, type, fill forms, keys, select, hover, scroll, wait. On Chrome, input is **trusted** (via `chrome.debugger`).
* **Viewport coordinates** for canvas/WebGL pages (3D tours such as Matterport, maps, games): `click`/`hover`/`drag`/`scroll` (wheel) at `x, y`, with screenshots in the same CSS-pixel scale.
* **Response bodies** (Chrome): `network_capture` + `network_body`, including XHR/fetch inside cross-origin iframes.
* Media: collect and filter images, video, audio, documents, archives, embeds and HLS/DASH manifests. Downloads use the **browser session**, so cookies and logins apply. **HLS and DASH streams are downloaded** (segments, AES-128, separate audio) and remuxed to `.mp4` with ffmpeg.
* **Profiles on demand**: a request for a profile (`chrome`, `chrome:main`) that has no window open starts a minimized window in it.
* Concurrent sessions with tab ownership, a policy file, and an audit log.

## Requirements

* Node.js ≥ 20 and pnpm
* Optional: ffmpeg (to remux downloaded HLS/DASH streams into one `.mp4`; tests use it to generate stream fixtures)
* Google Chrome ≥ 116 (or Chromium/Brave/Edge), and/or Firefox ≥ 128
* macOS or Linux (Windows: the manifest/registry install and profile launching are implemented but untested on a real machine)

## Install

```bash
pnpm install
pnpm build                      # builds packages/extension/dist/{chrome,firefox} and packages/host/dist/nohead.mjs
node packages/host/dist/nohead.mjs install     # registers the native messaging host for Chrome-family + Firefox
```

`install` writes the following:

* `~/.nohead/bin/nohead-host`, a wrapper that the browser launches
* the native messaging manifests (`dev.nohead.host.json`) for every Chrome-family browser found, and for Firefox
* `~/.nohead/config.json`, the policy file (see below)

Optionally put `nohead` on your PATH: `ln -s "$PWD/packages/host/dist/nohead.mjs" ~/.local/bin/nohead`.

### Load the extension: Chrome

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `packages/extension/dist/chrome`.

The extension ID is fixed (`amcdhkjfegbidmhhpdcclohboikacnim`) by the `key` in the manifest, so it matches the installed host manifest. Tip: use a separate Chrome profile for agents.

After rebuilding, run `nohead reload-extension --browser chrome`. There's no need to touch the browser.

### Load the extension: Firefox

Release Firefox only installs **signed** extensions permanently. You have three options:

* **Development**: `pnpm --filter @nohead/extension firefox` runs `web-ext run`. It opens Firefox with a dev profile (`.web-ext-profile/`) and loads the extension temporarily.
* **Any profile, temporary**: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and pick `packages/extension/dist/firefox/manifest.json`. It's removed when Firefox restarts.
* **Permanent in your main profile**: sign it as an unlisted add-on on AMO. Run `npx web-ext sign --channel unlisted --source-dir packages/extension/dist/firefox --api-key $WEB_EXT_API_KEY --api-secret $WEB_EXT_API_SECRET`, then install the resulting `.xpi`.

Check the connection:

```bash
nohead status
# chrome   pid 65781  ext 0.1.0  ~/.nohead/sock/chrome-65781.sock
# firefox  pid 66022  ext 0.1.0  ~/.nohead/sock/firefox-66022.sock
```

## Use with an MCP client

Claude Code:

```bash
claude mcp add noheadless -- node /path/to/NoHeadlessMCP/packages/host/dist/nohead.mjs mcp
# or pin a browser:  ... nohead.mjs mcp --browser firefox
```

Generic `mcpServers` config:

```json
{ "mcpServers": { "noheadless": { "command": "node", "args": ["/path/to/packages/host/dist/nohead.mjs", "mcp"] } } }
```

Remote agents (for example over Tailscale) can use Streamable HTTP with a bearer token:

```bash
nohead mcp --http --token "$(openssl rand -hex 24)" --host 100.x.y.z --port 7333   # endpoint: http://100.x.y.z:7333/mcp
```

Each HTTP MCP session gets its own browser session, with its own window and tabs.

* **OAuth grants** share one persistent browser session per grant. Some hosted clients, such as ChatGPT, open a new MCP session for every tool call; without this, each call would lose the tabs the previous call opened.
* **API-key clients** can pin a session in the same way with an `X-Nohead-Session: name` header or `?session=name`.

### Tools

| Area | Tools |
|---|---|
| Browsers | `browsers_list`, `browser_select` |
| Tabs | `tabs_list`, `tab_open` (`ttl_minutes`, `keep`), `tab_close`, `tab_focus`, `tab_claim`, `tab_keep`, `tabs_cleanup` |
| Navigation | `navigate`, `back`, `forward`, `reload`, `wait_for` |
| Read | `snapshot`, `get_content` (markdown/text/links), `get_html` (rendered/source, strip, shadow DOM, iframes, save_to), `screenshot` (viewport/element/full page; CSS-pixel scale, png/jpeg) |
| Act | `click` (ref/selector or `x,y`), `drag`, `hover`, `scroll` (or wheel at `x,y`), `type`, `fill_form`, `press_key`, `select_option`, `wait_for` (incl. `ms`) |
| Network | `network_log`, `network_capture`, `network_body` (Chrome) |
| Debug | `console_logs`, `evaluate` (off by default) |
| Media | `list_media`, `download_media` |

A typical agent loop: `tab_open`, then `snapshot` (to get `[ref=e12]`), then `click`/`type` with that ref, then `snapshot` again. Page content comes back wrapped in `<untrusted-page-content>`.

### Canvas / 3D pages (Matterport, maps, games)

These pages draw into a `<canvas>`, so a snapshot has nothing to click. Work from screenshots instead:

* `screenshot` returns the viewport at **CSS-pixel scale** by default (plus a line like `viewport 1280x757 CSS px … = click coordinates`), so a point you see in the image is the `x, y` you pass to the action tools. Use `format: "jpeg"` to keep images small; `scale: "device"` gives the full Retina resolution.
* `click {x, y}` (also `button`, `double`), `hover {x, y}`, `drag {x, y, to_x, to_y, steps, duration_ms}`, `scroll {x, y, dy}` (mouse wheel at that point).
* On Chrome these are trusted CDP mouse events, so they also reach cross-origin iframes (an embedded Matterport showcase). Firefox dispatches synthetic pointer/mouse/wheel events in the top document.
* `wait_for {ms}` waits for camera moves and animations.
* The result names the element under the point and returns the viewport size; points outside the viewport are refused.

Matterport, for example: click a floor marker to walk there, `drag` left/right to look around, wheel to zoom, `press_key ArrowUp` to step forward.

### Response bodies (Chrome)

`network_capture {enable: true}` starts recording the tab's requests through the DevTools protocol (also inside out-of-process iframes). Only requests made after that are captured, so enable it and then navigate/reload, or open the tab with `tab_open {url, capture_network: true}`. While it runs, `network_log` entries carry a `request_id`. `network_body {request_id | url_regex, type, mime}` returns the body: text inline (as untrusted data), images as images, other binary as base64 or into `save_to`. `include_request` adds request headers and the POST body. Firefox reports `unsupported`.

## Several profiles / browsers: labels

Each extension instance can carry a **label**, e.g. to use your logged-in main Chrome profile for some jobs and a separate dev profile for everything else:

```bash
nohead status                                  # chrome  pid 4142 … / chrome:main  pid 4649 …
nohead label main --host-pid 4649              # label the instance served by that native host
```

* Select a labeled instance with `chrome:main` in any of these places:
  * `--browser chrome:main`
  * the `X-Nohead-Browser` header
  * `?browser=chrome:main` on `/mcp`
  * `NoHead(browser="chrome:main")`
* Agents can switch at runtime: `browsers_list` returns an `id` for each instance (`chrome`, `chrome:main`, `firefox`), and `browser_select {browser: "chrome:main"}` switches to it. OAuth clients only see and select the instances granted at approval.
* A bare `chrome` only ever selects an **unlabeled** instance. It never falls back to a labeled one, so tests and generic agents can't wander into your main profile.
* Labels are stored per profile and survive restarts.

**Notes for real profiles:**

* **Tab groups.** Chrome saves tab groups to the bookmarks bar ("saved tab groups"), so agent tab groups are **off by default** (`tabGroups: false`).
* **Minimized windows.** Pass `tab_open {window_state: "minimized"}` to open the agent's window minimized, so it stays out of your way. Pages still load and can be read, and Chrome screenshots still work through CDP.
* **Keep a window open (macOS).** Chrome unloads a profile shortly after its **last window closes**, which disconnects that profile's extension. Keep at least one window of each profile you use open; a minimized one is fine.
* **"Ask where to save".** If the profile has this setting on, the browser download path can't run unattended. NoHeadless detects the prompt, cancels it and returns an error; use `method: "fetch"` for such profiles.

## Profiles on demand

The extension only runs while its profile is loaded, and macOS unloads a Chrome profile when its last window closes. When a request names an instance (`--browser chrome:main`, `browser_select`, `X-Nohead-Browser`, or the default `chrome`) that isn't connected, NoHeadless opens a window in that profile and waits for its extension (usually about a second):

* The window shows a small NoHeadless page and **minimizes itself**; it keeps the profile loaded.
* It works for local clients (CLI, SDKs, `nohead mcp`) and through the gateway (the gateway asks any linked native host on that machine to open it).
* `browsers_list` lists such profiles with `online: false, launchable: true`.
* macOS, Linux and Windows: the browser is started as `--profile-directory=<dir>` (`open -na <App>` on macOS, the browser executable elsewhere). Chrome, Chromium, Edge, Brave and Vivaldi are recognized; custom `--user-data-dir` setups are kept.
* Turn it off with `"autoLaunchProfiles": false` (or `NOHEAD_AUTO_LAUNCH=0` for one client).

Which profile directory belongs to which instance is learned automatically: when an extension connects, its native host writes a nonce into the extension's storage and finds it under the browser's user data dir. Other profiles that have the extension installed are found at the same time (their label is read from storage). This needs read access to the user data dir. On macOS that folder is usually off-limits to other programs, so map the profiles once by hand. The directory name is the last part of "Profile Path" in `chrome://version`:

```bash
nohead profile                                  # known profiles: id, directory, online/offline, source
nohead profile set chrome "NoHeadless Dev"      # unlabeled instance
nohead profile set chrome:main Default
nohead profile launch chrome:main               # open it now
```

The map lives in `~/.nohead/config.json` (`profileDirs`); discovered profiles go to `~/.nohead/profiles.json`. Firefox profiles aren't launched; an extension loaded with `web-ext` is temporary anyway.

## Tab lifetime (TTL)

Agent tabs don't pile up:

* **Idle TTL.** A tab is closed after 30 minutes without agent calls. The clock restarts when an agent uses the tab or the user activates it.
* **Orphaned tabs.** Tabs whose session ended are closed after 5 minutes.
* **Per-session limit.** Each session keeps at most 30 tabs. Above that, the least recently used tab is evicted (`tab_open` reports these as `evicted`).
* **Tab info.** `tabs_list` shows `expires_at` for each tab.
* **Exemptions.** `tab_open {keep:true}` or `tab_keep` exempts a tab, and `ttl_minutes` overrides its TTL.
* **Errors.** Calls on an expired tab fail with `tab N expired (TTL: …)`.
* **Manual cleanup.** `tabs_cleanup` closes this session's tabs now.

Ownership and TTL state persist across extension reloads. Tune the values in `tabTtl` (config) or in the gateway admin UI.

## Share over Tailscale (gateway, Docker)

`./scripts/gateway-up.sh` starts a `noheadless-gateway` container.

* It exposes MCP (`/mcp`) and JSON-RPC (`/v1/rpc`) on this machine's **Tailscale IP only**, with **API-key auth**.
* Native hosts link into it over a loopback-only port.
* Remote agents use `claude mcp add --transport http noheadless http://<machine>.<tailnet>.ts.net:7333/mcp --header "Authorization: Bearer nhk_..."`.
* Scripts can set `NOHEAD_URL` and `NOHEAD_API_KEY` to use the gateway.

The gateway also serves an **admin web UI** at `/admin` (admin API key). It has five pages:

* an overview of linked browsers
* a policy and TTL editor, which writes the browser machine's config
* the agent tabs, with their expiry and keep/close actions
* API key management (create, restrict to a browser, admin, revoke)
* the access log

See [docs/GATEWAY.md](docs/GATEWAY.md).

### Public URL with OAuth (Claude, ChatGPT, Gemini)

`scripts/expose.sh funnel on` (Tailscale Funnel) and/or `scripts/expose.sh cloudflare setup <hostname>` (Cloudflare Tunnel) publish a **separate, MCP-and-OAuth-only listener**. The admin UI and RPC stay on the tailnet.

Hosted clients add `https://<host>/mcp` as a custom connector. They register themselves through OAuth 2.1: dynamic registration, then PKCE. You approve each client on the gateway's page with an **admin key plus a TOTP code** (`scripts/totp-setup.sh`), and choose which browser instances it may use. See [docs/GATEWAY.md](docs/GATEWAY.md#public-access-with-oauth-claude-chatgpt-).

## CLI

```bash
nohead open https://news.ycombinator.com
nohead snapshot
nohead click e12
nohead type e5 "hello" --submit
nohead content --format markdown
nohead html --source -o page.html
nohead screenshot --full -o page.png
nohead media --kind image --min-width 800 --ext jpg,webp
nohead media --kind stream --json                         # HLS/DASH manifests
nohead media --kind image --json | nohead media download --from - -o hn-images
nohead media download https://example.com/master.m3u8 --quality 720   # HLS/DASH -> .mp4
nohead click --x 640 --y 400                              # viewport coordinates (canvas / WebGL)
nohead drag 900 400 400 400 --duration 600                # rotate a 3D view
nohead wheel 640 400 --dy -300                            # mouse wheel at a point
nohead screenshot --css --jpeg -o view.jpg                # CSS-pixel scale = click coordinates
nohead capture on && nohead reload && nohead body --regex "api/graph" -o body.json   # (Chrome)
nohead profile                                            # profiles opened on demand
nohead call page.snapshot '{"selector":"main"}'           # raw JSON-RPC
```

Global flags: `--browser chrome|firefox`, `--session NAME` (default `cli`; the session keeps its tabs across invocations), `--tab ID`, `--json`.

## SDKs

TypeScript (`packages/host/src/client.ts`):

```ts
import { NoHead } from "./packages/host/src/client.js";
const nh = new NoHead({ browser: "chrome", session: "my-script" });
await nh.open("https://example.com");
const { snapshot } = await nh.snapshot();
const { items } = await nh.media({ kind: ["image"], min_width: 600 });
await nh.download(items, { dir: "example" });
nh.close();
```

Python (`packages/sdk-python`, no dependencies):

```python
from nohead import NoHead
with NoHead(browser="firefox", session="py") as nh:
    nh.open("https://example.com")
    print(nh.content()["markdown"])
```

## Media collection and filters

`list_media` (and `nohead media`) gathers media from these sources:

* **DOM**: `img` (currentSrc, best or all `srcset` candidates), `picture>source`, lazy attributes (`data-src`, `data-srcset`, `data-original`, …), `video`/`audio`/`source`/`track`, `poster`, `object`/`embed`
* **CSS**: computed `background-image` and other `url(...)` values
* **Links**: `<a href>` to media and document extensions, or links with `download`
* **Meta**: `og:image`, `og:video`, `twitter:image`, icons, preload links, and JSON-LD `contentUrl`/`thumbnailUrl`
* **Embeds**: YouTube, Vimeo, Dailymotion, Twitch, Spotify and SoundCloud iframes (platform and ID)
* **Network**: resources observed with their MIME type (webRequest and Resource Timing), including **HLS (`.m3u8`) and DASH (`.mpd`) manifests** behind `blob:` players

Filters: `kind`, `ext`, `mime` (`image/*`), `min_width`/`min_height`, `min_bytes`/`max_bytes` (sizes are probed with HEAD requests), `domain_include`/`domain_exclude`, `same_origin`, `url_regex`, `visible_only`, `in_scope` (a ref or CSS selector), `source`, `dedupe`, `best_srcset`, `scroll_to_load` (triggers lazy loading), `limit`/`cursor`.

`download_media` takes URLs or `list_media` items and picks a download path:

* **Files up to `fetchMaxBytes`** (default 50 MB) are fetched inside the extension with the browser's cookies, then streamed in chunks to the host.
* **Larger files** go through the browser's own download manager and are then moved into place.
* **HLS (`.m3u8`) and DASH (`.mpd`) streams** are downloaded segment by segment through the extension (so cookies apply), then assembled:
  * HLS: master playlists (variant by `quality`), separate `EXT-X-MEDIA` audio, `EXT-X-MAP` (fMP4), `EXT-X-BYTERANGE`, **AES-128** (keys fetched with the browser session).
  * DASH: `SegmentTemplate` (`$Number$`/`$Time$`, `SegmentTimeline`), `SegmentList`, `SegmentBase`/single files, multiple periods, separate video/audio adaptation sets.
  * With **ffmpeg** installed, the tracks are remuxed (`-c copy`) into one `.mp4` (`.m4a` for audio-only). Without it, or with `remux: false`, you get the raw tracks (`.ts`/`.mp4` + `.audio.m4a`).
  * Options: `quality` (`best`, `worst` or a max height like `720`), `audio` (default true), `segment_concurrency` (default 6), `streams: "skip"`.
  * Not supported: DRM (SAMPLE-AES, Widevine/PlayReady `ContentProtection`) and live DASH. A live HLS playlist downloads the segments listed at that moment.

All files land in `downloadDir` (default `~/Downloads/nohead`), with path-traversal protection, file name sanitizing, de-duplicated names and an executable blocklist.

## Policy: `~/.nohead/config.json`

The file is reloaded automatically when it changes.

| key | default | meaning |
|---|---|---|
| `allowUserTabs` | `false` | let agents list and use your own tabs (otherwise only their own tabs, plus tabs you grant in the extension popup) |
| `allowEvaluate` | `false` | enable `evaluate` (arbitrary JS) |
| `allowedDomains` / `blockedDomains` | `[]` | restrict `navigate`, `tab_open` and downloads |
| `downloadDir` | `~/Downloads/nohead` | all downloads stay inside this directory |
| `maxDownloadBytes` / `fetchMaxBytes` | 2 GB / 50 MB | size limits / the cutoff for the fetch path vs the browser download path |
| `maxConcurrentDownloads` | 4 | |
| `blockedExtensions` | exe, msi, pkg, app, sh, … | refused download types |
| `tabTtl.enabled` | `true` | auto-close agent tabs (user tabs are never touched) |
| `tabTtl.idleMinutes` | `30` | close an agent tab after this long without agent calls (or the user viewing it) |
| `tabTtl.orphanedMinutes` | `5` | TTL for tabs whose session ended |
| `tabTtl.maxTabsPerSession` | `30` | above this, the least-recently-used tab of the session is closed |
| `tabTtl.maxLifetimeMinutes` | `0` (off) | hard cap on a tab's age |
| `tabGroups` | `false` | group agent tabs (Chrome saves groups to the bookmarks bar, hence off) |
| `closeTabsOnSessionEnd` | `false` | close a session's tabs when its client disconnects (otherwise they become *orphaned*, and any session can claim them) |
| `audit` | `true` | append every call to `~/.nohead/audit.log` |
| `autoLaunchProfiles` | `true` | open a window in a known profile when a request names an instance that isn't connected |
| `profileDirs` | `{}` | manual profile map for that, e.g. `{"chrome": "NoHeadless Dev", "chrome:main": "Default"}` |

## Security model

* The native host only accepts the NoHeadless extension IDs (`allowed_origins` / `allowed_extensions`). Its socket lives in `~/.nohead/sock/` with mode `0600`.
* HTTP MCP requires a bearer token and binds to `127.0.0.1` by default.
* The public listener (Funnel / Cloudflare) serves only `/mcp` and OAuth. Each OAuth client must be approved with an admin key plus a TOTP code and is limited to the browser instances picked at approval.
* Agents get their own window per session. Your tabs are off-limits unless you grant them (popup) or enable `allowUserTabs`. A session can't touch another session's tabs.
* Password and credit-card fields are masked in snapshots. `evaluate` is off by default. Every call is audited.
* On Chrome, trusted input uses `chrome.debugger`, so Chrome shows its "is debugging this browser" bar on agent tabs.

## Tests

```bash
node tests/unit/run.mjs           # no browser: HLS/DASH parsing + download/decrypt/remux, profile mapping
pnpm test:e2e                     # both connected browsers (needs Chrome + Firefox with the extension)
node tests/e2e/run.mjs --browser chrome --only media
python3 -I tests/e2e/python_smoke.py
node tests/e2e/ttl.mjs                                   # tab TTL / cap / persistence
NOHEAD_URL=http://<gw>:7333 node tests/e2e/gateway.mjs   # gateway auth/isolation/admin tests
node tests/e2e/oauth.mjs https://<public host> chrome      # OAuth discovery/registration/consent/PKCE/refresh/revoke
```

The suite starts a local fixture server and drives the real browsers over MCP. It has 45 tests per browser, covering:

* tabs, navigation, snapshot and refs, actions, waits, HTML and content, screenshots, console and network
* the evaluate policy
* every media source and filter, plus HLS/DASH detection
* downloads: the fetch path, cookie-protected files, the browser download path, the executable block, and path traversal
* HLS (TS + AES-128 with a cookie-protected key, fMP4 + separate audio, byte ranges) and DASH downloads, checked with ffprobe; the fixtures are generated with ffmpeg
* viewport-coordinate click/right/double click, drag, wheel and hover on a canvas, a click into a cross-origin iframe, CSS-scale screenshots
* network capture and response bodies (Chrome), including a POST body and a cross-site iframe request
* parallel sessions with tab isolation
* MCP over HTTP with auth, and the CLI

See [docs/DESIGN.md](docs/DESIGN.md) for the architecture and [docs/API.md](docs/API.md) for the JSON-RPC API.
