// Native messaging host: launched by the browser, bridges the extension <-> local JSON-RPC clients over a Unix socket.
import net from "node:net";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, unlinkSync, chmodSync, mkdirSync, renameSync, copyFileSync, statSync } from "node:fs";
import { join, resolve, sep, basename, extname, dirname } from "node:path";
import { VERSION, ErrorCodes, streamTypeOf } from "@nohead/protocol";
import { downloadStream, StreamError, type StreamFetcher } from "./streams.js";
import { listLaunchable, parentBrowser, findProfileByNonce, profileDisplayName, recordProfile, recordDiscovered, recordInstall, siblingProfiles, loadProfiles, launchProfile } from "./profiles.js";
import { SOCK_DIR, HOME, CONFIG_PATH, ensureDirs, loadPolicy, updatePolicy, urlAllowed, expandHome, log, audit } from "./config.js";
import { hostname } from "node:os";
import { watchFile } from "node:fs";
import { readFileSync } from "node:fs";

class HostError extends Error {
  constructor(public code: string, message: string, public data?: any) {
    super(message);
  }
}

interface Client {
  id: number;
  conn?: net.Socket;
  session: string;
  persistent: boolean;
  buf: string;
  send: (obj: any) => void;
  remote?: string; // gateway key name for remote (gateway) clients
  admin?: boolean; // may call admin.* / host.setPolicy
}

const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/svg+xml": "svg",
  "video/mp4": "mp4", "video/webm": "webm", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/wav": "wav",
  "application/pdf": "pdf", "application/zip": "zip", "text/plain": "txt", "text/vtt": "vtt",
};

