# NoHeadlessMCP: design

## Goal

Agents (over MCP) and ordinary programs (CLI and SDKs) should be able to read and control the user's **real Chrome or Firefox**: the running instance, with its real profile, logins and cookies. That includes fetching HTML and filtering and downloading media.

## Choosing the attachment method

| Option | Verdict |
|---|---|
| CDP `--remote-debugging-port` | ✗ Chrome 136+ blocks it on the default profile, and it requires a relaunch |
| Firefox WebDriver BiDi | ✗ requires launch flags, so it isn't "the browser you already use" |
| **WebExtension + Native Messaging** | ✓ attaches to the running browser and profile, works in both Chrome and Firefox |

Chrome 137+ also removed `--load-extension` for branded builds. Loading the unpacked extension is therefore a one-time manual or UI-automated step. After that, `dev.reload` lets tooling reload it without UI.

## Architecture

```
┌──────── Chrome / Firefox (real profile) ─────────┐
│ NoHeadless extension                              │
│  background: routing, tab ownership, windows,     │
│              webRequest log, downloads, debugger  │
│  content.js (on demand, isolated world):          │
│     snapshot/refs, actions, html, markdown, media │
│  main-world.js (document_start): console capture  │
└──────────────▲────────────────────────────────────┘
               │ native messaging (stdio, 4-byte LE length + JSON)
┌──────────────┴───────────────┐
│ nohead native-host (1/browser)│ ~/.nohead/sock/<browser>-<pid>.sock (0600)
│  policy checks, audit, session│
│  mgmt, download orchestration │
└──────────────▲───────────────┘
               │ JSON-RPC 2.0, newline-delimited, over Unix socket
   ┌───────────┼───────────────┬──────────────┐
 nohead mcp   nohead mcp --http  nohead CLI     TS / Python SDK
 (stdio)      (bearer token)
```

* **No daemon.** The browser spawns the host. Clients find hosts by scanning `~/.nohead/sock/`, and remove stale sockets. Chrome and Firefox can be connected at the same time.
* **One protocol.** MCP tools, CLI commands and SDK methods are thin wrappers over the same JSON-RPC methods (see `docs/API.md`).
* **Native messaging limits.** Host→extension messages are small. Downloads stream from the extension to the host in 512 KB base64 chunks.
* **MV3 lifetime.**
  * Chrome: an open `connectNative` port keeps the service worker alive. An alarm reconnects every 30 s if it dies.
  * Firefox: built as MV2 with a persistent background page. That's simpler, and host permissions are granted at install.

## Sessions and concurrency

* Every client connection is a **session**. It's either random, or named via `session.set`; the CLI uses `cli` and MCP uses `mcp-xxxx`.
* **Tab ownership.** `tabs.open` creates a tab owned by the session, in that session's **dedicated window**, inside a "NoHeadless" tab group on Chrome. Rules:
  * A session can't use another session's tabs (`tab_not_owned`).
  * User tabs require a popup grant or `allowUserTabs`.
  * When a non-persistent session disconnects, its tabs become *orphaned*, and any session may claim them.
* **Refs** (`e12`) are stored per session and per document, in a WeakRef map inside the content script. They stay stable across snapshots of the same document. After navigation they raise `stale_ref`.
* **Per-tab command queue.** Calls on the same tab are serialized. Different tabs run in parallel.
* **Window per session.** This matters because trusted input (CDP) only reaches the *active* tab of a *visible* page. If the page is hidden (for example, an occluded window), input falls back to synthetic DOM events.

## Input

| | Chrome | Firefox |
|---|---|---|
| click/hover/type/keys | `chrome.debugger` → `Input.*` (trusted, `isTrusted=true`); falls back to synthetic when the page is hidden or the debugger can't attach | synthetic DOM events (`PointerEvent`/`MouseEvent`, native value setter + `input`/`change`, `requestSubmit` on Enter) |
| point input (`x, y`): click, hover, drag, wheel | `Input.dispatchMouseEvent` at viewport coordinates (`mouseMoved` with `buttons` for drags, `mouseWheel`); the browser routes it into any frame, including OOPIFs | `elementFromPoint` (through open shadow roots) + synthetic pointer/mouse/wheel events with `clientX/Y`; stops at an iframe element |
| viewport screenshot | `Page.captureScreenshot`, resized to CSS pixels (OffscreenCanvas) unless `scale: device` | `tabs.captureTab`, resized the same way |
| response bodies | `Network.enable` + `Target.setAutoAttach {flatten}` (child sessions for OOPIFs), events kept in a per-tab ring buffer, `Network.getResponseBody` on demand | unsupported |
| evaluate | `Runtime.evaluate` (bypasses page CSP) | `scripting.executeScript` in the MAIN world |
| full-page screenshot | `Page.captureScreenshot` (`captureBeyondViewport`) | `tabs.captureTab` with a page rect |
| element screenshot | `captureVisibleTab` then crop with OffscreenCanvas | `tabs.captureTab` with the element rect |

