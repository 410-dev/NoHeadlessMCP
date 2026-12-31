# JSON-RPC API

Connect to a host socket in `~/.nohead/sock/<browser>-<pid>.sock` and send newline-delimited JSON-RPC 2.0.

```json
{"jsonrpc":"2.0","id":1,"method":"tabs.open","params":{"url":"https://example.com"}}
```

**Errors** look like `{"error":{"code":-32000,"message":"…","data":{"code":"<nohead code>", …}}}`. The `data.code` value is one of:

* `no_browser`
* `bad_params`
* `not_found`
* `stale_ref`
* `tab_not_owned`
* `policy_denied`
* `timeout`
* `unsupported`
* `internal`

## Common parameters

Most `page.*` methods accept these:

| Parameter | Meaning |
|---|---|
| `tab` | Tab id. Defaults to the session's current tab, which is the last one it opened or used. |
| `ref` | Element ref from `page.snapshot`, e.g. `e12`. |
| `selector` | CSS selector. Pierces open shadow roots. Alternative to `ref`. |
| `timeout` | Timeout in ms. |

## Host and session

| method | params | result |
|---|---|---|
| `host.hello` | – | `{browser, version, extension, pid, socket, session}` |
| `host.policy` | – | current policy |
| `host.profiles` | – | `{profiles, self}`: profiles that can be opened on demand |
| `host.launchProfile` | `browser` (`chrome`, `chrome:label`) | Opens a window in that profile. Admin only; needs `autoLaunchProfiles`. |
| `session.set` | `name`, `persistent?` (default true) | `{session, persistent}`. Named sessions keep their tabs/current tab across reconnects. |

## Tabs

| method | params | result |
|---|---|---|
| `tabs.list` | `all?` | `{tabs:[{id,url,title,active,status,windowId,owner,granted}], current, total}` (`total`: every open tab, only as a number) |
| `tabs.open` | `url?`, `window?: "dedicated"\|"current"`, `wait?: "load"\|"none"`, `active?`, `capture_network?` (Chrome: start `page.networkCapture` before loading) | `{tab}` |
| `tabs.close` / `tabs.focus` | `tab?` | |
| `tabs.claim` | `tab` | Takes an orphaned or user-granted tab. |
| `tabs.keep` | `tab?`, `keep?`, `ttl_minutes?` (null = policy default) | Exempts a tab from TTL, or sets its own idle TTL. |
| `tabs.cleanup` | `mode: all\|idle`, `idle_minutes?`, `include_kept?` | Closes this session's tabs now. Returns `{closed}`. |
| `tabs.sweep` | – | Runs the TTL sweep now. Returns `{closed:[{tab,reason}]}`. It also runs every 20 s. |