export async function runNativeHost(argv: string[]) {
  ensureDirs();
  let browser = argv.some((a) => a.startsWith("chrome-extension://")) ? "chrome" : "firefox";
  let extHello: any = null;
  let sockPath = "";
  let server: net.Server | null = null;
  let nextExtId = 1;
  let nextClientId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();
  const clients = new Set<Client>();
  const transfers = new Map<string, { chain: Promise<void>; ws: ReturnType<typeof createWriteStream>; bytes: number; finished: Promise<void>; finish: () => void; error?: string }>();

  log("native host start", { argv, browser });

  // ------------------------------------------------ stdio framing with the browser
  const send = (msg: any) => {
    const body = Buffer.from(JSON.stringify(msg), "utf8");
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([hdr, body]));
  };
  let inbuf = Buffer.alloc(0);
  process.stdin.on("data", (d: Buffer) => {
    inbuf = Buffer.concat([inbuf, d]);
    while (inbuf.length >= 4) {
      const len = inbuf.readUInt32LE(0);
      if (inbuf.length < 4 + len) break;
      const raw = inbuf.subarray(4, 4 + len).toString("utf8");
      inbuf = inbuf.subarray(4 + len);
      try {
        onExtMessage(JSON.parse(raw));
      } catch (e) {
        log("bad ext message", String(e));
      }
    }
  });
  const shutdown = (why: string) => {
    log("shutdown:", why);
    for (const [, p] of pending) p.reject(new HostError(ErrorCodes.NO_BROWSER, "browser disconnected"));
    try {
      server?.close();
    } catch {}
    try {
      if (sockPath && existsSync(sockPath)) unlinkSync(sockPath);
    } catch {}
    for (const c of clients) c.conn?.destroy();
    shuttingDown = true;
    linkSock?.destroy();
    setTimeout(() => process.exit(0), 50);
  };
  process.stdin.on("end", () => shutdown("stdin end"));
  process.stdin.on("error", () => shutdown("stdin error"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  function onExtMessage(msg: any) {
    switch (msg.type) {
      case "hello":
        extHello = msg;
        browser = msg.browser;
        log("extension hello", msg);
        if (!server) startServer();
        pushPolicy();
        startLink();
        learnProfile().catch((e) => log("profile discovery failed", String(e)));
        break;
      case "res": {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new HostError(msg.error.code, msg.error.message, msg.error.data));
        else p.resolve(msg.result);
        break;
      }
      case "chunk": {
        const t = transfers.get(msg.transfer);
        if (!t) return;
        if (msg.data) {
          const buf = Buffer.from(msg.data, "base64");
          t.bytes += buf.length;
          t.chain = t.chain.then(() => new Promise<void>((res, rej) => t.ws.write(buf, (e) => (e ? rej(e) : res()))));
        }
        if (msg.done) {
          if (msg.error) t.error = msg.error;
          t.chain = t.chain.then(() => new Promise<void>((res) => t.ws.end(() => res()))).then(t.finish, t.finish);
        }
        break;
      }
      case "log":
        log("ext:", msg.level, msg.msg);
        break;
    }
  }

  /** record which browser profile this extension instance lives in (used to reopen it later) */
  let profileInfo: any = null;
  async function learnProfile() {
    if (browser !== "chrome") return;
    const pb = parentBrowser();
    if (!pb) return;
    if (!pb.custom) recordInstall(pb.exe, pb.app, pb.userDataDir);
    const nonce = "nhprobe-" + randomBytes(12).toString("hex");
    await toExt("", "ext.probe", { nonce }, 5000);
    let dir: string | null = null;
    for (let i = 0; i < 8 && !dir; i++) {
      await new Promise((r) => setTimeout(r, 400 + i * 300));
      dir = findProfileByNonce(pb.userDataDir, extHello.extensionId, nonce);
    }
    if (!dir) return log("profile discovery: nonce not found under", pb.userDataDir, "(no read access? set profileDirs in config.json, see chrome://version)");
    const label = extHello?.label ?? null;
    profileInfo = { id: label ? `chrome:${label}` : "chrome", browser: "chrome", label, exe: pb.exe, app: pb.app, userDataDir: pb.userDataDir, customUserDataDir: pb.custom || undefined, profileDir: dir, profileName: profileDisplayName(pb.userDataDir, dir), updated: new Date().toISOString() };
    recordProfile(profileInfo);
    log("profile", profileInfo.id, "=", dir, profileInfo.profileName ?? "");
    // other profiles with the extension installed (so they can be opened before they ever connected)
    const sib = siblingProfiles(pb.userDataDir, extHello.extensionId, dir);
    const ids = new Map<string, number>();
    for (const [, l] of sib) ids.set(l ? `chrome:${l}` : "chrome", (ids.get(l ? `chrome:${l}` : "chrome") ?? 0) + 1);
    for (const [d, l] of sib) {
      const id = l ? `chrome:${l}` : "chrome";
      if (id === profileInfo.id || ids.get(id)! > 1) continue; // ambiguous
      if (recordDiscovered({ id, browser: "chrome", label: l, exe: pb.exe, app: pb.app, userDataDir: pb.userDataDir, customUserDataDir: pb.custom || undefined, profileDir: d, profileName: profileDisplayName(pb.userDataDir, d), updated: new Date().toISOString() }))
        log("discovered profile", id, "=", d);
    }
  }

  function pushPolicy() {
    if (!extHello) return;
    const p = loadPolicy();
    send({ type: "policy", policy: { allowUserTabs: p.allowUserTabs, tabTtl: p.tabTtl, tabGroups: p.tabGroups } });
  }
  watchFile(CONFIG_PATH, { interval: 2000 }, () => pushPolicy());

  function toExt(session: string, method: string, params: any, timeoutMs?: number): Promise<any> {
    if (!extHello) return Promise.reject(new HostError(ErrorCodes.NO_BROWSER, "extension not connected"));
    const id = nextExtId++;
    const policy = loadPolicy();
    const t = timeoutMs ?? (params?.timeout ?? 30000) + 30000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new HostError(ErrorCodes.TIMEOUT, `extension did not answer ${method} in ${t}ms`));
      }, t);
      pending.set(id, { resolve, reject, timer });
      send({ type: "req", id, session, method, params, policy: { allowUserTabs: policy.allowUserTabs, tabTtl: policy.tabTtl, tabGroups: policy.tabGroups } });
    });
  }

  // ------------------------------------------------ socket server for clients
  function startServer() {
    mkdirSync(SOCK_DIR, { recursive: true, mode: 0o700 });
    sockPath = join(SOCK_DIR, `${browser}-${process.pid}.sock`);
    try {
      unlinkSync(sockPath);
    } catch {}
    server = net.createServer((conn) => {
      const c: Client = { id: nextClientId++, conn, admin: true, session: "s-" + randomBytes(4).toString("hex"), persistent: false, buf: "", send: (o) => !conn.destroyed && conn.write(JSON.stringify(o) + "\n") };
      clients.add(c);
      conn.setEncoding("utf8");
      conn.on("data", (d: string) => {
        c.buf += d;
        let i: number;
        while ((i = c.buf.indexOf("\n")) >= 0) {
          const line = c.buf.slice(0, i).trim();
          c.buf = c.buf.slice(i + 1);
          if (!line) continue;
          let req: any;
          try {
            req = JSON.parse(line);
          } catch {
            write(c, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
            continue;
          }
          handle(c, req);
        }
      });
      conn.on("error", () => {});
      conn.on("close", () => {
        clients.delete(c);
        if (!c.persistent && extHello) toExt(c.session, "session.end", { session: c.session, closeTabs: loadPolicy().closeTabsOnSessionEnd }, 5000).catch(() => {});
      });
    });
    server.listen(sockPath, () => {
      try {
        chmodSync(sockPath, 0o600);
      } catch {}
      log("listening", sockPath);
    });
  }

  function write(c: Client, obj: any) {
    c.send(obj);
  }

  // ------------------------------------------------ reverse link to a NoHeadless gateway (e.g. a Docker container)
  let linkSock: net.Socket | null = null;
  let shuttingDown = false;
  let linkBackoff = 2000;
  const linkClients = new Map<string, Client>();
  function gatewayConfig(): { url: string; token: string } | null {
    try {
      const g = JSON.parse(readFileSync(join(HOME, "gateway.json"), "utf8"));
      return g?.url && g?.token && g.enabled !== false ? g : null;
    } catch {
      return null;
    }
  }
  function startLink() {
    if (linkSock || shuttingDown) return;
    const g = gatewayConfig();
    if (!g) return;
    const u = new URL(g.url.replace(/^tcp:/, "http:"));
    const sock = net.createConnection(Number(u.port || 7334), u.hostname);
    linkSock = sock;
    let buf = "";
    const lsend = (o: any) => !sock.destroyed && sock.write(JSON.stringify(o) + "\n");
    sock.setEncoding("utf8");
    sock.setKeepAlive(true, 15000);
    sock.on("connect", () => {
      linkBackoff = 2000;
      lsend({ t: "hello", token: g.token, browser, label: extHello?.label ?? null, pid: process.pid, version: VERSION, extension: extHello, hostname: hostname() });
      log("gateway link connected", g.url);
    });
    sock.on("data", (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.t === "open") {
          const c: Client = { id: nextClientId++, session: m.session, persistent: m.persistent !== false, buf: "", remote: m.key, admin: !!m.admin, send: (o) => lsend({ t: "rpc", cid: m.cid, msg: o }) };
          linkClients.set(m.cid, c);
          clients.add(c);
        } else if (m.t === "rpc") {
          const c = linkClients.get(m.cid);
          if (c) handle(c, m.msg);
          else lsend({ t: "rpc", cid: m.cid, msg: { jsonrpc: "2.0", id: m.msg?.id, error: { code: -32000, message: "unknown channel", data: { code: "no_browser" } } } });
        } else if (m.t === "close") {
          const c = linkClients.get(m.cid);
          if (c) {
            linkClients.delete(m.cid);
            clients.delete(c);
            if (!c.persistent && extHello) toExt(c.session, "session.end", { session: c.session, closeTabs: loadPolicy().closeTabsOnSessionEnd }, 5000).catch(() => {});
          }
        } else if (m.t === "error") {
          log("gateway refused link:", m.message);
          linkBackoff = 60000;
        }
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      for (const c of linkClients.values()) clients.delete(c);
      linkClients.clear();
      linkSock = null;
      if (!shuttingDown) setTimeout(startLink, linkBackoff);
      linkBackoff = Math.min(linkBackoff * 2, 60000);
    });
  }

  async function handle(c: Client, req: any) {
    const { id, method } = req;
    const params = req.params ?? {};
    try {
      const result = await route(c, method, params);
      write(c, { jsonrpc: "2.0", id, result });
    } catch (e: any) {
      const code = e instanceof HostError ? e.code : ErrorCodes.INTERNAL;
      write(c, { jsonrpc: "2.0", id, error: { code: -32000, message: String(e?.message ?? e), data: { code, ...(e?.data && typeof e.data === "object" ? e.data : e?.data !== undefined ? { detail: e.data } : {}) } } });
    }
  }

  async function route(c: Client, method: string, params: any): Promise<any> {
    const policy = loadPolicy();
    if (policy.audit && !method.startsWith("host.")) {
      audit({ session: c.session, remote: c.remote, method, tab: params.tab, url: params.url, ref: params.ref, selector: params.selector, key: params.key, textLen: typeof params.text === "string" ? params.text.length : undefined, count: params.urls?.length ?? params.items?.length });
    }
    switch (method) {
      case "host.hello":
        return { browser, label: extHello?.label ?? null, version: VERSION, extension: extHello, pid: process.pid, socket: sockPath, session: c.session, hostname: hostname() };
      case "host.policy":
        return policy;
      case "host.profiles":
        return { profiles: listLaunchable(), self: profileInfo };
      case "host.launchProfile": {
        if (!c.admin) throw new HostError(ErrorCodes.POLICY_DENIED, "admin only");
        if (!policy.autoLaunchProfiles) throw new HostError(ErrorCodes.POLICY_DENIED, "autoLaunchProfiles is off");
        const r = launchProfile(params.browser);
        if (!r.launched) throw new HostError(ErrorCodes.NOT_FOUND, r.reason ?? "cannot launch");
        return { launched: true, id: r.profile!.id, profileDir: r.profile!.profileDir, profileName: r.profile!.profileName };
      }
      case "host.setPolicy": {
        if (!c.admin) throw new HostError(ErrorCodes.POLICY_DENIED, "admin only");
        let next;
        try {
          next = updatePolicy(params.policy ?? params);
        } catch (e: any) {
          throw new HostError(ErrorCodes.BAD_PARAMS, e.message);
        }
        pushPolicy();
        return next;
      }
      case "session.set":
        if (c.remote) throw new HostError(ErrorCodes.BAD_PARAMS, "session is managed by the gateway");
        if (!params.name || !/^[\w.:-]{1,64}$/.test(params.name)) throw new HostError(ErrorCodes.BAD_PARAMS, "session name must match [\\w.:-]{1,64}");
        c.session = params.name;
        c.persistent = params.persistent !== false;
        return { session: c.session, persistent: c.persistent };
      case "media.download":
        return mediaDownload(c, params);
      case "ext.probe":
        throw new HostError(ErrorCodes.BAD_PARAMS, `${method} is internal`);
      case "ext.setLabel":
      case "admin.tabs":
      case "admin.closeTab":
      case "admin.keepTab":
        if (!c.admin) throw new HostError(ErrorCodes.POLICY_DENIED, "admin only");
        break;
      case "media.fetch":
      case "media.text":
      case "media.browserDownload":
        throw new HostError(ErrorCodes.BAD_PARAMS, `${method} is internal; use media.download`);
      case "page.evaluate":
        if (!policy.allowEvaluate) throw new HostError(ErrorCodes.POLICY_DENIED, "page.evaluate is disabled (set allowEvaluate: true in ~/.nohead/config.json)");
        break;
      case "tabs.open":
      case "page.navigate":
        if (params.url) {
          const why = urlAllowed(params.url, policy);
          if (why) throw new HostError(ErrorCodes.POLICY_DENIED, why);
        }
        break;
    }
    return toExt(c.session, method, params);
  }

  // ------------------------------------------------ downloads
  function safeName(url: string, mime?: string) {
    let name = "download";
    try {
      const u = new URL(url);
      name = decodeURIComponent(basename(u.pathname)) || u.hostname;
    } catch {}
    name = name.replace(/[\/\\:*?"<>|\x00-\x1f\x7f]/g, "_").replace(/^\.+/, "").trim() || "download";
    if (!extname(name) && mime) {
      const e = MIME_EXT[mime.split(";")[0].trim().toLowerCase()];
      if (e) name += "." + e;
    }
    if (name.length > 150) {
      const e = extname(name).slice(0, 10);
      name = name.slice(0, 150 - e.length) + e;
    }
    return name;
  }
  function uniquify(p: string) {
    if (!existsSync(p) && !existsSync(p + ".part")) return p;
    const e = extname(p);
    const b = p.slice(0, p.length - e.length);
    for (let i = 1; i < 10000; i++) {
      const q = `${b} (${i})${e}`;
      if (!existsSync(q) && !existsSync(q + ".part")) return q;
    }
    return `${b}-${Date.now()}${e}`;
  }
  function moveFile(src: string, dst: string) {
    try {
      renameSync(src, dst);
    } catch {
      copyFileSync(src, dst);
      unlinkSync(src);
    }
  }

  async function mediaDownload(c: Client, p: any) {
    const policy = loadPolicy();
    const base = expandHome(policy.downloadDir);
    const dir = p.dir ? resolve(base, p.dir.startsWith("~") ? expandHome(p.dir) : p.dir) : base;
    if (dir !== base && !dir.startsWith(base + sep)) throw new HostError(ErrorCodes.POLICY_DENIED, `dir must be inside downloadDir (${base})`);
    mkdirSync(dir, { recursive: true });
    const list: { url: string; mime?: string; name?: string }[] = [];
    const seen = new Set<string>();
    for (const it of p.items ?? []) if (it?.url && !seen.has(it.url)) (seen.add(it.url), list.push({ url: it.url, mime: it.mime }));
    for (const u of p.urls ?? []) if (u && !seen.has(u)) (seen.add(u), list.push({ url: u }));
    if (!list.length) throw new HostError(ErrorCodes.BAD_PARAMS, "urls or items required");
    if (p.filename && list.length === 1) list[0].name = p.filename;
    const method: string = p.method ?? "auto";
    const results: any[] = new Array(list.length);
    let idx = 0;
    const worker = async () => {
      while (idx < list.length) {
        const i = idx++;
        results[i] = await downloadOne(c, list[i], dir, method, policy, p).catch((e: any) => ({ url: list[i].url, ok: false, error: String(e?.message ?? e), code: e?.code }));
      }
    };
    const n = Math.max(1, Math.min(p.concurrency ?? policy.maxConcurrentDownloads, policy.maxConcurrentDownloads, list.length));
    await Promise.all(Array.from({ length: n }, worker));
    return { dir, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }

  /** stream a URL through the extension (browser cookies) into `dest` (via dest.part) */
  async function fetchToFile(c: Client, url: string, dest: string, maxBytes: number, range?: string): Promise<{ bytes: number; mime?: string }> {
    const transfer = randomBytes(8).toString("hex");
    const part = dest + ".part";
    const ws = createWriteStream(part, { mode: 0o644 });
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    const t = { chain: Promise.resolve(), ws, bytes: 0, finished, finish, error: undefined as string | undefined };
    transfers.set(transfer, t);
    try {
      const r = await toExt(c.session, "media.fetch", { url, transfer, maxBytes, ...(range ? { range } : {}) }, 15 * 60 * 1000);
      await Promise.race([finished, new Promise((_, rej) => setTimeout(() => rej(new Error("transfer did not finish")), 60000))]);
      if (t.error) throw new HostError(ErrorCodes.INTERNAL, t.error);
      moveFile(part, dest);
      return { bytes: t.bytes, mime: r.mime };
    } catch (e) {
      try {
        ws.destroy();
        if (existsSync(part)) unlinkSync(part);
      } catch {}
      throw e;
    } finally {
      transfers.delete(transfer);
    }
  }

  async function downloadStreamItem(c: Client, url: string, st: "hls" | "dash", name: string | undefined, dir: string, policy: ReturnType<typeof loadPolicy>, opts: any) {
    const fetcher: StreamFetcher = {
      text: async (u) => {
        const r = await toExt(c.session, "media.text", { url: u }, 120000);
        return { url: r.url || u, text: r.text };
      },
      binary: async (u) => Buffer.from((await toExt(c.session, "media.text", { url: u, binary: true, maxBytes: 1024 * 1024 }, 120000)).base64, "base64"),
      toFile: async (u, p, range) => (await fetchToFile(c, u, p, Math.min(policy.fetchMaxBytes, policy.maxDownloadBytes), range)).bytes,
      denied: (u) => (/^https?:/.test(u) ? urlAllowed(u, policy) : "only http(s) URLs can be downloaded"),
    };
    let base = name ? safeName("http://x/" + encodeURIComponent(name)) : safeName(url);
    base = base.replace(/\.(m3u8|mpd|mp4|m4a|ts)$/i, "");
    if (!name && /^(master|index|playlist|manifest|main|stream|video|chunklist.*)$/i.test(base)) {
      try {
        base = `${new URL(url).hostname}-${base}`;
      } catch {}
    }
    try {
      return await downloadStream(url, st, fetcher, {
        dir,
        baseName: base,
        quality: opts.quality,
        audio: opts.audio,
        remux: opts.remux,
        concurrency: opts.segment_concurrency,
        maxBytes: policy.maxDownloadBytes,
        uniquify,
      });
    } catch (e: any) {
      if (e instanceof StreamError) throw new HostError(e.code, e.message, e.data);
      throw e;
    }
  }

  async function downloadOne(c: Client, it: { url: string; mime?: string; name?: string }, dir: string, method: string, policy: ReturnType<typeof loadPolicy>, opts: any = {}) {
    const url = it.url;
    if (!/^https?:/.test(url)) throw new HostError(ErrorCodes.BAD_PARAMS, "only http(s) URLs can be downloaded");
    const why = urlAllowed(url, policy);
    if (why) throw new HostError(ErrorCodes.POLICY_DENIED, why);
    let st = streamTypeOf(url, it.mime);
    let size: number | undefined;
    let mime = it.mime;
    let chosen = method;
    if (!st && (method === "auto" || !mime)) {
      const h = await toExt(c.session, "media.head", { url }, 30000).catch(() => ({}));
      size = h.bytes;
      mime = mime || h.mime;
      if (h.mime) st = streamTypeOf(url, h.mime);
    }
    if (st) {
      if (opts.streams === "skip") return { url, ok: false, skipped: true, stream_type: st, error: "stream manifest skipped (streams: \"skip\")" };
      return downloadStreamItem(c, url, st, it.name, dir, policy, opts);
    }
    if (size !== undefined && size > policy.maxDownloadBytes) throw new HostError(ErrorCodes.POLICY_DENIED, `file too large (${size} > maxDownloadBytes)`);
    if (method === "auto") chosen = size !== undefined && size > policy.fetchMaxBytes ? "browser" : "fetch";
    const name = it.name ? safeName("http://x/" + encodeURIComponent(it.name), mime) : safeName(url, mime);
    const ext = extname(name).slice(1).toLowerCase();
    if (policy.blockedExtensions.includes(ext)) throw new HostError(ErrorCodes.POLICY_DENIED, `.${ext} files are blocked by policy`);
    const dest = uniquify(join(dir, name));

    if (chosen === "fetch") {
      try {
        const r = await fetchToFile(c, url, dest, Math.min(policy.fetchMaxBytes, policy.maxDownloadBytes));
        return { url, ok: true, path: dest, bytes: r.bytes, mime: r.mime?.split(";")[0] ?? mime, method: "fetch" };
      } catch (e: any) {
        if (method === "auto" && e?.data?.tooLarge) chosen = "browser";
        else throw e;
      }
    }
    // browser download manager path
    const r = await toExt(c.session, "media.browserDownload", { url, filename: `nohead/${basename(dest)}` }, 60 * 60 * 1000);
    if (!r?.path || !existsSync(r.path)) throw new HostError(ErrorCodes.INTERNAL, `browser reported ${r?.path} but file is missing`);
    let final = dest;
    if (resolve(r.path) !== resolve(dest)) {
      final = uniquify(dest);
      moveFile(r.path, final);
    }
    return { url, ok: true, path: final, bytes: statSync(final).size, mime: r.mime ?? mime, method: "browser" };
  }
}
