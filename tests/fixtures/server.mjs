// Local fixture server for E2E tests. Serves two origins (127.0.0.1 and localhost) on the same port.
import http from "node:http";
import { deflateSync, crc32 } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const STREAMS = join(dirname(fileURLToPath(import.meta.url)), "../.out/streams");
export const STREAM_KEY = Buffer.from("00112233445566778899aabbccddeeff", "hex");

/** Generates small real HLS/DASH streams with ffmpeg (cached in tests/.out/streams). Returns false without ffmpeg. */
export function makeStreams() {
  if (existsSync(join(STREAMS, ".done"))) return true;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
  } catch {
    return false;
  }
  rmSync(STREAMS, { recursive: true, force: true });
  const ff = (cwd, args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { cwd, stdio: ["ignore", "ignore", "inherit"] });
  const src = (size) => ["-f", "lavfi", "-i", `testsrc=size=${size}:rate=25`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "4"];
  const enc = ["-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-keyint_min", "25", "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k"];
  // 1) TS variants, the high one AES-128 encrypted (IV derived from the sequence number), master playlist
  const ts = join(STREAMS, "hls-ts");
  mkdirSync(ts, { recursive: true });
  writeFileSync(join(ts, "key.bin"), STREAM_KEY);
  writeFileSync(join(ts, "keyinfo"), `key.bin\n${join(ts, "key.bin")}\n`);
  ff(ts, [...src("320x180"), ...enc, "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod", "-hls_key_info_file", "keyinfo", "-hls_segment_filename", "hi_%03d.ts", "hi.m3u8"]);
  ff(ts, [...src("160x90"), ...enc, "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod", "-hls_segment_filename", "lo_%03d.ts", "lo.m3u8"]);
  writeFileSync(join(ts, "master.m3u8"), "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=160x90,CODECS=\"avc1.42c00c,mp4a.40.2\"\nlo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180,CODECS=\"avc1.42c00d,mp4a.40.2\"\nhi.m3u8\n");
  // 2) fMP4 video + separate audio rendition
  const fm = join(STREAMS, "hls-fmp4");
  mkdirSync(fm, { recursive: true });
  ff(fm, [...src("320x180"), ...enc, "-an", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "v_init.mp4", "-hls_segment_filename", "v_%03d.m4s", "v.m3u8"]);
  ff(fm, [...src("320x180"), ...enc, "-vn", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "a_init.mp4", "-hls_segment_filename", "a_%03d.m4s", "a.m3u8"]);
  writeFileSync(join(fm, "master.m3u8"), "#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"English\",LANGUAGE=\"en\",DEFAULT=YES,AUTOSELECT=YES,URI=\"a.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x180,CODECS=\"avc1.42c00d,mp4a.40.2\",AUDIO=\"aud\"\nv.m3u8\n");
  // 3) single-file TS with EXT-X-BYTERANGE
  const br = join(STREAMS, "hls-byterange");
  mkdirSync(br, { recursive: true });
  ff(br, [...src("320x180"), ...enc, "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod", "-hls_flags", "single_file", "media.m3u8"]);
  // 4) DASH: two video representations + audio, SegmentTemplate with SegmentTimeline
  const da = join(STREAMS, "dash");
  mkdirSync(da, { recursive: true });
  ff(da, [...src("320x180"), "-map", "0:v", "-map", "0:v", "-map", "1:a", ...enc, "-s:v:0", "320x180", "-b:v:0", "500k", "-s:v:1", "160x90", "-b:v:1", "150k", "-f", "dash", "-seg_duration", "1", "-use_template", "1", "-use_timeline", "1", "-init_seg_name", "init-$RepresentationID$.m4s", "-media_seg_name", "chunk-$RepresentationID$-$Number%05d$.m4s", "-adaptation_sets", "id=0,streams=v id=1,streams=a", "manifest.mpd"]);
  writeFileSync(join(STREAMS, ".done"), "");
  return true;
}
const STREAM_MIME = { ".m3u8": "application/vnd.apple.mpegurl", ".mpd": "application/dash+xml", ".ts": "video/mp2t", ".m4s": "video/iso.segment", ".mp4": "video/mp4", ".bin": "application/octet-stream" };

