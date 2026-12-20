// E2E tests: drive real browsers through `nohead mcp` (MCP over stdio) against local fixtures.
// usage: node tests/e2e/run.mjs [--browser chrome|firefox] [--only substring]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileP = promisify(execFile);
import { existsSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { start, makeStreams } from "../fixtures/server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const NOHEAD = join(root, "packages/host/dist/nohead.mjs");
const args = process.argv.slice(2);
const arg = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const only = arg("--only");
const CONFIG = join(process.env.NOHEAD_HOME || join(homedir(), ".nohead"), "config.json");

async function mcpClient(browser, session) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [NOHEAD, "mcp", "--browser", browser, ...(session ? ["--session", session] : [])], env: { ...process.env }, stderr: "inherit" });
  const client = new Client({ name: "nohead-e2e", version: "0.0.0" });
  await client.connect(transport);
  const call = async (name, a = {}) => {
    const r = await client.callTool({ name, arguments: a }, undefined, { timeout: 180000 });
    const t = r.content?.find((c) => c.type === "text")?.text;
    if (r.isError) {
      const e = new Error(t);
      e.code = t?.split(":")[0];
      throw e;
    }
    if (r.content?.[0]?.type === "image") return { image: r.content[0], text: r.content.find((c) => c.type === "text")?.text };
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  };
  return { client, call, close: () => client.close() };
}

function assert(c, msg) {
  if (!c) throw new Error("assertion failed: " + msg);
}
const has = (s, sub) => assert(String(s).includes(sub), `expected to contain ${JSON.stringify(sub)}; got: ${String(s).slice(0, 300)}`);
const lacks = (s, sub) => assert(!String(s).includes(sub), `expected NOT to contain ${JSON.stringify(sub)}`);
const refOf = (snap, label) => {
  const line = snap.split("\n").find((l) => l.includes(label) && l.includes("[ref="));
  assert(line, `no ref line for ${label}`);
  return /\[ref=(e\d+)\]/.exec(line)[1];
};

