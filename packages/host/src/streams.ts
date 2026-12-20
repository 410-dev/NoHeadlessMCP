// HLS / DASH downloader. Manifests, keys and segments are fetched through the browser extension
// (so cookies and logins apply); segments are written to a temp dir, decrypted (HLS AES-128),
// concatenated per track and, when ffmpeg is available, remuxed into a single MP4/M4A.
import { createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { XMLParser } from "fast-xml-parser";

export interface StreamFetcher {
  /** text resource (manifest); returns the final URL after redirects */
  text(url: string): Promise<{ url: string; text: string }>;
  /** small binary resource (AES key) */
  binary(url: string): Promise<Buffer>;
  /** download to a file; range is "start-end" (inclusive) */
  toFile(url: string, path: string, range?: string): Promise<number>;
  /** policy check: returns a reason when the URL is not allowed */
  denied(url: string): string | null;
}

export interface StreamOptions {
  dir: string;
  baseName: string;
  /** "best" (default), "worst", or the maximum video height, e.g. 720 */
  quality?: "best" | "worst" | number | string;
  /** download the separate audio rendition when there is one (default true) */
  audio?: boolean;
  /** remux into a single .mp4/.m4a with ffmpeg when it is installed (default true) */
  remux?: boolean;
  concurrency?: number;
  maxBytes: number;
  maxSegments?: number;
  uniquify: (p: string) => string;
}

export class StreamError extends Error {
  constructor(public code: string, message: string, public data?: any) {
    super(message);
  }
}

// ------------------------------------------------------------------ shared types
interface Segment {
  url: string;
  range?: string; // "start-end"
  key?: { method: "AES-128"; url: string; iv?: Buffer } | null;
  seq: number;
  init?: { url: string; range?: string } | null;
  duration?: number;
}
interface Track {
  role: "main" | "audio";
  segments: Segment[];
  ext: string; // output extension of the concatenated track
  info: any;
}
interface Plan {
  type: "hls" | "dash";
  tracks: Track[];
  live: boolean;
  audioOnly: boolean;
  variant?: any;
  variants?: any[];
  duration?: number;
}

// ------------------------------------------------------------------ helpers
const resolveUrl = (u: string, base: string) => new URL(u, base).href;

export function findFfmpeg(): string | null {
  const cands = [process.env.NOHEAD_FFMPEG, "ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].filter(Boolean) as string[];
  for (const c of cands) {
    try {
      const r = spawnSync(c, ["-hide_banner", "-version"], { stdio: "ignore", timeout: 5000 });
      if (r.status === 0) return c;
    } catch {}
  }
  return null;
}

function pickVariant<T extends { bandwidth: number; height?: number }>(list: T[], quality: StreamOptions["quality"]): T {
  const sorted = list.slice().sort((a, b) => (a.height ?? 0) - (b.height ?? 0) || a.bandwidth - b.bandwidth);
  if (quality === "worst") return sorted[0];
  const max = typeof quality === "number" ? quality : typeof quality === "string" && /^\d+p?$/.test(quality) ? parseInt(quality) : NaN;
  if (Number.isFinite(max)) {
    const ok = sorted.filter((v) => (v.height ?? 0) <= max);
    return ok.length ? ok[ok.length - 1] : sorted[0];
  }
  return sorted[sorted.length - 1];
}

// ------------------------------------------------------------------ HLS
function hlsAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
  return out;
}
function ivFrom(hex: string | undefined, seq: number): Buffer {
  if (hex) {
    const h = hex.replace(/^0x/i, "").padStart(32, "0");
    return Buffer.from(h.slice(-32), "hex");
  }
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(BigInt(seq), 8);
  return b;
}

interface HlsMaster {
  variants: { url: string; bandwidth: number; width?: number; height?: number; codecs?: string; audio?: string }[];
  media: { type: string; group: string; url?: string; default: boolean; name?: string; language?: string }[];
}
interface HlsMedia {
  segments: Segment[];
  endList: boolean;
  duration: number;
}

export function parseHls(text: string, base: string): { master?: HlsMaster; media?: HlsMedia } {
  if (!/^\s*#EXTM3U/.test(text)) throw new StreamError("bad_params", "not an HLS playlist (missing #EXTM3U)");
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
    const master: HlsMaster = { variants: [], media: [] };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith("#EXT-X-STREAM-INF:")) {
        const a = hlsAttrs(l.slice(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith("#")) j++;
        if (j >= lines.length) break;
        const [w, h] = (a.RESOLUTION || "").split("x").map(Number);
        master.variants.push({ url: resolveUrl(lines[j], base), bandwidth: Number(a["AVERAGE-BANDWIDTH"] || a.BANDWIDTH || 0), width: w || undefined, height: h || undefined, codecs: a.CODECS, audio: a.AUDIO });
        i = j;
      } else if (l.startsWith("#EXT-X-MEDIA:")) {
        const a = hlsAttrs(l.slice(13));
        master.media.push({ type: a.TYPE, group: a["GROUP-ID"], url: a.URI ? resolveUrl(a.URI, base) : undefined, default: a.DEFAULT === "YES", name: a.NAME, language: a.LANGUAGE });
      }
    }
    return { master };
  }
  const media: HlsMedia = { segments: [], endList: false, duration: 0 };
  let seq = 0;
  let key: Segment["key"] = null;
  let keyIv: string | undefined;
  let map: Segment["init"] = null;
  let dur: number | undefined;
  let range: string | undefined;
  const lastEnd = new Map<string, number>(); // uri -> next offset for BYTERANGE without @offset
  const toRange = (spec: string, url: string) => {
    const [n, o] = spec.split("@").map(Number);
    const start = Number.isFinite(o) ? o : lastEnd.get(url) ?? 0;
    lastEnd.set(url, start + n);
    return `${start}-${start + n - 1}`;
  };
  let pendingRange: string | undefined;
  for (const l of lines) {
    if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(l.slice(22)) || 0;
    else if (l.startsWith("#EXTINF:")) dur = parseFloat(l.slice(8));
    else if (l.startsWith("#EXT-X-BYTERANGE:")) pendingRange = l.slice(17);
    else if (l.startsWith("#EXT-X-ENDLIST")) media.endList = true;
    else if (l.startsWith("#EXT-X-KEY:")) {
      const a = hlsAttrs(l.slice(11));
      if (!a.METHOD || a.METHOD === "NONE") key = null;
      else if (a.METHOD === "AES-128" && (!a.KEYFORMAT || a.KEYFORMAT === "identity")) {
        key = { method: "AES-128", url: resolveUrl(a.URI, base) };
        keyIv = a.IV;
      } else throw new StreamError("unsupported", `encrypted with ${a.METHOD}${a.KEYFORMAT ? ` (${a.KEYFORMAT})` : ""}: DRM-protected streams are not supported`);
    } else if (l.startsWith("#EXT-X-MAP:")) {
      const a = hlsAttrs(l.slice(11));
      const u = resolveUrl(a.URI, base);
      map = { url: u, range: a.BYTERANGE ? toRange(a.BYTERANGE, u) : undefined };
    } else if (!l.startsWith("#")) {
      const u = resolveUrl(l, base);
      range = pendingRange ? toRange(pendingRange, u) : undefined;
      pendingRange = undefined;
      media.segments.push({ url: u, range, seq, key: key ? { ...key, iv: ivFrom(keyIv, seq) } : null, init: map, duration: dur });
      media.duration += dur ?? 0;
      seq++;
      dur = undefined;
    }
  }
  return { media };
}

