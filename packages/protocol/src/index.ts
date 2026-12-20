// Shared protocol between extension <-> native host <-> clients (MCP / CLI / SDK).

export const VERSION = "0.1.0";
export const HOST_NAME = "dev.nohead.host";
export const FIREFOX_EXTENSION_ID = "nohead@nohead.dev";
// Derived from the public `key` in the Chrome manifest (see packages/extension/static/chrome-key.txt).
export const CHROME_EXTENSION_ID = "amcdhkjfegbidmhhpdcclohboikacnim";

/** Messages host -> extension */
export interface ExtRequest {
  type: "req";
  id: number;
  session: string;
  method: string;
  params: any;
}
/** Messages extension -> host */
export type ExtMessage =
  | { type: "hello"; browser: "chrome" | "firefox"; version: string; userAgent: string; extensionId: string }
  | { type: "res"; id: number; result?: any; error?: RpcErrorBody }
  | { type: "chunk"; transfer: string; seq: number; data: string; done?: boolean; error?: string }
  | { type: "log"; level: string; msg: string };

export interface RpcErrorBody {
  code: string;
  message: string;
  data?: any;
}

export const ErrorCodes = {
  NO_BROWSER: "no_browser",
  BAD_PARAMS: "bad_params",
  NOT_FOUND: "not_found",
  STALE_REF: "stale_ref",
  TAB_NOT_OWNED: "tab_not_owned",
  POLICY_DENIED: "policy_denied",
  TIMEOUT: "timeout",
  UNSUPPORTED: "unsupported",
  INTERNAL: "internal",
} as const;

/**
 * JSON-RPC methods exposed by the native host over its Unix socket.
 * Methods prefixed with "host." are handled by the host itself; everything else
 * is forwarded to the extension (after policy checks).
 */
export const Methods = [
  "host.hello",
  "host.policy",
  "session.set",
  "tabs.list",
  "tabs.open",
  "tabs.close",
  "tabs.focus",
  "tabs.claim",
  "page.navigate",
  "page.back",
  "page.forward",
  "page.reload",
  "page.waitFor",
  "page.snapshot",
  "page.content",
  "page.html",
  "page.screenshot",
  "page.click",
  "page.type",
  "page.fillForm",
  "page.press",
  "page.hover",
  "page.select",
  "page.scroll",
  "page.drag",
  "page.networkCapture",
  "page.networkBody",
  "page.evaluate",
  "page.console",
  "page.network",
  "media.list",
  "media.download",
  "dev.reload",
] as const;
export type Method = (typeof Methods)[number];

export type MediaKind = "image" | "video" | "audio" | "document" | "archive" | "stream" | "embed" | "other";
export type MediaSource = "dom" | "srcset" | "lazy" | "css" | "link" | "meta" | "network" | "embed";

export interface MediaItem {
  url: string;
  kind: MediaKind;
  mime?: string;
  ext?: string;
  source: MediaSource;
  tag?: string;
  width?: number;
  height?: number;
  bytes?: number;
  alt?: string;
  ref?: string;
  visible?: boolean;
  page_url: string;
  stream_type?: "hls" | "dash";
  platform?: string;
  embed_id?: string;
}

export interface MediaFilter {
  kind?: MediaKind[];
  ext?: string[];
  mime?: string[];
  min_width?: number;
  min_height?: number;
  min_bytes?: number;
  max_bytes?: number;
  domain_include?: string[];
  domain_exclude?: string[];
  same_origin?: boolean;
  url_regex?: string;
  visible_only?: boolean;
  in_scope?: string; // ref or css selector
  source?: ("dom" | "css" | "link" | "meta" | "network" | "embed")[];
  dedupe?: boolean;
  best_srcset?: boolean;
  scroll_to_load?: boolean;
  limit?: number;
  cursor?: number;
}