async function suite(browser, base) {
  const results = [];
  const A = await mcpClient(browser);
  const { call } = A;
  const test = async (name, fn) => {
    if (only && !name.includes(only)) return;
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - t0 });
      console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
    } catch (e) {
      results.push({ name, ok: false, error: e.message });
      console.log(`  ✗ ${name}: ${e.message.slice(0, 400)}`);
    }
  };
  let snap = "";
  const resnap = async () => (snap = await call("snapshot"));
  const text = async () => (await call("get_content", { format: "text" })).toString();

  await test("browsers_list", async () => {
    const r = await call("browsers_list");
    assert(r.browsers.some((b) => b.browser === browser), JSON.stringify(r));
  });
  await test("tab_open + snapshot", async () => {
    const r = await call("tab_open", { url: `${base}/basic.html` });
    assert(r.tab.id && r.tab.owner, JSON.stringify(r));
    await resnap();
    has(snap, 'heading "Fixture Heading" [level=1]');
    has(snap, 'button "Press me" [ref=');
    has(snap, "untrusted-page-content");
  });
  await test("password masked in snapshot", async () => {
    has(snap, '"••••"');
    lacks(snap, "hunter2");
  });
  await test("click", async () => {
    await call("click", { ref: refOf(snap, 'button "Press me"') });
    has(await text(), "clicked:1");
  });
  await test("click via selector", async () => {
    await call("click", { selector: "#btn" });
    has(await text(), "clicked:2");
  });
  await test("type", async () => {
    await call("type", { ref: refOf(snap, 'textbox "Your name"'), text: "Alice" });
    has(await text(), "Alice");
    await call("type", { ref: refOf(snap, 'textbox "Your name"'), text: "Bob", clear: true });
    const t = await text();
    has(t, "Bob");
    lacks(t, "AliceBob");
  });
  await test("select_option", async () => {
    await call("select_option", { ref: refOf(snap, "combobox"), values: ["Blue"] });
    await resnap();
    has(snap, 'value="Blue"');
  });
  await test("fill_form checkbox", async () => {
    await call("fill_form", { fields: [{ ref: refOf(snap, 'checkbox "I agree"'), value: true, type: "checkbox" }] });
    await resnap();
    has(snap, 'checkbox "I agree" [ref=');
    assert(snap.split("\n").find((l) => l.includes('checkbox "I agree"')).includes("[checked]"), "checkbox not checked");
  });
  await test("type + submit (Enter)", async () => {
    await call("type", { ref: refOf(snap, 'textbox "Search"'), text: "hello", submit: true });
    await call("wait_for", { text: "submitted:hello", timeout: 5000 });
  });
  await test("press_key", async () => {
    await call("press_key", { ref: refOf(snap, "keys here"), key: "x" });
    has(await text(), "key:x");
  });
  await test("wait_for late element", async () => {
    await call("wait_for", { text: "late-element-appeared", timeout: 8000 });
  });
  await test("wait_for timeout", async () => {
    let err;
    try {
      await call("wait_for", { text: "never-appears-xyz", timeout: 800 });
    } catch (e) {
      err = e;
    }
    assert(err && /timeout/.test(err.message), "expected timeout");
  });
  await test("get_html rendered vs source", async () => {
    const r = await call("get_html", {});
    has(r, "dynamic-content-added-by-js");
    const s = await call("get_html", { mode: "source" });
    has(s, "insertAdjacentHTML");
    lacks(s, "<p id=\"dyn\">");
    const st = await call("get_html", { strip: true, selector: "body" });
    lacks(st, "<script");
    const tmp = join(root, "tests/.out");
    mkdirSync(tmp, { recursive: true });
    const saved = await call("get_html", { save_to: join(tmp, `page-${browser}.html`) });
    assert(existsSync(saved.saved) && saved.bytes > 500, "save_to failed");
  });
  await test("console_logs", async () => {
    const r = await call("console_logs", {});
    assert(r.logs.some((l) => l.text.includes("fixture-log 42")), JSON.stringify(r).slice(0, 300));
    assert(r.logs.some((l) => l.level === "warn"), "no warn");
  });
  await test("network_log", async () => {
    const r = await call("network_log", {});
    assert(r.entries.some((e) => e.url.endsWith("/basic.html")), JSON.stringify(r).slice(0, 300));
  });
  await test("screenshot viewport/element/full", async () => {
    const v = await call("screenshot", {});
    assert(v.image?.mimeType === "image/png" && v.image.data.length > 1000, "viewport");
    const e = await call("screenshot", { selector: "#btn" });
    assert(e.image && e.image.data.length < v.image.data.length, "element shot should be smaller");
    const tmp = join(root, "tests/.out");
    const f = await call("screenshot", { full_page: true, save_to: join(tmp, `full-${browser}.png`) });
    assert(statSync(f.saved).size > 1000, "full page");
  });
  await test("scroll", async () => {
    const r = await call("scroll", { to: "bottom" });
    assert(r.scrollY > 500, JSON.stringify(r));
    await call("scroll", { to: "top" });
  });
  await test("navigate + back/forward", async () => {
    const r = await call("navigate", { url: `${base}/page2.html` });
    assert(r.url.endsWith("/page2.html"), JSON.stringify(r));
    const b = await call("back");
    assert(b.url.endsWith("/basic.html"), JSON.stringify(b));
    const f = await call("forward");
    assert(f.url.endsWith("/page2.html"), JSON.stringify(f));
  });
  await test("get_content markdown/links", async () => {
    const md = await call("get_content", {});
    has(md, "Readable paragraph text");
    const links = await call("get_content", { format: "links" });
    assert(links.links.some((l) => l.href.endsWith("/basic.html")), "links");
  });
  await test("stale ref after navigation", async () => {
    let err;
    try {
      await call("click", { ref: "e1" });
    } catch (e) {
      err = e;
    }
    assert(err && /stale_ref/.test(err.message), "expected stale_ref, got " + err?.message);
  });
  await test("evaluate denied by policy", async () => {
    let err;
    try {
      await call("evaluate", { expression: "1+1" });
    } catch (e) {
      err = e;
    }
    assert(err && /policy_denied/.test(err.message), "expected policy_denied");
  });
  await test("evaluate allowed", async () => {
    const orig = existsSync(CONFIG) ? readFileSync(CONFIG, "utf8") : null;
    try {
      writeFileSync(CONFIG, JSON.stringify({ ...(orig ? JSON.parse(orig) : {}), allowEvaluate: true }, null, 2));
      const r = await call("evaluate", { expression: "document.title + ':' + (6*7)" });
      assert(r.value === "Fixture Page 2:42", JSON.stringify(r));
    } finally {
      if (orig !== null) writeFileSync(CONFIG, orig);
    }
  });
  await test("navigate blocked scheme", async () => {
    let err;
    try {
      await call("navigate", { url: "javascript:alert(1)" });
    } catch (e) {
      err = e;
    }
    assert(err && /policy_denied/.test(err.message), "expected policy_denied");
  });

  // ---------------- media
  let media;
  await test("list_media all kinds", async () => {
    await call("navigate", { url: `${base}/media.html` });
    await call("wait_for", { text: "Media fixture" });
    await new Promise((r) => setTimeout(r, 500));
    media = await call("list_media", { scroll_to_load: true });
    const kinds = new Set(media.items.map((i) => i.kind));
    for (const k of ["image", "video", "audio", "document", "archive", "stream", "embed"]) assert(kinds.has(k), `missing kind ${k}: ${[...kinds]}`);
    const urls = media.items.map((i) => i.url);
    for (const u of ["/img/og.png", "/img/tw.png", "/img/icon.png", "/media/ld.mp4", "/img/ld-thumb.png", "/img/bg.png", "/img/lazy.png", "/img/poster.png", "/media/clip.mp4", "/media/clip.webm", "/media/song.mp3", "/files/report.pdf", "/img/pic.webp", "/img/far.png"]) assert(urls.some((x) => x.endsWith(u)), `missing ${u}`);
    const yt = media.items.find((i) => i.kind === "embed");
    assert(yt.platform === "youtube" && yt.embed_id === "dQw4w9WgXcQ", JSON.stringify(yt));
  });
  await test("stream detection (HLS + DASH)", async () => {
    const r = await call("list_media", { kind: ["stream"] });
    const types = r.items.map((i) => i.stream_type).sort();
    assert(types.includes("hls") && types.includes("dash"), JSON.stringify(r.items));
    assert(r.note?.includes("detection-only"), "note");
  });
  await test("srcset best vs all", async () => {
    const best = await call("list_media", { source: ["dom"], url_regex: "/img/r-" });
    assert(best.items.length === 1 && best.items[0].url.endsWith("r-1600.png"), JSON.stringify(best.items.map((i) => i.url)));
    const all = await call("list_media", { source: ["dom"], url_regex: "/img/r-", best_srcset: false });
    assert(all.items.length === 3, JSON.stringify(all.items.map((i) => i.url)));
  });
  await test("filter min_width", async () => {
    const r = await call("list_media", { kind: ["image"], source: ["dom"], min_width: 600 });
    const names = r.items.map((i) => i.url.split("/").pop());
    for (const n of ["plain.png", "g1.png", "r-1600.png"]) assert(names.includes(n), `missing ${n} in ${names}`);
    for (const n of ["tiny.png", "g2.png"]) assert(!names.includes(n), `unexpected ${n}`);
  });
  await test("filter same_origin / domain", async () => {
    const so = await call("list_media", { kind: ["image"], same_origin: true });
    assert(!so.items.some((i) => i.url.includes("localhost")), "same_origin");
    const d = await call("list_media", { domain_include: ["localhost"] });
    assert(d.items.length >= 1 && d.items.every((i) => i.url.includes("localhost")), JSON.stringify(d.items.map((i) => i.url)));
    const ex = await call("list_media", { domain_exclude: ["youtube.com"], kind: ["embed"] });
    assert(ex.items.length === 0, "domain_exclude");
  });
  await test("filter visible_only / in_scope / regex / ext", async () => {
    const v = await call("list_media", { kind: ["image"], source: ["dom"], visible_only: true });
    assert(!v.items.some((i) => i.url.endsWith("hidden.png")), "hidden included");
    const all = await call("list_media", { kind: ["image"], source: ["dom"] });
    assert(all.items.some((i) => i.url.endsWith("hidden.png")), "hidden missing without filter");
    const s = await call("list_media", { in_scope: "#gallery" });
    assert(s.items.length === 2, JSON.stringify(s.items.map((i) => i.url)));
    const re = await call("list_media", { url_regex: "g[12]\\.png$", source: ["dom"] });
    assert(re.items.length === 2, "regex");
    const pdf = await call("list_media", { ext: ["pdf"] });
    assert(pdf.items.length === 1 && pdf.items[0].kind === "document", "ext");
    const mime = await call("list_media", { mime: ["video/*"], source: ["dom"] });
    assert(mime.items.some((i) => i.url.endsWith("clip.webm")), "mime");
  });
  await test("filter sources (css/lazy/meta)", async () => {
    const css = await call("list_media", { source: ["css"] });
    assert(css.items.some((i) => i.url.endsWith("/img/bg.png") && i.source === "css"), "css");
    const meta = await call("list_media", { source: ["meta"] });
    assert(meta.items.length >= 5 && meta.items.every((i) => i.source === "meta"), "meta");
    assert(media.items.some((i) => i.url.endsWith("/img/lazy.png") && i.source === "lazy"), "lazy");
  });
  await test("filter min_bytes (HEAD probe)", async () => {
    const r = await call("list_media", { kind: ["archive"], min_bytes: 10000 });
    const names = r.items.map((i) => i.url.split("/").pop()).sort();
    assert(JSON.stringify(names) === JSON.stringify(["archive.zip", "big.zip"]), JSON.stringify(names));
    const mx = await call("list_media", { kind: ["archive"], max_bytes: 20000 });
    assert(mx.items.length === 1 && mx.items[0].url.endsWith("archive.zip"), "max_bytes");
  });
  await test("pagination limit/cursor", async () => {
    const p1 = await call("list_media", { limit: 3 });
    assert(p1.items.length === 3 && p1.next_cursor === 3 && p1.total > 3, JSON.stringify({ n: p1.items.length, c: p1.next_cursor }));
    const p2 = await call("list_media", { limit: 3, cursor: 3 });
    assert(p2.items[0].url !== p1.items[0].url, "cursor");
  });
  await test("download_media (fetch, cookies, browser path, policy)", async () => {
    const pol = JSON.parse(readFileSync(CONFIG, "utf8"));
    const baseDir = (pol.downloadDir || "~/Downloads/nohead").replace(/^~/, homedir());
    const sub = `e2e-${browser}-${Date.now()}`;
    const urls = ["/files/report.pdf", "/files/archive.zip", "/protected/secret.png", "/files/tool.exe", "/stream/master.m3u8", "/files/big.zip"].map((p) => base + p);
    const r = await call("download_media", { urls, dir: sub });
    const by = Object.fromEntries(r.results.map((x) => [x.url.split("/").pop(), x]));
    try {
      assert(by["report.pdf"].ok && by["report.pdf"].method === "fetch" && statSync(by["report.pdf"].path).size === 19, JSON.stringify(by["report.pdf"]));
      assert(by["archive.zip"].ok && statSync(by["archive.zip"].path).size === 12345, JSON.stringify(by["archive.zip"]));
      assert(by["secret.png"].ok && readFileSync(by["secret.png"].path).subarray(1, 4).toString() === "PNG", "cookie-protected download: " + JSON.stringify(by["secret.png"]));
      assert(!by["tool.exe"].ok && /blocked/.test(by["tool.exe"].error), "exe should be blocked");
      assert(!by["master.m3u8"].ok && !by["master.m3u8"].skipped, "broken stream fails: " + JSON.stringify(by["master.m3u8"]));
      assert(by["big.zip"].ok && by["big.zip"].method === "browser" && statSync(by["big.zip"].path).size === 60 * 1024 * 1024, JSON.stringify(by["big.zip"]));
      assert(by["big.zip"].path.startsWith(join(baseDir, sub)), "browser download moved into dir");
      // items from list_media work too
      const pdfs = await call("list_media", { ext: ["pdf"] });
      const r2 = await call("download_media", { items: pdfs.items, dir: sub });
      assert(r2.ok === 1 && r2.results[0].path.includes("report (1).pdf"), JSON.stringify(r2));
      let err;
      try {
        await call("download_media", { urls: [base + "/files/report.pdf"], dir: "../../escape" });
      } catch (e) {
        err = e;
      }
      assert(err && /policy_denied/.test(err.message), "path traversal");
    } finally {
      rmSync(join(baseDir, sub), { recursive: true, force: true });
    }
  });

  // ---------------- concurrency / isolation
  // ---------------- streams (HLS / DASH)
  await test("download_media streams (HLS ts+AES, fMP4+audio, byterange, DASH)", async () => {
    if (!makeStreams()) throw new Error("ffmpeg needed for stream fixtures");
    const pol = JSON.parse(readFileSync(CONFIG, "utf8"));
    const baseDir = (pol.downloadDir || "~/Downloads/nohead").replace(/^~/, homedir());
    const sub = `e2e-streams-${browser}-${Date.now()}`;
    const probe = (f) => execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,height:format=duration", "-of", "json", f], { encoding: "utf8" });
    try {
      const urls = ["/streams/hls-ts/master.m3u8", "/streams/hls-fmp4/master.m3u8", "/streams/hls-byterange/media.m3u8", "/streams/dash/manifest.mpd"].map((p) => base + p);
      const r = await call("download_media", { urls, dir: sub });
      assert(r.ok === 4, JSON.stringify(r.results.map((x) => x.error ?? x.path)));
      for (const x of r.results) {
        assert(x.method === "stream" && x.muxed && x.path.endsWith(".mp4"), JSON.stringify(x));
        const info = JSON.parse(probe(x.path));
        const types = info.streams.map((s) => s.codec_type).sort().join(",");
        assert(types === "audio,video", `${x.url}: streams ${types}`);
        assert(Math.abs(Number(info.format.duration) - 4) < 0.3, `${x.url}: duration ${info.format.duration}`);
        assert(info.streams.find((s) => s.codec_type === "video").height === 180, `${x.url}: best quality`);
      }
      assert(r.results[0].tracks[0].encrypted, "AES-128 track (key needs the browser cookie)");
      assert(r.results[1].tracks.length === 2 && r.results[3].tracks.length === 2, "separate audio tracks");
      const lo = await call("download_media", { urls: [base + "/streams/dash/manifest.mpd", base + "/streams/hls-ts/master.m3u8"], dir: sub, quality: "worst" });
      for (const x of lo.results) assert(JSON.parse(probe(x.path)).streams.find((s) => s.codec_type === "video").height === 90, "worst quality: " + JSON.stringify(x));
      const raw = await call("download_media", { urls: [base + "/streams/hls-fmp4/master.m3u8"], dir: sub, remux: false });
      assert(raw.results[0].files.length === 2 && !raw.results[0].muxed, JSON.stringify(raw.results[0]));
      const skip = await call("download_media", { urls: [base + "/streams/dash/manifest.mpd"], dir: sub, streams: "skip" });
      assert(skip.results[0].skipped, "streams: skip");
    } finally {
      rmSync(join(baseDir, sub), { recursive: true, force: true });
    }
  });

  // ---------------- coordinates (canvas / WebGL-style pages)
  const trustedExpected = browser === "chrome";
  const logText = async () => (await call("get_content", { format: "text", selector: "#log" })).toString();
  let vp;
  await test("screenshot: CSS scale matches viewport", async () => {
    await call("navigate", { url: `${base}/canvas.html` });
    await call("wait_for", { text: "api world" });
    const s = await call("screenshot");
    const png = Buffer.from(s.image.data, "base64");
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
    const m = /viewport (\d+)x(\d+)/.exec(s.text || "");
    assert(m, "viewport meta: " + s.text);
    vp = { w: Number(m[1]), h: Number(m[2]) };
    assert(w === vp.w && h === vp.h, `image ${w}x${h} vs viewport ${vp.w}x${vp.h}`);
    const j = await call("screenshot", { format: "jpeg", quality: 50 });
    assert(Buffer.from(j.image.data, "base64")[0] === 0xff, "jpeg");
  });
  await test("click at x,y (canvas)", async () => {
    const r = await call("click", { x: 200, y: 300 });
    assert(r.trusted === trustedExpected && /canvas/.test(r.clicked), JSON.stringify(r));
    await call("wait_for", { text: "click 200,300 b0", selector: "#log" });
    has(await logText(), `pointerdown 200,300 b0 trusted:${trustedExpected}`);
    await call("click", { x: 250, y: 320, button: "right" });
    await call("wait_for", { text: "contextmenu 250,320 b2" });
    await call("click", { x: 260, y: 330, double: true });
    await call("wait_for", { text: "dblclick 260,330" });
  });
  await test("drag x,y -> to_x,to_y", async () => {
    const r = await call("drag", { x: 100, y: 300, to_x: 400, to_y: 260, steps: 10, duration_ms: 200 });
    assert(r.trusted === trustedExpected, JSON.stringify(r));
    const t = await logText();
    has(t, "dragmove 400,260 buttons1");
    has(t, "pointerup 400,260");
    const n = Number(/dragmove 400,260 buttons1 n(\d+)/.exec(t)?.[1] ?? 0);
    assert(n >= 8, "moves: " + n);
  });
  await test("wheel at x,y", async () => {
    const r = await call("scroll", { x: 300, y: 310, dy: 120 });
    assert(r.trusted === trustedExpected, JSON.stringify(r));
    await call("wait_for", { text: "wheel 300,310 dy120", timeout: 3000 });
  });
  await test("hover x,y + out-of-viewport error + wait ms", async () => {
    const h = await call("hover", { x: 150, y: 150 });
    assert(/canvas/.test(h.hovered), JSON.stringify(h));
    let err;
    try {
      await call("click", { x: 5000, y: 10 });
    } catch (e) {
      err = e;
    }
    assert(err && /outside the viewport/.test(err.message), "out of viewport: " + err?.message);
    const t0 = Date.now();
    const w = await call("wait_for", { ms: 400 });
    assert(w.waited_ms === 400 && Date.now() - t0 >= 390, JSON.stringify(w));
  });
  await test("click x,y inside a cross-origin iframe", async () => {
    const h = Number(/viewport \d+x(\d+)/.exec((await call("screenshot")).text)[1]);
    const y = h - 22 - 75; // iframe: 150px tall, bottom 20 + 2px border
    const r = await call("click", { x: 120, y });
    assert(r.frame && r.frame.includes("canvas-frame"), JSON.stringify(r));
    // the iframe's top edge depends on the viewport height at click time (the debugger infobar can change it)
    if (browser === "chrome") await call("wait_for", { text: `frame click 98,${y - (r.viewport.height - 172)} trusted:true`, timeout: 3000 });
    else assert(r.note?.includes("iframe"), "firefox note");
  });

  // ---------------- network body capture
  await test("network_capture + network_body", async () => {
    if (browser !== "chrome") {
      let err;
      try {
        await call("network_capture", { enable: true });
      } catch (e) {
        err = e;
      }
      assert(err && /unsupported/.test(err.message), "firefox: unsupported");
      return;
    }
    const prev = (await call("tabs_list")).current;
    const o = await call("tab_open", { url: `${base}/canvas.html`, capture_network: true });
    assert(o.capture?.capturing, JSON.stringify(o));
    await call("wait_for", { text: "echo" });
    const log = await call("network_log", { url_regex: "/api/" });
    assert(log.source === "cdp" && log.entries.every((e) => e.request_id), JSON.stringify(log));
    const doc = (await call("network_log", { type: "Document" })).entries;
    assert(doc.some((e) => e.url.endsWith("/canvas.html")), "first document request captured: " + JSON.stringify(doc));
    const b = await call("network_body", { url_regex: "data\\.json" });
    has(b, '"hello":"world"');
    has(b, "untrusted-page-content");
    const echo = await call("network_body", { url_regex: "/api/echo", include_request: true });
    has(echo, "matterport");
    // request in an out-of-process (cross-site) iframe
    await call("wait_for", { ms: 300 });
    const fr = await call("network_body", { url_regex: "frame\\.json" });
    has(fr, '"frame":true');
    const f = join(root, "tests/.out", `body-${Date.now()}.json`);
    mkdirSync(dirname(f), { recursive: true });
    const sv = await call("network_body", { url_regex: "data\\.json", save_to: f });
    assert(JSON.parse(readFileSync(f, "utf8")).hello === "world" && sv.saved_bytes > 0, JSON.stringify(sv));
    rmSync(f);
    const st = await call("network_capture", { enable: false });
    assert(st.capturing === false, JSON.stringify(st));
    const after = await call("network_log", { limit: 3 });
    assert(after.source === "webRequest", "back to webRequest log");
    await call("tab_close", { tab: o.tab.id });
    await call("tab_focus", { tab: prev });
  });

  await test("parallel sessions + tab isolation", async () => {
    const B = await mcpClient(browser);
    try {
      const myTab = (await call("tabs_list")).current;
      const [ra, rb] = await Promise.all([
        (async () => {
          await call("navigate", { url: `${base}/basic.html` });
          const s = await call("snapshot");
          await call("click", { ref: refOf(s, 'button "Press me"') });
          return (await call("get_content", { format: "text" })).toString();
        })(),
        (async () => {
          await B.call("tab_open", { url: `${base}/basic.html` });
          const s = await B.call("snapshot");
          await B.call("click", { ref: refOf(s, 'button "Press me"') });
          await B.call("click", { ref: refOf(s, 'button "Press me"') });
          return (await B.call("get_content", { format: "text" })).toString();
        })(),
      ]);
      has(ra, "clicked:1");
      has(rb, "clicked:2");
      let err;
      try {
        await B.call("snapshot", { tab: myTab });
      } catch (e) {
        err = e;
      }
      assert(err && /tab_not_owned/.test(err.message), "B must not access A's tab: " + err?.message);
      const bl = await B.call("tabs_list");
      assert(!bl.tabs.some((t) => t.id === myTab), "A's tab visible to B");
      await B.call("tab_close");
    } finally {
      await B.close();
    }
  });
  await test("MCP over streamable HTTP (+auth)", async () => {
    const port = 17000 + Math.floor(Math.random() * 2000);
    const proc = spawn(process.execPath, [NOHEAD, "mcp", "--http", "--port", String(port), "--token", "e2e-secret", "--browser", browser], { stdio: ["ignore", "ignore", "pipe"] });
    try {
      await new Promise((res, rej) => {
        proc.stderr.on("data", (d) => String(d).includes("streamable HTTP") && res());
        setTimeout(() => rej(new Error("http server did not start")), 5000);
      });
      const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{}" });
      assert(unauth.status === 401, "expected 401");
      const c = new Client({ name: "e2e-http", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: "Bearer e2e-secret" } } }));
      const r = await c.callTool({ name: "tab_open", arguments: { url: `${base}/page2.html` } });
      assert(!r.isError, r.content?.[0]?.text);
      const s = await c.callTool({ name: "snapshot", arguments: {} });
      has(s.content[0].text, "Second page");
      await c.callTool({ name: "tab_close", arguments: {} });
      await c.close();
    } finally {
      proc.kill();
    }
  });
  await test("CLI: open/snapshot/media/download", async () => {
    const cli = async (...a) => {
      try {
        return (await execFileP(process.execPath, [NOHEAD, ...a, "--browser", browser, "--session", `cli-e2e-${browser}`], { encoding: "utf8" })).stdout;
      } catch (e) {
        throw new Error(`nohead ${a.join(" ")}: ${e.stderr || e.message}`);
      }
    };
    JSON.parse(await cli("open", `${base}/media.html`));
    has(await cli("snapshot"), "Media fixture");
    const m = JSON.parse(await cli("media", "--kind", "document", "--json"));
    assert(m.items.length === 1 && m.items[0].url.endsWith("report.pdf"), "cli media");
    const tsv = await cli("media", "--kind", "image", "--min-width", "1000", "--source", "dom");
    has(tsv, "r-1600.png");
    const sub = `cli-${browser}-${Date.now()}`;
    const d = JSON.parse(await cli("media", "download", `${base}/files/archive.zip`, "-o", sub));
    assert(d.ok === 1 && existsSync(d.results[0].path), JSON.stringify(d));
    rmSync(d.dir, { recursive: true, force: true });
    await cli("close");
  });
  await test("tab_close", async () => {
    const r = await call("tab_close");
    assert(r.closed, JSON.stringify(r));
  });
  await A.close();
  return results;
}

const server = await start(0);
const base = `http://127.0.0.1:${server.address().port}`;
const browsers = arg("--browser") ? [arg("--browser")] : ["chrome", "firefox"];
let failed = 0;
let total = 0;
for (const b of browsers) {
  console.log(`\n=== ${b} ===`);
  let res;
  try {
    res = await suite(b, base);
  } catch (e) {
    console.log(`  ✗ suite crashed: ${e.message}`);
    failed++;
    continue;
  }
  total += res.length;
  failed += res.filter((r) => !r.ok).length;
}
console.log(`\n${total - failed}/${total} passed`);
server.close();
process.exit(failed ? 1 : 0);
