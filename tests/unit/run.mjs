// Unit tests (no browser): stream manifest parsing + download assembly, profile path mapping.
// usage: node tests/unit/run.mjs
import { build } from "../../packages/host/node_modules/esbuild/lib/main.js";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { start, makeStreams } from "../fixtures/server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const out = join(root, "tests/.out/unit");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({ entryPoints: { streams: join(root, "packages/host/src/streams.ts"), profiles: join(root, "packages/host/src/profiles.ts") }, outdir: out, bundle: true, platform: "node", format: "esm", outExtension: { ".js": ".mjs" }, logLevel: "warning" });
const S = await import(pathToFileURL(join(out, "streams.mjs")));
const P = await import(pathToFileURL(join(out, "profiles.mjs")));

let failed = 0, total = 0;
const test = async (name, fn) => {
  total++;
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}: ${e.message}`);
  }
};
const eq = (a, b, msg = "") => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};

console.log("profiles");
await test("default user data dirs (macOS / Windows / Linux)", () => {
  const env = { LOCALAPPDATA: "C:/Users/u/AppData/Local" };
  eq(P.defaultUserDataDir("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "darwin", "/Users/u", env), "/Users/u/Library/Application Support/Google/Chrome");
  eq(P.defaultUserDataDir("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "darwin", "/Users/u", env), "/Users/u/Library/Application Support/BraveSoftware/Brave-Browser");
  eq(P.defaultUserDataDir("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "win32", "C:/Users/u", env).replace(/\\/g, "/"), "C:/Users/u/AppData/Local/Google/Chrome/User Data");
  eq(P.defaultUserDataDir("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "win32", "C:/Users/u", env).replace(/\\/g, "/"), "C:/Users/u/AppData/Local/Microsoft/Edge/User Data");
  eq(P.defaultUserDataDir("C:\\Windows\\System32\\cmd.exe", "win32", "C:/Users/u", env), null);
  eq(P.defaultUserDataDir("/opt/google/chrome/chrome", "linux", "/home/u", {}), "/home/u/.config/google-chrome");
  eq(P.defaultUserDataDir("/usr/lib/chromium/chromium", "linux", "/home/u", {}), "/home/u/.config/chromium");
  eq(P.defaultUserDataDir("/snap/chromium/2890/usr/lib/chromium-browser/chrome", "linux", "/home/u", {}), "/home/u/snap/chromium/common/chromium");
  eq(P.defaultUserDataDir("/opt/brave.com/brave/brave", "linux", "/home/u", { XDG_CONFIG_HOME: "/x" }), "/x/BraveSoftware/Brave-Browser");
  eq(P.defaultUserDataDir("/bin/sh", "linux", "/home/u", {}), null);
});
await test("profile discovery by nonce + sibling labels", () => {
  const udd = join(out, "udd");
  const ext = "amcdhkjfegbidmhhpdcclohboikacnim";
  const mk = (d, content) => {
    mkdirSync(join(udd, d, "Local Extension Settings", ext), { recursive: true });
    writeFileSync(join(udd, d, "Local Extension Settings", ext, "000003.log"), Buffer.from(content, "latin1"));
  };
  mk("Default", '\x00\x01nhLabel\x06"main"\x00nhState{}');
  mk("Profile 1", "\x00nhProbe\x10\"nhprobe-abc123\"\x00");
  mk("Profile 2", "\x00nhLabel\x04null");
  mkdirSync(join(udd, "System Profile"), { recursive: true });
  eq(P.findProfileByNonce(udd, ext, "nhprobe-abc123"), "Profile 1");
  eq(P.findProfileByNonce(udd, ext, "nhprobe-missing"), null);
  eq(P.siblingProfiles(udd, ext, "Profile 1").sort(), [["Default", "main"], ["Profile 2", null]]);
});

console.log("streams");
await test("HLS parse: byterange, AES IV from sequence, map", () => {
  const m = S.parseHls(`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\n#EXT-X-MAP:URI="init.mp4",BYTERANGE="100@0"\n#EXTINF:2,\n#EXT-X-BYTERANGE:500@100\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:300\nall.mp4\n#EXT-X-ENDLIST\n`, "https://h/x/media.m3u8").media;
  eq(m.segments.map((s) => [s.url, s.range, s.seq]), [["https://h/x/all.mp4", "100-599", 7], ["https://h/x/all.mp4", "600-899", 8]]);
  eq(m.segments[1].key.iv.toString("hex"), "00000000000000000000000000000008");
  eq(m.segments[0].init, { url: "https://h/x/init.mp4", range: "0-99" });
  eq([m.endList, m.duration], [true, 4]);
});
await test("HLS parse: DRM refused", () => {
  let err;
  try {
    S.parseHls(`#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\na.ts\n`, "https://h/");
  } catch (e) {
    err = e;
  }
  eq(err?.code, "unsupported");
});
await test("DASH parse: $Number$ template without timeline, BaseURL chain, DRM flag", () => {
  const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S"><BaseURL>https://cdn/v/</BaseURL><Period><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1000" height="720" width="1280"><BaseURL>hd/</BaseURL><SegmentTemplate media="s-$Number%03d$.m4s" initialization="i.mp4" duration="4" timescale="1" startNumber="0"/></Representation></AdaptationSet></Period></MPD>`;
  const r = S.parseDash(mpd, "https://h/m.mpd");
  eq(r.drm, false);
  const segs = r.reps[0].build();
  eq(segs.map((s) => s.url), ["https://cdn/v/hd/s-000.m4s", "https://cdn/v/hd/s-001.m4s", "https://cdn/v/hd/s-002.m4s"]);
  eq(segs[0].init.url, "https://cdn/v/hd/i.mp4");
  const drm = S.parseDash(mpd.replace("<Representation", '<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/><Representation'), "https://h/m.mpd");
  eq(drm.drm, true);
});
await test("DASH parse: SegmentTimeline with r=-1 and SegmentList ranges", () => {
  const t = S.parseDash(`<MPD type="static" mediaPresentationDuration="PT6S"><Period><AdaptationSet contentType="audio"><Representation id="a" bandwidth="1"><SegmentTemplate timescale="1000" media="a-$Time$.m4s"><SegmentTimeline><S t="0" d="2000" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`, "https://h/m.mpd");
  eq(t.reps[0].build().map((s) => s.url.split("/").pop()), ["a-0.m4s", "a-2000.m4s", "a-4000.m4s"]);
  const l = S.parseDash(`<MPD type="static"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1"><BaseURL>f.mp4</BaseURL><SegmentList><Initialization range="0-99"/><SegmentURL mediaRange="100-199"/><SegmentURL mediaRange="200-299"/></SegmentList></Representation></AdaptationSet></Period></MPD>`, "https://h/m.mpd");
  const segs = l.reps[0].build();
  eq(segs.map((s) => [s.url, s.range]), [["https://h/f.mp4", "100-199"], ["https://h/f.mp4", "200-299"]]);
  eq(segs[0].init, { url: "https://h/f.mp4", range: "0-99" });
});
await test("download + decrypt + remux against fixtures (needs ffmpeg)", async () => {
  if (!makeStreams()) return console.log("    (skipped: no ffmpeg)");
  const srv = await start(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const f = {
    text: async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`${r.status} ${u}`); return { url: r.url, text: await r.text() }; },
    binary: async (u) => { const r = await fetch(u, { headers: { cookie: "auth=letmein" } }); if (!r.ok) throw new Error(String(r.status)); return Buffer.from(await r.arrayBuffer()); },
    toFile: async (u, p, range) => { const r = await fetch(u, range ? { headers: { range: "bytes=" + range } } : {}); if (!r.ok) throw new Error(`${r.status} ${u}`); const b = Buffer.from(await r.arrayBuffer()); writeFileSync(p, b); return b.length; },
    denied: () => null,
  };
  const dir = join(out, "dl");
  mkdirSync(dir, { recursive: true });
  try {
    for (const [name, u, type, q] of [["ts", "/streams/hls-ts/master.m3u8", "hls"], ["fmp4", "/streams/hls-fmp4/master.m3u8", "hls"], ["br", "/streams/hls-byterange/media.m3u8", "hls"], ["dash", "/streams/dash/manifest.mpd", "dash"], ["dash90", "/streams/dash/manifest.mpd", "dash", 100]]) {
      const r = await S.downloadStream(base + u, type, f, { dir, baseName: name, quality: q, maxBytes: 1e9, uniquify: (p) => p });
      const info = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,height:format=duration", "-of", "json", r.path], { encoding: "utf8" }));
      eq(info.streams.map((s) => s.codec_type).sort(), ["audio", "video"], name);
      eq(info.streams.find((s) => s.codec_type === "video").height, q ? 90 : 180, name);
      if (Math.abs(Number(info.format.duration) - 4) > 0.3) throw new Error(`${name} duration ${info.format.duration}`);
    }
    let err;
    try {
      await S.downloadStream(base + "/streams/dash/manifest.mpd", "dash", f, { dir, baseName: "x", maxBytes: 1000, uniquify: (p) => p });
    } catch (e) {
      err = e;
    }
    eq(err?.code, "policy_denied", "maxBytes");
  } finally {
    srv.close();
  }
});

console.log(`\n${total - failed}/${total} passed`);
process.exit(failed ? 1 : 0);