async function planHls(url: string, f: StreamFetcher, o: StreamOptions): Promise<Plan> {
  const first = await f.text(url);
  const parsed = parseHls(first.text, first.url);
  let mediaUrl = first.url;
  let media = parsed.media;
  let variant: any;
  let variants: any[] | undefined;
  let audio: Track | undefined;
  let audioOnly = false;
  if (parsed.master) {
    const m = parsed.master;
    if (!m.variants.length) throw new StreamError("not_found", "master playlist has no variants");
    variants = m.variants.map((v) => ({ bandwidth: v.bandwidth, resolution: v.width ? `${v.width}x${v.height}` : undefined, codecs: v.codecs }));
    const v = pickVariant(m.variants, o.quality);
    variant = { bandwidth: v.bandwidth, resolution: v.width ? `${v.width}x${v.height}` : undefined, codecs: v.codecs };
    audioOnly = !!v.codecs && !/(avc|hvc|hev|vp0?[89]|av01|mp4v|dvh)/i.test(v.codecs) && !v.height;
    const r = await f.text(v.url);
    mediaUrl = r.url;
    media = parseHls(r.text, r.url).media;
    if (v.audio && o.audio !== false) {
      const group = m.media.filter((x) => x.type === "AUDIO" && x.group === v.audio && x.url);
      const pick = group.find((x) => x.default) ?? group[0];
      if (pick?.url) {
        const ar = await f.text(pick.url);
        const am = parseHls(ar.text, ar.url).media!;
        audio = { role: "audio", segments: am.segments, ext: trackExt(am.segments, true), info: { name: pick.name, language: pick.language } };
      }
    }
  }
  if (!media) throw new StreamError("bad_params", `could not parse media playlist ${mediaUrl}`);
  if (!media.segments.length) throw new StreamError("not_found", "playlist has no segments");
  const tracks: Track[] = [{ role: "main", segments: media.segments, ext: trackExt(media.segments, audioOnly), info: variant ?? {} }];
  if (audio) tracks.push(audio);
  return { type: "hls", tracks, live: !media.endList, audioOnly, variant, variants, duration: Math.round(media.duration * 1000) / 1000 };
}