const CANVAS = (port) => `<!doctype html><html><head><meta charset="utf-8"><title>Fixture Canvas</title>
<style>html,body{margin:0;height:100%;overflow:hidden}canvas{position:fixed;left:0;top:0;width:100vw;height:100vh;display:block}#log{position:fixed;right:8px;top:8px;width:340px;font:12px monospace;background:#fffd;white-space:pre}iframe{position:fixed;left:20px;bottom:20px;width:300px;height:150px;border:2px solid #333}</style></head><body>
<canvas id="c"></canvas><div id="log">ready</div>
<iframe id="xf" src="http://localhost:${port}/canvas-frame.html"></iframe>
<script>
const c = document.getElementById("c"), log = document.getElementById("log");
window.events = [];
const rec = (s) => { window.events.push(s); log.textContent = window.events.slice(-12).join("\\n"); };
const ctx = c.getContext("2d");
function draw(){ c.width = innerWidth; c.height = innerHeight; ctx.fillStyle = "#246"; ctx.fillRect(0,0,c.width,c.height); }
draw(); addEventListener("resize", draw);
for (const t of ["pointerdown","pointerup","click","dblclick","contextmenu"]) c.addEventListener(t, (e) => { if (t === "contextmenu") e.preventDefault(); rec(t+" "+Math.round(e.clientX)+","+Math.round(e.clientY)+" b"+e.button+" trusted:"+e.isTrusted); });
let moves = 0; c.addEventListener("pointermove", (e) => { if (e.buttons) { moves++; rec("dragmove "+Math.round(e.clientX)+","+Math.round(e.clientY)+" buttons"+e.buttons+" n"+moves); } });
c.addEventListener("wheel", (e) => { e.preventDefault(); rec("wheel "+Math.round(e.clientX)+","+Math.round(e.clientY)+" dy"+Math.round(e.deltaY)+" trusted:"+e.isTrusted); }, { passive: false });
addEventListener("message", (e) => { if (e.data && e.data.frame) rec("frame " + e.data.frame); });
fetch("/api/data.json?from=canvas").then(r=>r.json()).then(d=>rec("api "+d.hello));
fetch("/api/echo", { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({ q: "matterport" }) }).then(r=>r.text()).then(t=>rec("echo "+t));
</script></body></html>`;
const CANVAS_FRAME = `<!doctype html><html><body style="margin:0;background:#c84"><canvas id="f" style="width:100%;height:150px;display:block"></canvas>
<script>document.getElementById("f").addEventListener("click",(e)=>parent.postMessage({frame:"click "+Math.round(e.clientX)+","+Math.round(e.clientY)+" trusted:"+e.isTrusted},"*"));
fetch("/api/frame.json").then(r=>r.text());</script></body></html>`;

