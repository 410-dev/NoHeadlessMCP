// NoHeadless gateway: exposes connected browsers to the network (e.g. a Tailscale tailnet) with API-key auth.
//
//   native host (browser machine) ──TCP link (link token)──▶ gateway ◀──HTTP (API key)── remote agents/scripts
//
// The native host dials *out* to the gateway, so the gateway can run in a container that cannot reach the
// host's Unix sockets (Docker Desktop on macOS).
import net from "node:net";
import http from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { VERSION, selectBrowser } from "@nohead/protocol";
import { buildServer, type Backend } from "./mcp.js";
import { NoHeadError } from "./client.js";
import { ADMIN_HTML } from "./admin-ui.js";

const DATA = process.env.NOHEAD_DATA || join(homedir(), ".nohead", "gateway");
const KEYS_PATH = join(DATA, "keys.json");
const LINK_TOKEN_PATH = join(DATA, "link-token");
const ACCESS_LOG = join(DATA, "access.log");

// ------------------------------------------------------------------ API keys
interface ApiKey {
  id: string;
  name: string;
  hash: string;
  prefix: string;
  created: string;
  browsers?: string[]; // restrict to these browsers
  admin?: boolean; // may use the admin UI / API
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function loadKeys(): ApiKey[] {
  const keys: ApiKey[] = [];
  try {
    keys.push(...JSON.parse(readFileSync(KEYS_PATH, "utf8")));
  } catch {}
  // NOHEAD_API_KEYS="name:key,name2:key2" for simple setups
  for (const pair of (process.env.NOHEAD_API_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = pair.indexOf(":");
    const name = i > 0 ? pair.slice(0, i) : "env";
    const key = i > 0 ? pair.slice(i + 1) : pair;
    keys.push({ id: "env-" + name, name, hash: sha(key), prefix: key.slice(0, 8), created: "env" });
  }
  return keys;
}
function saveKeys(keys: ApiKey[]) {
  mkdirSync(DATA, { recursive: true, mode: 0o700 });
  writeFileSync(KEYS_PATH, JSON.stringify(keys.filter((k) => !k.id.startsWith("env-")), null, 2) + "\n", { mode: 0o600 });
}
function findKey(raw?: string): ApiKey | null {
  if (!raw) return null;
  const h = Buffer.from(sha(raw), "hex");
  for (const k of loadKeys()) {
    const kh = Buffer.from(k.hash, "hex");
    if (kh.length === h.length && timingSafeEqual(kh, h)) return k;
  }
  return null;
}
function linkToken(): string {
  if (process.env.NOHEAD_LINK_TOKEN) return process.env.NOHEAD_LINK_TOKEN;
  mkdirSync(DATA, { recursive: true, mode: 0o700 });
  if (!existsSync(LINK_TOKEN_PATH)) writeFileSync(LINK_TOKEN_PATH, "nhl_" + randomBytes(24).toString("base64url") + "\n", { mode: 0o600 });
  return readFileSync(LINK_TOKEN_PATH, "utf8").trim();
}
const access = (e: any) => {
  try {
    appendFileSync(ACCESS_LOG, JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n");
  } catch {}
};

function createKey(name: string, browsers?: string[], admin = false) {
  const keys = loadKeys();
  if (!name || !/^[\w.-]{1,40}$/.test(name)) throw new Error("key name must match [A-Za-z0-9_.-]{1,40}");
  if (keys.some((k) => k.name === name)) throw new Error(`key "${name}" already exists`);
  const b = browsers?.map((x) => x.trim()).filter(Boolean);
  if (b?.some((x) => !["chrome", "firefox"].includes(x))) throw new Error("browsers must be chrome and/or firefox");
  const key = "nhk_" + randomBytes(24).toString("base64url");
  keys.push({ id: randomBytes(4).toString("hex"), name, hash: sha(key), prefix: key.slice(0, 8), created: new Date().toISOString(), ...(b?.length ? { browsers: b } : {}), ...(admin ? { admin: true } : {}) });
  saveKeys(keys);
  return { name, key, admin, browsers: b?.length ? b : undefined, note: "shown once; store it safely" };
}
function revokeKey(nameOrId: string) {
  const keys = loadKeys();
  const victim = keys.find((k) => k.name === nameOrId || k.id === nameOrId);
  if (!victim) throw new Error("no such key");
  if (victim.id.startsWith("env-")) throw new Error("keys from NOHEAD_API_KEYS can't be revoked here");
  if (victim.admin && keys.filter((k) => k.admin).length === 1) throw new Error("refusing to revoke the last admin key");
  saveKeys(keys.filter((k) => k !== victim));
  return { revoked: victim.name };
}

export function keysCommand(args: string[]) {
  const [sub, ...rest] = args;
  const keys = loadKeys();
  if (sub === "add") {
    const name = rest[0];
    if (!name || !/^[\w.-]{1,40}$/.test(name)) throw new Error("usage: nohead gateway keys add <name> [--browsers chrome,firefox]");
    if (keys.some((k) => k.name === name)) throw new Error(`key "${name}" already exists`);
    const bi = rest.indexOf("--browsers");
    return createKey(name, bi >= 0 ? rest[bi + 1].split(",") : undefined, rest.includes("--admin"));
  }
  if (sub === "list" || !sub) return keys.map(({ hash, ...k }) => k);
  if (sub === "revoke") return revokeKey(rest[0]);
  throw new Error("usage: nohead gateway keys add|list|revoke");
}

// ------------------------------------------------------------------ links from native hosts
class Link {
  buf = "";
  pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();
  opened = new Set<string>();
  n = 0;
  alive = true;
  constructor(public sock: net.Socket, public info: any) {}
  get browser(): string {
    return this.info.browser;
  }
  get label(): string | null {
    return this.info.label ?? null;
  }
  send(o: any) {
    if (!this.sock.destroyed) this.sock.write(JSON.stringify(o) + "\n");
  }
  linkedAt = new Date().toISOString();
  get hostname(): string {
    return this.info.hostname || "unknown";
  }
  rpc(cid: string, session: string, key: string, persistent: boolean, method: string, params: any, admin = false): Promise<any> {
    if (!this.alive) return Promise.reject(new NoHeadError("no_browser", "browser link closed"));
    if (!this.opened.has(cid)) {
      this.send({ t: "open", cid, session, persistent, key, admin });
      this.opened.add(cid);
    }
    const id = ++this.n;
    const timeout = method === "media.download" ? 3600_000 : (params?.timeout ?? 30000) + 60000;
    return new Promise((resolve, reject) => {
      const k = `${cid}:${id}`;
      const timer = setTimeout(() => {
        this.pending.delete(k);
        reject(new NoHeadError("timeout", `${method} timed out`));
      }, timeout);
      this.pending.set(k, { resolve, reject, timer });
      this.send({ t: "rpc", cid, msg: { jsonrpc: "2.0", id, method, params } });
    });
  }
  onRpc(cid: string, msg: any) {
    const k = `${cid}:${msg.id}`;
    const p = this.pending.get(k);
    if (!p) return;
    this.pending.delete(k);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new NoHeadError(msg.error.data?.code ?? "internal", msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }
  closeChannel(cid: string) {
    if (this.opened.delete(cid)) this.send({ t: "close", cid });
  }
  dispose() {
    this.alive = false;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new NoHeadError("no_browser", "browser disconnected"));
    }
    this.pending.clear();
  }
}
const links: Link[] = [];
function liveLinks(allowed?: string[]) {
  return links.filter((l) => l.alive && (!allowed || allowed.includes(l.browser)));
}

/** Backend for MCP tools / RPC calls that routes through a browser link. */
class RemoteBackend implements Backend {
  cid = randomUUID();
  usedLinks = new Set<Link>();
  constructor(public key: ApiKey, public session: string, public browser?: string, public persistent = false) {
    if (browser && key.browsers && !key.browsers.includes(browser.split(":")[0])) throw new NoHeadError("policy_denied", `key "${key.name}" may not use ${browser}`);
  }
  pick(): Link {
    const ls = liveLinks(this.key.browsers);
    const l = selectBrowser([...ls].reverse(), this.browser);
    if (!l) throw new NoHeadError("no_browser", `no connected browser${this.browser ? ` "${this.browser}"` : ""} (available: ${ls.map((x) => (x.label ? `${x.browser}:${x.label}` : x.browser)).join(", ") || "none"})`);
    return l;
  }
  async call(method: string, params: any = {}) {
    if (method === "session.set" || method === "dev.reload" || method === "host.setPolicy" || method.startsWith("admin.")) throw new NoHeadError("policy_denied", `${method} is not available through the gateway`);
    const l = this.pick();
    this.usedLinks.add(l);
    if (method === "host.hello") return { ...(await l.rpc(this.cid, this.session, this.key.name, this.persistent, method, params)), session: this.session, gateway: true };
    return l.rpc(this.cid, this.session, this.key.name, this.persistent, method, params);
  }
  async listBrowsers() {
    return liveLinks(this.key.browsers).map((l) => ({ browser: l.browser, label: l.label, hostname: l.hostname, pid: l.info.pid, version: l.info.version, extension: l.info.extension }));
  }
  async select(browser: string) {
    if (this.key.browsers && !this.key.browsers.includes(browser.split(":")[0])) throw new NoHeadError("policy_denied", `key "${this.key.name}" may not use ${browser}`);
    this.browser = browser;
  }
  close() {
    for (const l of this.usedLinks) l.closeChannel(this.cid);
  }
}

// ------------------------------------------------------------------ servers
export async function runGateway(args: string[]) {
  const opt = (k: string, d?: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const httpPort = Number(opt("--port", process.env.NOHEAD_PORT || "7333"));
  const httpHost = opt("--host", process.env.NOHEAD_BIND || "0.0.0.0")!;
  const linkPort = Number(opt("--link-port", process.env.NOHEAD_LINK_PORT || "7334"));
  const linkHost = opt("--link-host", process.env.NOHEAD_LINK_BIND || "0.0.0.0")!;
  const token = linkToken();
  if (!loadKeys().length) console.error("warning: no API keys yet. Create one with: nohead gateway keys add <name>");

  // link listener
  net
    .createServer((sock) => {
      sock.setEncoding("utf8");
      sock.setKeepAlive(true, 15000);
      let link: Link | null = null;
      const helloTimer = setTimeout(() => !link && sock.destroy(), 5000);
      let buf = "";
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
          if (!link) {
            const ok = m.t === "hello" && typeof m.token === "string" && m.token.length === token.length && timingSafeEqual(Buffer.from(m.token), Buffer.from(token));
            if (!ok) {
              sock.write(JSON.stringify({ t: "error", message: "bad link token" }) + "\n");
              sock.end();
              console.error(`rejected link from ${sock.remoteAddress} (bad token)`);
              return;
            }
            clearTimeout(helloTimer);
            link = new Link(sock, { browser: m.browser, label: m.label ?? null, pid: m.pid, version: m.version, extension: m.extension, hostname: m.hostname });
            links.push(link);
            console.error(`browser linked: ${m.browser} (host pid ${m.pid}) from ${sock.remoteAddress}`);
            continue;
          }
          if (m.t === "rpc") link.onRpc(m.cid, m.msg);
        }
      });
      sock.on("error", () => {});
      sock.on("close", () => {
        clearTimeout(helloTimer);
        if (!link) return;
        link.dispose();
        links.splice(links.indexOf(link), 1);
        console.error(`browser unlinked: ${link.browser} (host pid ${link.info.pid})`);
      });
    })
    .listen(linkPort, linkHost, () => console.error(`link listener on ${linkHost}:${linkPort}`));