function trackExt(segs: Segment[], audio: boolean): string {
  if (segs.some((s) => s.init)) return audio ? "m4a" : "mp4";
  const e = /\.([a-z0-9]{2,4})(?:$|\?)/i.exec(new URL(segs[0].url).pathname)?.[1]?.toLowerCase();
  if (e === "aac" || e === "mp3" || e === "ac3" || e === "ec3") return e;
  if (e === "m4s" || e === "mp4" || e === "m4a" || e === "m4v" || e === "cmfv" || e === "cmfa") return audio ? "m4a" : "mp4";
  return "ts";
}

// ------------------------------------------------------------------ DASH
function isoDuration(s?: string): number | undefined {
  if (!s) return undefined;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, se] = m.map((x) => (x ? parseFloat(x) : 0));
  return y * 31536000 + mo * 2592000 + d * 86400 + h * 3600 + mi * 60 + se;
}
const asArr = <T>(x: T | T[] | undefined): T[] => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);
const baseText = (b: any) => (b === undefined ? undefined : typeof b === "string" ? b : b["#text"]);
function withBase(base: string, node: any) {
  const b = baseText(asArr(node?.BaseURL)[0]);
  return b ? resolveUrl(String(b).trim(), base) : base;
}
function fillTemplate(t: string, v: Record<string, string | number | undefined>) {
  return t.replace(/\$(RepresentationID|Number|Time|Bandwidth|SubNumber)(?:%0(\d+)d)?\$|\$\$/g, (all, name, pad) => {
    if (all === "$$") return "$";
    const val = v[name];
    if (val === undefined) return all;
    return pad ? String(val).padStart(Number(pad), "0") : String(val);
  });
}

interface DashRep {
  id: string;
  bandwidth: number;
  width?: number;
  height?: number;
  codecs?: string;
  kind: "video" | "audio" | "other";
  lang?: string;
  build: () => Segment[];
}