export const EXT_KIND: Record<string, MediaKind> = {};
for (const e of ["jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "bmp", "ico", "tif", "tiff", "heic", "jxl"]) EXT_KIND[e] = "image";
for (const e of ["mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv", "flv", "wmv"]) EXT_KIND[e] = "video";
for (const e of ["mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus", "weba"]) EXT_KIND[e] = "audio";
for (const e of ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "epub", "rtf", "odt"]) EXT_KIND[e] = "document";
for (const e of ["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "dmg", "iso"]) EXT_KIND[e] = "archive";
for (const e of ["m3u8", "mpd"]) EXT_KIND[e] = "stream";

export function extOf(url: string): string | undefined {
  try {
    const p = new URL(url).pathname;
    const m = /\.([a-z0-9]{1,5})$/i.exec(p);
    return m ? m[1].toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export function kindFromMime(mime?: string): MediaKind | undefined {
  if (!mime) return undefined;
  const m = mime.toLowerCase().split(";")[0].trim();
  if (m === "application/vnd.apple.mpegurl" || m === "application/x-mpegurl" || m === "audio/mpegurl" || m === "application/dash+xml") return "stream";
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m === "application/pdf" || m.startsWith("text/csv") || m.includes("officedocument") || m === "application/msword" || m === "application/epub+zip") return "document";
  if (m === "application/zip" || m === "application/x-7z-compressed" || m === "application/gzip" || m === "application/x-tar" || m === "application/x-rar-compressed") return "archive";
  return undefined;
}

export function streamTypeOf(url: string, mime?: string): "hls" | "dash" | undefined {
  const e = extOf(url);
  const m = (mime || "").toLowerCase();
  if (e === "m3u8" || m.includes("mpegurl")) return "hls";
  if (e === "mpd" || m.includes("dash+xml")) return "dash";
  return undefined;
}

/** Apply a MediaFilter to collected items (shared by extension & tests). */
export function applyMediaFilter(items: MediaItem[], f: MediaFilter, pageUrl: string): { items: MediaItem[]; total: number; next_cursor?: number } {
  let out = items.slice();
  const lower = (a?: string[]) => (a || []).map((s) => s.toLowerCase().replace(/^\./, ""));
  const kinds = f.kind && f.kind.length ? new Set(f.kind) : null;
  const exts = f.ext && f.ext.length ? new Set(lower(f.ext)) : null;
  const mimes = f.mime && f.mime.length ? f.mime.map((m) => m.toLowerCase()) : null;
  const srcs = f.source && f.source.length ? new Set(f.source) : null;
  const re = f.url_regex ? new RegExp(f.url_regex, "i") : null;
  let pageOrigin = "";
  try { pageOrigin = new URL(pageUrl).origin; } catch {}
  const hostMatch = (u: string, list: string[]) => {
    let h = "";
    try { h = new URL(u).hostname.toLowerCase(); } catch { return false; }
    return list.some((d) => { d = d.toLowerCase(); return h === d || h.endsWith("." + d); });
  };
  const srcGroup = (s: MediaSource) => (s === "srcset" || s === "lazy" ? "dom" : s);
  out = out.filter((it) => {
    if (kinds && !kinds.has(it.kind)) return false;
    if (exts && !(it.ext && exts.has(it.ext))) return false;
    if (mimes) {
      const m = (it.mime || "").toLowerCase();
      if (!mimes.some((p) => (p.endsWith("/*") ? m.startsWith(p.slice(0, -1)) : m === p))) return false;
    }
    if (f.min_width && !((it.width || 0) >= f.min_width)) return false;
    if (f.min_height && !((it.height || 0) >= f.min_height)) return false;
    if (f.min_bytes && !((it.bytes ?? -1) >= f.min_bytes)) return false;
    if (f.max_bytes && it.bytes !== undefined && it.bytes > f.max_bytes) return false;
    if (f.domain_include?.length && !hostMatch(it.url, f.domain_include)) return false;
    if (f.domain_exclude?.length && hostMatch(it.url, f.domain_exclude)) return false;
    if (f.same_origin) { try { if (new URL(it.url).origin !== pageOrigin) return false; } catch { return false; } }
    if (re && !re.test(it.url)) return false;
    if (f.visible_only && !it.visible) return false;
    if (srcs && !srcs.has(srcGroup(it.source) as any)) return false;
    return true;
  });
  if (f.dedupe !== false) {
    const seen = new Map<string, MediaItem>();
    for (const it of out) {
      const prev = seen.get(it.url);
      if (!prev) seen.set(it.url, it);
      else {
        // merge: prefer DOM info (ref/size/alt), keep network mime/bytes
        seen.set(it.url, { ...it, ...prev, mime: prev.mime || it.mime, bytes: prev.bytes ?? it.bytes, width: prev.width || it.width, height: prev.height || it.height });
      }
    }
    out = [...seen.values()];
  }
  const total = out.length;
  const start = f.cursor || 0;
  const limit = f.limit || 500;
  const page = out.slice(start, start + limit);
  return { items: page, total, next_cursor: start + limit < total ? start + limit : undefined };
}

/**
 * Browser selector: "chrome" | "firefox" | "chrome:main" (browser + label) | "main" (label).
 * A bare browser name prefers an unlabeled instance (the default profile), else any instance.
 */
export function selectBrowser<T extends { browser: string; label?: string | null }>(list: T[], spec?: string | null): T | undefined {
  if (!spec) return list.find((b) => !b.label);
  const [b, l] = spec.includes(":") ? spec.split(":", 2) : [spec, undefined];
  if (l !== undefined) return list.find((x) => x.browser === b && (x.label ?? "") === l);
  // a bare browser name never falls back to a labeled instance (e.g. the user's main profile)
  const byBrowser = list.filter((x) => x.browser === b);
  if (byBrowser.length) return byBrowser.find((x) => !x.label);
  return list.find((x) => x.label === spec);
}