  // HTTP API
  const mcpSessions = new Map<string, { t: StreamableHTTPServerTransport; backend: RemoteBackend; key: string; lastSeen: number }>();
  // close MCP sessions idle longer than NOHEAD_MCP_IDLE_MINUTES (default 60); their tabs become orphaned -> tab TTL closes them
  const idleMs = Number(process.env.NOHEAD_MCP_IDLE_MINUTES || 60) * 60000;
  setInterval(() => {
    for (const [id, e] of mcpSessions) if (Date.now() - e.lastSeen > idleMs) e.t.close().catch(() => {});
  }, Math.min(idleMs, 5 * 60000)).unref();
  const rpcBackends = new Map<string, RemoteBackend>();
  const keyFrom = (req: http.IncomingMessage) => {
    const auth = req.headers.authorization;
    const raw = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : (req.headers["x-api-key"] as string | undefined);
    return findKey(raw);
  };
  const sendJson = (res: http.ServerResponse, code: number, obj: any) => {
    res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(obj));
  };
  const readBody = async (req: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 10 * 1024 * 1024) throw new Error("body too large");
      chunks.push(c as Buffer);
    }
    const s = Buffer.concat(chunks).toString("utf8");
    return s ? JSON.parse(s) : undefined;
  };

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://x");
    try {
      if (url.pathname === "/health") return sendJson(res, 200, { ok: true, version: VERSION, browsers: liveLinks().map((l) => l.browser) });
      if (url.pathname === "/" || url.pathname === "/admin" || url.pathname === "/admin/") {
        if (url.pathname === "/") {
          res.writeHead(302, { location: "/admin/" }).end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:", "x-frame-options": "DENY", "referrer-policy": "no-referrer" }).end(ADMIN_HTML);
        return;
      }
      const key = keyFrom(req);
      if (!key) {
        access({ ip: req.socket.remoteAddress, path: url.pathname, status: 401 });
        res.writeHead(401, { "www-authenticate": 'Bearer realm="noheadless"' }).end("unauthorized");
        return;
      }
      const browser = (req.headers["x-nohead-browser"] as string) || url.searchParams.get("browser") || undefined;

      if (url.pathname.startsWith("/admin/api/")) {
        if (!key.admin) return sendJson(res, 403, { error: "admin key required" });
        access({ ip: req.socket.remoteAddress, key: key.name, admin: req.method + " " + url.pathname });
        return adminApi(req, res, url, key);
      }

      if (url.pathname === "/v1/browsers" && req.method === "GET") {
        return sendJson(res, 200, { browsers: await new RemoteBackend(key, "x").listBrowsers() });
      }

      if (url.pathname === "/v1/rpc" && req.method === "POST") {
        const body = await readBody(req);
        const name = ((req.headers["x-nohead-session"] as string) || "rpc").replace(/[^\w.:-]/g, "_").slice(0, 48);
        const session = `${key.name}/${name}`;
        const bk = `${session}|${browser ?? ""}`;
        access({ ip: req.socket.remoteAddress, key: key.name, session, method: body?.method });
        try {
          let be = rpcBackends.get(bk);
          if (!be) rpcBackends.set(bk, (be = new RemoteBackend(key, session, browser, true)));
          const result = await be.call(body.method, body.params ?? {});
          return sendJson(res, 200, { jsonrpc: "2.0", id: body.id ?? null, result });
        } catch (e: any) {
          return sendJson(res, 200, { jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32000, message: String(e?.message ?? e), data: { code: e?.code ?? "internal", ...(e?.data ?? {}) } } });
        }
      }

      if (url.pathname === "/mcp") {
        const body = req.method === "POST" ? await readBody(req) : undefined;
        const sid = req.headers["mcp-session-id"] as string | undefined;
        let entry = sid ? mcpSessions.get(sid) : undefined;
        if (entry && entry.key !== key.id) return sendJson(res, 403, { error: "session belongs to another key" });
        if (!entry) {
          if (req.method !== "POST" || !isInitializeRequest(body)) return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "no valid MCP session" }, id: null });
          let backend: RemoteBackend;
          try {
            backend = new RemoteBackend(key, `${key.name}/mcp-${randomBytes(3).toString("hex")}`, browser, false);
          } catch (e: any) {
            return sendJson(res, 403, { jsonrpc: "2.0", error: { code: -32000, message: String(e?.message ?? e), data: { code: e?.code } }, id: null });
          }
          const t = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => mcpSessions.set(id, { t, backend, key: key.id, lastSeen: Date.now() }) });
          t.onclose = () => {
            if (t.sessionId) mcpSessions.delete(t.sessionId);
            backend.close();
          };
          await buildServer(backend).connect(t);
          entry = { t, backend, key: key.id, lastSeen: Date.now() };
          access({ ip: req.socket.remoteAddress, key: key.name, mcp: "initialize", session: backend.session });
        }
        entry.lastSeen = Date.now();
        await entry.t.handleRequest(req, res, body);
        return;
      }
      sendJson(res, 404, { error: "not found", endpoints: ["/health", "/mcp", "/v1/rpc", "/v1/browsers"] });
    } catch (e: any) {
      if (!res.headersSent) sendJson(res, 500, { error: String(e?.message ?? e) });
    }
  });
  // ---------------- admin API
  const adminCall = (l: Link, key: ApiKey, method: string, params: any = {}) => l.rpc(`admin-${key.id}`, `admin/${key.name}`, key.name, true, method, params, true);
  async function adminApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, key: ApiKey) {
    const parts = url.pathname.replace(/^\/admin\/api\//, "").split("/").filter(Boolean);
    const body = ["POST", "PUT", "DELETE"].includes(req.method!) ? (await readBody(req)) ?? {} : {};
    const ok = (o: any) => sendJson(res, 200, o);
    const bad = (code: number, msg: string) => sendJson(res, code, { error: msg });
    const byHost = () => {
      const m = new Map<string, Link[]>();
      for (const l of liveLinks()) m.set(l.hostname, [...(m.get(l.hostname) ?? []), l]);
      return m;
    };
    const findLink = (hostname: string, browser?: string, pid?: number) =>
      liveLinks().find((l) => l.hostname === hostname && (!browser || l.browser === browser) && (!pid || l.info.pid === pid));
    try {
      if (parts[0] === "whoami") return ok({ name: key.name, admin: true, version: VERSION });
      if (parts[0] === "overview") {
        const hosts: any[] = [];
        for (const [hostname, ls] of byHost()) {
          let policy: any = null;
          try {
            policy = await adminCall(ls[0], key, "host.policy");
          } catch {}
          hosts.push({ hostname, browsers: ls.map((l) => ({ browser: l.browser, label: l.label, pid: l.info.pid, version: l.info.version, linkedAt: l.linkedAt, userAgent: l.info.extension?.userAgent })), policy });
        }
        return ok({ version: VERSION, hosts, keys: loadKeys().length, mcpSessions: mcpSessions.size });
      }
      if (parts[0] === "keys") {
        if (req.method === "GET") return ok({ keys: loadKeys().map(({ hash, ...k }) => k) });
        if (req.method === "POST") return ok(createKey(String(body.name ?? ""), body.browsers, !!body.admin));
        if (req.method === "DELETE" && parts[1]) {
          if (parts[1] === key.name) return bad(400, "you can't revoke the key you are signed in with");
          return ok(revokeKey(decodeURIComponent(parts[1])));
        }
      }
      if (parts[0] === "hosts" && parts[1] && parts[2] === "policy") {
        const l = findLink(decodeURIComponent(parts[1]));
        if (!l) return bad(404, "host not linked");
        if (req.method === "GET") return ok(await adminCall(l, key, "host.policy"));
        if (req.method === "PUT") return ok(await adminCall(l, key, "host.setPolicy", { policy: body.policy ?? body }));
      }
      if (parts[0] === "tabs" && req.method === "GET") {
        const out: any[] = [];
        await Promise.all(
          liveLinks().map(async (l) => {
            try {
              const r = await adminCall(l, key, "admin.tabs");
              for (const t of r.tabs) out.push({ ...t, hostname: l.hostname, browser: l.browser, label: l.label, pid: l.info.pid });
            } catch (e: any) {
              out.push({ hostname: l.hostname, browser: l.browser, error: String(e?.message ?? e) });
            }
          }),
        );
        return ok({ tabs: out });
      }
      if (parts[0] === "tabs" && req.method === "POST" && (parts[1] === "close" || parts[1] === "keep")) {
        const l = findLink(String(body.hostname), String(body.browser), body.pid ? Number(body.pid) : undefined);
        if (!l) return bad(404, "browser not linked");
        return ok(await adminCall(l, key, parts[1] === "close" ? "admin.closeTab" : "admin.keepTab", { tab: Number(body.tab), keep: !!body.keep }));
      }
      if (parts[0] === "sweep" && req.method === "POST") {
        const res2: any[] = [];
        for (const l of liveLinks()) res2.push({ hostname: l.hostname, browser: l.browser, ...(await adminCall(l, key, "tabs.sweep").catch((e: any) => ({ error: e.message }))) });
        return ok({ results: res2 });
      }
      if (parts[0] === "access" && req.method === "GET") {
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 200), 2000);
        let lines: string[] = [];
        try {
          lines = readFileSync(ACCESS_LOG, "utf8").trim().split("\n").slice(-limit);
        } catch {}
        return ok({ entries: lines.map((x) => { try { return JSON.parse(x); } catch { return { raw: x }; } }).reverse() });
      }
      return bad(404, "unknown admin endpoint");
    } catch (e: any) {
      return sendJson(res, e?.code === "bad_params" || /must|already|no such|refusing|name/.test(e?.message) ? 400 : 500, { error: String(e?.message ?? e), code: e?.code });
    }
  }

  srv.listen(httpPort, httpHost, () => console.error(`noheadless gateway ${VERSION} on http://${httpHost}:${httpPort} (MCP: /mcp, RPC: /v1/rpc)`));
}

export function gatewayCommand(args: string[]) {
  const sub = args[0];
  if (sub === "keys") return console.log(JSON.stringify(keysCommand(args.slice(1)), null, 2));
  if (sub === "link-token") return console.log(linkToken());
  return runGateway(args[0] === "serve" ? args.slice(1) : args);
}