export function parseDash(text: string, mpdUrl: string): { reps: DashRep[]; live: boolean; duration?: number; drm: boolean } {
  const xp = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "", textNodeName: "#text", removeNSPrefix: true, parseAttributeValue: false, isArray: (n) => ["Period", "AdaptationSet", "Representation", "S", "SegmentURL", "BaseURL", "ContentProtection"].includes(n) });
  const doc = xp.parse(text);
  const mpd = doc.MPD;
  if (!mpd) throw new StreamError("bad_params", "not a DASH manifest (no <MPD>)");
  const live = mpd.type === "dynamic";
  const total = isoDuration(mpd.mediaPresentationDuration);
  const mpdBase = withBase(mpdUrl, mpd);
  const periods = asArr<any>(mpd.Period);
  let drm = false;
  // one representation list per period; reps are matched across periods by kind + position
  const perPeriod: DashRep[][] = [];
  let periodStart = 0;
  periods.forEach((period, pi) => {
    const pStart = isoDuration(period.start) ?? periodStart;
    const nextStart = isoDuration(periods[pi + 1]?.start);
    const pDur = isoDuration(period.duration) ?? (nextStart !== undefined ? nextStart - pStart : total !== undefined ? total - pStart : undefined);
    periodStart = pStart + (pDur ?? 0);
    const pBase = withBase(mpdBase, period);
    const reps: DashRep[] = [];
    for (const as of asArr<any>(period.AdaptationSet)) {
      if (asArr(as.ContentProtection).length) drm = true;
      const asBase = withBase(pBase, as);
      for (const rep of asArr<any>(as.Representation)) {
        if (asArr(rep.ContentProtection).length) drm = true;
        const mime = String(rep.mimeType ?? as.mimeType ?? "");
        const ct = String(as.contentType ?? "");
        const codecs = String(rep.codecs ?? as.codecs ?? "");
        const kind: DashRep["kind"] = ct === "video" || mime.startsWith("video/") ? "video" : ct === "audio" || mime.startsWith("audio/") ? "audio" : /^(avc|hvc|hev|vp0?9|av01)/.test(codecs) ? "video" : /^(mp4a|opus|ac-3|ec-3|flac)/.test(codecs) ? "audio" : "other";
        const repBase = withBase(asBase, rep);
        const id = String(rep.id ?? "");
        const bandwidth = Number(rep.bandwidth ?? 0);
        const st = rep.SegmentTemplate || as.SegmentTemplate || period.SegmentTemplate ? { ...(period.SegmentTemplate ?? {}), ...(as.SegmentTemplate ?? {}), ...(rep.SegmentTemplate ?? {}) } : null;
        const sl = rep.SegmentList ?? as.SegmentList;
        const build = (): Segment[] => {
          const vars = { RepresentationID: id, Bandwidth: bandwidth };
          if (st && st.media) {
            const timescale = Number(st.timescale ?? 1);
            const startNumber = Number(st.startNumber ?? 1);
            const init = st.initialization ? { url: resolveUrl(fillTemplate(String(st.initialization), vars), repBase) } : null;
            const segs: Segment[] = [];
            const timeline = asArr<any>(st.SegmentTimeline?.S);
            let n = startNumber;
            if (timeline.length) {
              let t = 0;
              const pto = Number(st.presentationTimeOffset ?? 0);
              const end = pDur !== undefined ? pto + pDur * timescale : Infinity;
              timeline.forEach((s, i) => {
                if (s.t !== undefined) t = Number(s.t);
                const d = Number(s.d);
                let r = Number(s.r ?? 0);
                if (r < 0) {
                  const nextT = timeline[i + 1]?.t !== undefined ? Number(timeline[i + 1].t) : end;
                  r = Number.isFinite(nextT) ? Math.ceil((nextT - t) / d) - 1 : 0;
                }
                for (let k = 0; k <= r; k++) {
                  segs.push({ url: resolveUrl(fillTemplate(String(st.media), { ...vars, Number: n, Time: t }), repBase), seq: n, init, duration: d / timescale });
                  n++;
                  t += d;
                }
              });
            } else {
              const d = Number(st.duration);
              if (!d) throw new StreamError("unsupported", "SegmentTemplate without duration or SegmentTimeline");
              if (pDur === undefined) throw new StreamError("unsupported", "cannot tell how many segments there are (no period/presentation duration)");
              const count = Math.ceil((pDur * timescale) / d - 1e-9);
              for (let k = 0; k < count; k++) segs.push({ url: resolveUrl(fillTemplate(String(st.media), { ...vars, Number: n, Time: k * d }), repBase), seq: n++, init, duration: d / timescale });
            }
            return segs;
          }
          if (sl) {
            const ini = sl.Initialization;
            const init = ini ? { url: ini.sourceURL ? resolveUrl(ini.sourceURL, repBase) : repBase, range: ini.range } : null;
            return asArr<any>(sl.SegmentURL).map((s, k) => ({ url: s.media ? resolveUrl(s.media, repBase) : repBase, range: s.mediaRange, seq: k, init }));
          }
          // SegmentBase / plain BaseURL: one self-contained file
          return [{ url: repBase, seq: 0, init: null, duration: pDur }];
        };
        reps.push({ id, bandwidth, width: Number(rep.width ?? as.width) || undefined, height: Number(rep.height ?? as.height) || undefined, codecs, kind, lang: as.lang, build });
      }
    }
    perPeriod.push(reps);
  });
  // flatten: periods are concatenated by choosing, per period, the rep at the same quality rank
  if (perPeriod.length <= 1) return { reps: perPeriod[0] ?? [], live, duration: total, drm };
  const first = perPeriod[0];
  const merged: DashRep[] = first.map((r) => ({
    ...r,
    build: () => {
      const out: Segment[] = [];
      for (const reps of perPeriod) {
        const same = reps.filter((x) => x.kind === r.kind);
        if (!same.length) continue;
        const match = same.find((x) => x.id === r.id) ?? pickVariant(same, r.kind === "video" && r.height ? r.height : "best");
        out.push(...match.build());
      }
      return out;
    },
  }));
  return { reps: merged, live, duration: total, drm };
}