function png(w, h, rgb = [120, 80, 200]) {
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const BASIC = `<!doctype html><html><head><meta charset="utf-8"><title>Fixture Basic</title></head><body>
<h1>Fixture Heading</h1>
<p id="intro">Hello from the NoHeadless fixture.</p>
<button id="btn" onclick="document.getElementById('result').textContent='clicked:'+(++window.__clicks)">Press me</button>
<div id="result">not clicked</div>
<label for="name">Your name</label><input id="name" type="text" oninput="document.getElementById('echo').textContent=this.value">
<div id="echo"></div>
<label for="pw">Password</label><input id="pw" type="password" value="hunter2">
<select id="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>
<label><input id="agree" type="checkbox"> I agree</label>
<form id="f" onsubmit="event.preventDefault();document.getElementById('submitted').textContent='submitted:'+document.getElementById('q').value"><input id="q" name="q" placeholder="Search"><button type="submit">Go</button></form>
<div id="submitted"></div>
<div id="keys" tabindex="0" onkeydown="this.textContent='key:'+event.key">keys here</div>
<a href="/page2.html">Go to page 2</a>
<div style="height:1500px"></div><p id="bottom">Bottom of page</p>
<script>window.__clicks=0; console.log("fixture-log", 42); console.warn("fixture-warn");
document.body.insertAdjacentHTML("beforeend","<p id=dyn>dynamic-content-added-by-js</p>");
setTimeout(()=>document.body.insertAdjacentHTML("beforeend","<p id=late>late-element-appeared</p>"),1200);</script>
</body></html>`;

const PAGE2 = `<!doctype html><html><head><title>Fixture Page 2</title></head><body><h1>Second page</h1><a href="/basic.html">back</a>
<article><h2>Article title</h2>${"<p>Readable paragraph text for the readability extraction test. ".repeat(20)}</p></article></body></html>`;

const media = (port) => `<!doctype html><html><head><meta charset="utf-8"><title>Fixture Media</title>
<meta property="og:image" content="/img/og.png">
<meta name="twitter:image" content="/img/tw.png">
<link rel="icon" href="/img/icon.png">
<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"/media/ld.mp4","thumbnailUrl":"/img/ld-thumb.png"}</script>
<style>.bg{width:300px;height:100px;background-image:url("/img/bg.png")}</style>
</head><body>
<h1>Media fixture</h1>
<img id="plain" src="/img/plain.png" alt="plain image">
<img id="small" src="/img/tiny.png" alt="tiny">
<img id="responsive" src="/img/r-400.png" srcset="/img/r-400.png 400w, /img/r-800.png 800w, /img/r-1600.png 1600w" alt="responsive">
<picture><source type="image/webp" srcset="/img/pic.webp 1x"><img src="/img/pic.png" alt="picture"></picture>
<img class="lazy" data-src="/img/lazy.png" alt="lazy">
<div class="bg"></div>
<img src="http://localhost:${port}/img/cross.png" alt="cross origin">
<img src="/img/hidden.png" style="display:none" alt="hidden">
<div id="gallery"><img src="/img/g1.png" alt="g1"><img src="/img/g2.png" alt="g2"></div>
<video id="vid" poster="/img/poster.png" controls preload="none"><source src="/media/clip.mp4" type="video/mp4"><source src="/media/clip.webm" type="video/webm"><track src="/media/subs.vtt" kind="subtitles"></video>
<audio src="/media/song.mp3" preload="none"></audio>
<a href="/files/report.pdf">Report PDF</a>
<a href="/files/archive.zip">Archive</a>
<a href="/files/big.zip">Big archive</a>
<a href="/files/tool.exe">Executable</a>
<a href="/page2.html">not media</a>
<a href="/protected/secret.png">Protected image</a>
<iframe width="200" height="100" src="https://www.youtube.com/embed/dQw4w9WgXcQ" title="yt"></iframe>
<div style="height:2000px"></div>
<img id="far" loading="lazy" src="/img/far.png" alt="far below">
<script>
document.cookie = "auth=letmein; path=/";
fetch("/stream/master.m3u8").then(r=>r.text());
fetch("/stream/manifest.mpd").then(r=>r.text());
</script>
</body></html>`;

const SIZES = { "plain.png": [640, 480], "tiny.png": [16, 16], "r-400.png": [400, 300], "r-800.png": [800, 600], "r-1600.png": [1600, 1200], "pic.png": [500, 500], "lazy.png": [700, 400], "bg.png": [300, 100], "cross.png": [320, 240], "hidden.png": [200, 200], "g1.png": [900, 600], "g2.png": [100, 100], "poster.png": [1280, 720], "og.png": [1200, 630], "tw.png": [1200, 600], "icon.png": [32, 32], "ld-thumb.png": [480, 270], "far.png": [1000, 1000] };
const BIG = 60 * 1024 * 1024;

export function start(port = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    const send = (code, type, body, extra = {}) => {
      res.writeHead(code, { "content-type": type, "content-length": Buffer.byteLength(body), "cache-control": "no-store", ...extra });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    if (p === "/" || p === "/basic.html") return send(200, "text/html; charset=utf-8", BASIC);
    if (p === "/page2.html") return send(200, "text/html; charset=utf-8", PAGE2);
    if (p === "/canvas.html") return send(200, "text/html; charset=utf-8", CANVAS(server.address().port));
    if (p === "/canvas-frame.html") return send(200, "text/html; charset=utf-8", CANVAS_FRAME);
    if (p === "/api/data.json") return send(200, "application/json", JSON.stringify({ hello: "world", items: [1, 2, 3], from: url.searchParams.get("from") }));
    if (p === "/api/frame.json") return send(200, "application/json", JSON.stringify({ frame: true }), { "access-control-allow-origin": "*" });
    if (p === "/api/echo" && req.method === "POST") {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => send(200, "application/json", JSON.stringify({ echoed: JSON.parse(b || "null") })));
      return;
    }
    if (p.startsWith("/streams/")) {
      const rel = normalize(decodeURIComponent(p.slice(9)));
      if (rel.startsWith("..")) return send(400, "text/plain", "bad path");
      // the AES key needs the fixture's auth cookie: proves keys go through the browser session
      if (rel.endsWith("key.bin") && !(req.headers.cookie || "").includes("auth=letmein")) return send(403, "text/plain", "forbidden");
      const f = join(STREAMS, rel);
      if (!existsSync(f)) return send(404, "text/plain", "not found");
      const data = readFileSync(f);
      const type = STREAM_MIME[extname(f)] ?? "application/octet-stream";
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      if (m) {
        const start = Number(m[1]), end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
        const part = data.subarray(start, end + 1);
        res.writeHead(206, { "content-type": type, "content-length": part.length, "content-range": `bytes ${start}-${end}/${data.length}`, "accept-ranges": "bytes", "cache-control": "no-store" });
        return res.end(req.method === "HEAD" ? undefined : part);
      }
      return send(200, type, data, { "accept-ranges": "bytes" });
    }
    if (p === "/media.html") return send(200, "text/html; charset=utf-8", media(server.address().port));
    if (p.startsWith("/img/")) {
      const name = p.slice(5);
      if (name.endsWith(".webp")) return send(200, "image/webp", Buffer.from("RIFF\0\0\0\0WEBPVP8 "));
      const [w, h] = SIZES[name] ?? [10, 10];
      return send(200, "image/png", png(w, h));
    }
    if (p === "/protected/secret.png") {
      if (!(req.headers.cookie || "").includes("auth=letmein")) return send(403, "text/plain", "forbidden");
      return send(200, "image/png", png(77, 77, [10, 200, 10]));
    }
    if (p.endsWith(".mp4")) return send(200, "video/mp4", Buffer.alloc(4096, 1));
    if (p.endsWith(".webm")) return send(200, "video/webm", Buffer.alloc(2048, 2));
    if (p.endsWith(".mp3")) return send(200, "audio/mpeg", Buffer.alloc(3000, 3));
    if (p.endsWith(".vtt")) return send(200, "text/vtt", "WEBVTT\n\n00:00.000 --> 00:01.000\nhi\n");
    if (p === "/files/report.pdf") return send(200, "application/pdf", "%PDF-1.4\n% fixture\n");
    if (p === "/files/archive.zip") return send(200, "application/zip", Buffer.alloc(12345, 7));
    if (p === "/files/tool.exe") return send(200, "application/octet-stream", "MZ");
    if (p === "/files/big.zip") {
      res.writeHead(200, { "content-type": "application/zip", "content-length": BIG });
      if (req.method === "HEAD") return res.end();
      const chunk = Buffer.alloc(1024 * 1024, 9);
      let sent = 0;
      const pump = () => {
        while (sent < BIG) {
          sent += chunk.length;
          if (!res.write(chunk)) return res.once("drain", pump);
        }
        res.end();
      };
      return pump();
    }
    if (p === "/stream/master.m3u8") return send(200, "application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n");
    if (p === "/stream/manifest.mpd") return send(200, "application/dash+xml", `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"/>`);
    send(404, "text/plain", "not found");
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await start(Number(process.argv[2] ?? 8765));
  console.log(`fixtures on http://127.0.0.1:${s.address().port}/`);
}