`tabs.open` also accepts `ttl_minutes`, `keep` and `window_state: normal|minimized` (for the session's dedicated window). Its result includes `evicted` when the per-session limit closed older tabs.

Agent tabs in `tabs.list` carry four extra fields:

* `keep`
* `ttl_minutes`
* `last_used`
* `expires_at`

Calling a tab closed by TTL fails with `not_found` and the message `tab N expired (TTL: …)`.

Two methods are for admin clients only (the local socket, or the gateway's admin channel):

* `host.setPolicy {policy}`: validates, merges and writes `config.json`.
* `admin.tabs`, `admin.closeTab`, `admin.keepTab`.

## Page

| method | params |
|---|---|
| `page.navigate` | `url`, `wait?`, `timeout?` |
| `page.back` / `page.forward` / `page.reload` | `hard?` (reload) |
| `page.waitFor` | `text?`, `selector?`, `gone?`, `state?: visible\|attached`, `timeout?` (default 10000); or only `ms` (plain delay, max 60000) |
| `page.snapshot` | `ref?`/`selector?` scope, `max_chars?` (default 40000) |
| `page.content` | `format: markdown\|text\|links`, `readability?`, `max_chars?` |
| `page.html` | `mode: rendered\|source`, `strip?: true\|string[]`, `include_shadow_dom?`, `include_iframes?`, `max_chars?` |
| `page.screenshot` | `ref?`/`selector?`, `full_page?`, `format?: png\|jpeg`, `quality?` (jpeg, 1–100), `scale?: device\|css` (viewport shots; `css` = click coordinates). Viewport results include `width`, `height`, `viewport {width,height,dpr}`, `scale`. |
| `page.click` | `ref`/`selector` **or** `x`,`y` (viewport CSS px), `double?`, `button?`, `trusted?: true\|false\|"auto"`. Point clicks return the element under the point, `frame` (if it is an iframe) and `viewport`. |
| `page.hover` | `ref`/`selector` or `x`,`y`, `trusted?` |
| `page.drag` | `x`, `y`, `to_x`, `to_y`, `button?`, `steps?` (12), `duration_ms?` (300), `trusted?` |
| `page.type` | `ref`/`selector`, `text`, `clear?`, `submit?`, `trusted?` |
| `page.fillForm` | `fields:[{ref\|selector, value, type?: text\|select\|checkbox}]` |
| `page.press` | `key` (`"Enter"`, `"Control+a"`, `"ArrowDown ArrowDown Enter"`), `ref?` |
| `page.select` | `ref`/`selector`, `values` (option values or labels) |
| `page.scroll` | `ref?`, `dx?`, `dy?`, `to?: top\|bottom`; with `x`,`y`: a mouse-wheel event at that point (`dy` default 100) |
| `page.evaluate` | `expression`. Requires `allowEvaluate`. |
| `page.console` | `level?`, `clear?`, `limit?` |
| `page.network` | `url_regex?`, `type?`, `mime?`, `limit?`, `clear?`, `source?: capture\|webRequest`. Returns `{source, entries}`; with a capture running, entries carry `request_id`. |
| `page.networkCapture` | `enable?` (no args = status), `url_regex?`, `headers?`, `max_entries?` (2000), `clear?` (true). Chrome only. |
| `page.networkBody` | `request_id` or `url_regex`/`type`/`mime` (latest finished match), `max_bytes?` (20 MB), `include_request?`. Returns the entry plus `body`, `base64`, `size`, `truncated`. |

### Snapshot format

```
- heading "Fixture Heading" [level=1]
- button "Press me" [ref=e1]
- textbox "Your name" [ref=e2] value="Alice"
- textbox "Password" [ref=e3] value="••••"
- combobox "Red" [ref=e4] value="Blue" options=["Red","Green","Blue"]
- checkbox "I agree" [ref=e5] [checked]
- link "Go to page 2" [ref=e6] -> /page2.html
```

## Media

### `media.list`

Every parameter is a filter and all of them are optional.

| Param | Values |
|---|---|
| `kind` | Any of `image`, `video`, `audio`, `document`, `archive`, `stream`, `embed`, `other` |
| `ext` | File extensions |
| `mime` | MIME types; patterns such as `image/*` work |
| `min_width`, `min_height` | Minimum dimensions |
| `min_bytes`, `max_bytes` | Size bounds. Unknown sizes are HEAD-probed. |
| `domain_include`, `domain_exclude` | Domain lists |
| `same_origin` | Only URLs on the page's origin |
| `url_regex` | Regex matched against the URL |
| `visible_only` | Only rendered elements |
| `in_scope` | A ref or CSS selector to search under |
| `source` | Any of `dom`, `css`, `link`, `meta`, `network`, `embed` |
| `dedupe` | Default true |
| `best_srcset` | Default true |
| `scroll_to_load` | Scroll the page first to trigger lazy loading |
| `probe` | HEAD-probe every item |
| `limit`, `cursor` | Pagination |

Result: `{tab, page_url, items: MediaItem[], total, next_cursor?, streams, blob_media, note?}`

```ts
MediaItem = { url, kind, mime?, ext?, source, tag?, width?, height?, bytes?, alt?, ref?, visible?, page_url,
              stream_type?: "hls"|"dash", platform?, embed_id? }
```

### `media.download`

Params:

| Param | Meaning |
|---|---|
| `urls?`, `items?` | What to download. `items` takes results from `media.list`. |
| `dir?` | Subdirectory of `downloadDir` |
| `filename?` | File name, for a single URL |
| `method?` | `auto`, `fetch` or `browser` |
| `concurrency?` | Parallel downloads |
| `quality?` | Streams: `best` (default), `worst`, or a max video height |
| `audio?` | Streams: fetch a separate audio rendition (default true) |
| `remux?` | Streams: remux to one `.mp4`/`.m4a` with ffmpeg (default true when installed) |
| `segment_concurrency?` | Streams: parallel segment downloads (default 6) |
| `streams?` | `download` (default) or `skip` |

Stream results have `method: "stream"`, `stream_type`, `path`, `files`, `tracks`, `variant`, `variants`, `duration`, `segments`, `muxed`.

Result: `{dir, ok, failed, results:[{url, ok, path?, bytes?, mime?, method?, error?, skipped?, stream_type?}]}`

## Dev

| method | |
|---|---|
| `dev.reload` | Reloads the extension from disk. The host restarts, so clients reconnect automatically. |

## Labels

| method | params | |
|---|---|---|
| `ext.setLabel` | `label` (empty to clear) | Sets this extension instance's label. Admin only. The native host restarts with the new label. |

Browser selectors are `chrome`, `firefox`, `chrome:<label>`, or `<label>`. A bare browser name only matches unlabeled instances.