async function planDash(url: string, f: StreamFetcher, o: StreamOptions): Promise<Plan> {
  const r = await f.text(url);
  const { reps, live, duration, drm } = parseDash(r.text, r.url);
  if (drm) throw new StreamError("unsupported", "DRM-protected DASH stream (ContentProtection): not supported");
  if (live) throw new StreamError("unsupported", "live DASH (type=dynamic) is not supported; only on-demand manifests can be downloaded");
  const video = reps.filter((x) => x.kind === "video");
  const audio = reps.filter((x) => x.kind === "audio");
  const tracks: Track[] = [];
  let variant: any;
  if (video.length) {
    const v = pickVariant(video, o.quality);
    variant = { id: v.id, bandwidth: v.bandwidth, resolution: v.width ? `${v.width}x${v.height}` : undefined, codecs: v.codecs };
    const segs = v.build();
    tracks.push({ role: "main", segments: segs, ext: segs.length === 1 && !segs[0].init ? extOfUrl(segs[0].url, "mp4") : "mp4", info: variant });
  }
  if (audio.length && (o.audio !== false || !video.length)) {
    const a = audio.slice().sort((x, y) => y.bandwidth - x.bandwidth)[0];
    const segs = a.build();
    tracks.push({ role: video.length ? "audio" : "main", segments: segs, ext: segs.length === 1 && !segs[0].init ? extOfUrl(segs[0].url, "m4a") : "m4a", info: { id: a.id, bandwidth: a.bandwidth, codecs: a.codecs, language: a.lang } });
  }
  if (!tracks.length) throw new StreamError("not_found", "no audio/video representations in the manifest");
  return { type: "dash", tracks, live, audioOnly: !video.length, variant, variants: video.map((v) => ({ id: v.id, bandwidth: v.bandwidth, resolution: v.width ? `${v.width}x${v.height}` : undefined, codecs: v.codecs })), duration };
}
function extOfUrl(u: string, def: string) {
  return /\.([a-z0-9]{2,4})$/i.exec(new URL(u).pathname)?.[1]?.toLowerCase() ?? def;
}

// ------------------------------------------------------------------ download + assemble
async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>) {
  let i = 0;
  let failed: any = null;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (i < items.length && !failed) {
        const k = i++;
        try {
          await fn(items[k], k);
        } catch (e) {
          failed ??= e;
        }
      }
    }),
  );
  if (failed) throw failed;
}

function appendFile(dst: ReturnType<typeof createWriteStream>, src: string) {
  return new Promise<void>((res, rej) => {
    const rs = createReadStream(src);
    rs.on("error", rej);
    rs.on("end", () => res());
    rs.pipe(dst, { end: false });
  });
}

async function downloadTrack(t: Track, tmp: string, f: StreamFetcher, o: StreamOptions, budget: { bytes: number }) {
  const conc = Math.max(1, Math.min(16, o.concurrency ?? 6));
  const keys = new Map<string, Promise<Buffer>>();
  const inits = new Map<string, string>(); // init key -> file
  const initKey = (i: NonNullable<Segment["init"]>) => `${i.url}#${i.range ?? ""}`;
  // init segments first (distinct)
  const distinct = new Map<string, NonNullable<Segment["init"]>>();
  for (const s of t.segments) if (s.init) distinct.set(initKey(s.init), s.init);
  let k = 0;
  for (const [key, ini] of distinct) {
    const why = f.denied(ini.url);
    if (why) throw new StreamError("policy_denied", `${why} (${ini.url})`);
    const p = join(tmp, `${t.role}-init-${k++}`);
    budget.bytes += await f.toFile(ini.url, p, ini.range);
    inits.set(key, p);
  }
  const files: string[] = new Array(t.segments.length);
  await pool(t.segments, conc, async (s, i) => {
    const why = f.denied(s.url);
    if (why) throw new StreamError("policy_denied", `${why} (${s.url})`);
    const p = join(tmp, `${t.role}-${String(i).padStart(6, "0")}`);
    const n = await f.toFile(s.url, p, s.range);
    budget.bytes += n;
    if (budget.bytes > o.maxBytes) throw new StreamError("policy_denied", `stream exceeds maxDownloadBytes (${o.maxBytes})`);
    if (s.key) {
      let kp = keys.get(s.key.url);
      if (!kp) {
        const why2 = f.denied(s.key.url);
        if (why2) throw new StreamError("policy_denied", `${why2} (${s.key.url})`);
        kp = f.binary(s.key.url);
        keys.set(s.key.url, kp);
      }
      const key = await kp;
      if (key.length !== 16) throw new StreamError("internal", `AES-128 key has ${key.length} bytes (expected 16)`);
      const d = createDecipheriv("aes-128-cbc", key, s.key.iv!);
      writeFileSync(p, Buffer.concat([d.update(readFileSync(p)), d.final()]));
    }
    files[i] = p;
  });
  const out = join(tmp, `${t.role}.${t.ext}`);
  const ws = createWriteStream(out);
  let lastInit = "";
  for (let i = 0; i < t.segments.length; i++) {
    const s = t.segments[i];
    if (s.init) {
      const key = initKey(s.init);
      if (key !== lastInit) {
        await appendFile(ws, inits.get(key)!);
        lastInit = key;
      }
    }
    await appendFile(ws, files[i]);
    unlinkSync(files[i]);
  }
  await new Promise<void>((r) => ws.end(() => r()));
  return out;
}