## Media pipeline

1. The content script collects candidates from the DOM, srcset, lazy attributes, CSS `url()`, links, meta and JSON-LD, embeds, and Resource Timing.
2. The background merges webRequest observations (MIME type and `content-length`). This includes HLS/DASH manifests fetched by MSE players behind `blob:` URLs.
3. If size filters are used, sizes are probed with HEAD requests (cached, concurrency 8).
4. `applyMediaFilter` (shared in `@nohead/protocol`) filters, dedupes (merging metadata) and paginates.
5. `media.download` runs in the host and picks a path:
   * `fetch` path: `media.head` decides. The extension `fetch`es with the browser's cookies and streams chunks, and the host writes `.part` then renames it.
   * `browser` path: `downloads.download` into `<browser downloads>/nohead/`, then the host moves the file into `downloadDir`.
   * Streams (`packages/host/src/streams.ts`): manifests and AES keys come through `media.text`, segments through the `fetch` path (with `Range` for byte ranges) into a temp dir, `pool`ed (default 6). HLS AES-128 is decrypted in the host (IV from the tag or the media sequence number). Tracks are concatenated (init segment first) and remuxed with `ffmpeg -c copy`; DRM and live DASH are refused.

## Profiles on demand

`packages/host/src/profiles.ts`. On `hello` a Chrome native host finds its browser by walking up its parent processes (`ps`, `/proc`, `Win32_Process`), derives the user data dir (or takes `--user-data-dir`), asks the extension to store a nonce (`ext.probe`) and scans `<profile>/Local Extension Settings/<id>/*.log|*.ldb` for it. Other profiles with that storage are recorded too, labelled from the stored `nhLabel`. Results go to `~/.nohead/profiles.json`; `profileDirs` in the config overrides them (needed on macOS, where the data dir is usually unreadable for other programs). Clients that find no connected instance for a known id launch the browser with `--profile-directory=<dir> --new-window chrome-extension://<id>/keepalive.html` (via `open -na` on macOS) and wait up to 30 s; the page minimizes its own window. The gateway does the same through `host.launchProfile` on any linked host.

## Security

* **Native messaging.** The host is reachable only by the listed extension IDs. Sockets are `0600` and live in a `0700` directory.
* **HTTP MCP.** Bearer token compared in constant time; default bind `127.0.0.1`.
* **Policy file** (`~/.nohead/config.json`, hot-reloaded):
  * domain allow and block lists
  * the `evaluate` gate
  * the user-tab gate
  * download directory jail, size limits and the executable blocklist
* **Privacy.** Sensitive fields are masked in snapshots. Page content is wrapped as untrusted data for agents.
* **Audit.** Every call is logged as JSONL to `~/.nohead/audit.log`. Text values are not logged, only their lengths.

## Repository layout

```
packages/protocol    shared types, method names, media helpers & filter
packages/extension   background.ts, content.ts, main-world.ts, popup; esbuild → dist/{chrome,firefox}
packages/host        nohead.ts (entry), native-host.ts, mcp.ts, client.ts (TS SDK), install.ts, config.ts, streams.ts (HLS/DASH), profiles.ts, gateway.ts, oauth.ts
packages/sdk-python  dependency-free Python client
tests/fixtures       local fixture server (two origins, cookie-protected file, 60 MB file, canvas + cross-origin iframe, JSON APIs, real HLS/DASH generated with ffmpeg)
tests/e2e            MCP-driven E2E suite (both browsers), Python smoke test
tests/unit           no-browser tests: stream parsing/assembly, profile mapping
```

## Out of scope / future work

* A launch-mode backend (a CDP or BiDi dedicated profile), for headful automation without the extension.
* Network body capture on Firefox (`webRequest.filterResponseData`).
* DRM-protected and live DASH streams.
* AMO signing in CI, for permanent Firefox installs.