function runFfmpeg(ffmpeg: string, args: string[]): Promise<{ ok: boolean; err: string }> {
  return new Promise((res) => {
    const p = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d).length > 8000 && (err = err.slice(-8000)));
    p.on("error", (e) => res({ ok: false, err: String(e) }));
    p.on("close", (code) => res({ ok: code === 0, err: err.trim() }));
  });
}
function move(src: string, dst: string) {
  try {
    renameSync(src, dst);
  } catch {
    copyFileSync(src, dst);
    unlinkSync(src);
  }
}

export async function downloadStream(url: string, type: "hls" | "dash", f: StreamFetcher, o: StreamOptions) {
  const why = f.denied(url);
  if (why) throw new StreamError("policy_denied", why);
  const plan = type === "hls" ? await planHls(url, f, o) : await planDash(url, f, o);
  const maxSeg = o.maxSegments ?? 50000;
  for (const t of plan.tracks) if (t.segments.length > maxSeg) throw new StreamError("policy_denied", `too many segments (${t.segments.length} > ${maxSeg})`);
  const tmp = join(o.dir, `.nohead-stream-${randomBytes(4).toString("hex")}`);
  mkdirSync(tmp, { recursive: true });
  const budget = { bytes: 0 };
  try {
    const outs: { role: string; file: string; ext: string }[] = [];
    for (const t of plan.tracks) outs.push({ role: t.role, file: await downloadTrack(t, tmp, f, o, budget), ext: t.ext });
    const ffmpeg = o.remux === false ? null : findFfmpeg();
    const files: string[] = [];
    let muxed = false;
    let note: string | undefined;
    if (ffmpeg) {
      const ext = plan.audioOnly ? "m4a" : "mp4";
      const dest = o.uniquify(join(o.dir, `${o.baseName}.${ext}`));
      const tmpOut = join(tmp, `out.${ext}`);
      const args: string[] = [];
      for (const x of outs) args.push("-i", x.file);
      args.push("-map", "0:v?", "-map", "0:a?");
      if (outs.length > 1) args.push("-map", "1:a?");
      args.push("-c", "copy", "-movflags", "+faststart", tmpOut);
      const r = await runFfmpeg(ffmpeg, args);
      if (r.ok && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
        move(tmpOut, dest);
        files.push(dest);
        muxed = true;
      } else note = `ffmpeg remux failed, kept the raw tracks: ${r.err.slice(0, 500)}`;
    } else note = o.remux === false ? "remux disabled: raw tracks kept" : "ffmpeg not found: raw tracks kept (install ffmpeg to get a single .mp4)";
    if (!muxed) {
      for (const x of outs) {
        const dest = o.uniquify(join(o.dir, `${o.baseName}${x.role === "audio" ? ".audio" : ""}.${x.ext}`));
        move(x.file, dest);
        files.push(dest);
      }
    }
    return {
      url,
      ok: true,
      method: "stream",
      stream_type: plan.type,
      path: files[0],
      files,
      bytes: files.reduce((n, p) => n + statSync(p).size, 0),
      downloaded_bytes: budget.bytes,
      segments: plan.tracks.reduce((n, t) => n + t.segments.length, 0),
      tracks: plan.tracks.map((t) => ({ role: t.role, segments: t.segments.length, encrypted: t.segments.some((s) => s.key) || undefined, ...t.info })),
      variant: plan.variant,
      variants: plan.variants,
      duration: plan.duration,
      muxed,
      ...(plan.live ? { live: true, note: "live playlist: only the segments listed right now were downloaded" } : {}),
      ...(note && !plan.live ? { note } : {}),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
