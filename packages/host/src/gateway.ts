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
import { createOAuth, createTotp, type Instance } from "./oauth.js";
import { createUpstreams } from "./upstream.js";
import { createProxy } from "./proxy.js";

const DATA = process.env.NOHEAD_DATA || join(homedir(), ".nohead", "gateway");
const KEYS_PATH = join(DATA, "keys.json");
const LINK_TOKEN_PATH = join(DATA, "link-token");
const ACCESS_LOG = join(DATA, "access.log");

// ------------------------------------------------------------------ API keys
export interface ApiKey {
  id: string;
  name: string;
  hash: string;
  prefix: string;
  created: string;
  browsers?: string[]; // restrict to these browsers
  admin?: boolean; // may use the admin UI / API
  instances?: string[]; // OAuth grants: exact browser instances ("chrome" = unlabeled Chrome, "chrome:main")
  oauth?: boolean;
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
const specOf = (l: Link) => (l.label ? `${l.browser}:${l.label}` : l.browser);
function liveLinks(key?: ApiKey) {
  return links.filter((l) => l.alive && (!key?.browsers || key.browsers.includes(l.browser)) && (!key?.instances || key.instances.includes(specOf(l))));
}

/** Ask any linked native host to open a window in the profile recorded for `spec`, then wait for its link. */
const launching = new Map<string, Promise<boolean>>();
async function launchVia(spec: string): Promise<boolean> {
  const launcher = liveLinks().find((l) => l.browser === "chrome") ?? liveLinks()[0];
  if (!launcher) return false;
  const cid = `launch-${randomUUID()}`;
  try {
    await launcher.rpc(cid, "gateway/launch", "gateway", true, "host.launchProfile", { browser: spec }, true);
  } catch (e: any) {
    console.error(`launch ${spec}: ${e?.message ?? e}`);
    return false;
  } finally {
    launcher.closeChannel(cid);
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (liveLinks().some((l) => specOf(l) === spec)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** Last browser chosen per persistent session, so a client that opens a new MCP session for every call keeps its choice. */
const stickyBrowser = new Map<string, string>();
/** Backend for MCP tools / RPC calls that routes through a browser link. */
class RemoteBackend implements Backend {
  cid = randomUUID();
  usedLinks = new Set<Link>();
  constructor(public key: ApiKey, public session: string, public browser?: string, public persistent = false) {
    if (!browser && persistent) this.browser = browser = stickyBrowser.get(session);
    if (browser && key.browsers && !key.browsers.includes(browser.split(":")[0])) throw new NoHeadError("policy_denied", `key "${key.name}" may not use ${browser}`);
  }
  /** pick the link for this.browser; if that profile is known but not connected, have a linked host open it */
  async pickOrLaunch(): Promise<Link> {
    try {
      return this.pick();
    } catch (e: any) {
      const spec = this.browser ?? this.key.instances?.[0] ?? "chrome";
      if (e?.code !== "no_browser" || !/^chrome(:[\w.-]+)?$/.test(spec)) throw e;
      if (this.key.instances && !this.key.instances.includes(spec)) throw e;
      if (this.key.browsers && !this.key.browsers.includes("chrome")) throw e;
      let p = launching.get(spec);
      if (!p) {
        p = launchVia(spec).finally(() => setTimeout(() => launching.delete(spec), 5000));
        launching.set(spec, p);
      }
      const r = await p;
      if (!r) throw e;
      return this.pick();
    }
  }
  pick(): Link {
    const ls = liveLinks(this.key);
    // keys limited to specific instances (OAuth) fall back to their first allowed instance when none is named
    const l = selectBrowser([...ls].reverse(), this.browser) ?? (!this.browser && this.key.instances ? ls[ls.length - 1] : undefined);
    if (!l) throw new NoHeadError("no_browser", `no connected browser${this.browser ? ` "${this.browser}"` : ""} (available: ${ls.map((x) => (x.label ? `${x.browser}:${x.label}` : x.browser)).join(", ") || "none"})`);
    return l;
  }
  async call(method: string, params: any = {}) {
    if (method === "session.set" || method === "dev.reload" || method === "host.setPolicy" || method.startsWith("admin.")) throw new NoHeadError("policy_denied", `${method} is not available through the gateway`);
    const l = await this.pickOrLaunch();
    this.usedLinks.add(l);
    if (method === "host.hello") return { ...(await l.rpc(this.cid, this.session, this.key.name, this.persistent, method, params)), session: this.session, gateway: true };
    return l.rpc(this.cid, this.session, this.key.name, this.persistent, method, params);
  }
  async listBrowsers() {
    return liveLinks(this.key).map((l) => ({ browser: l.browser, label: l.label, hostname: l.hostname, pid: l.info.pid, version: l.info.version, extension: l.info.extension }));
  }
  /** profiles recorded on the browser machine that may be opened on demand (filtered by this key) */
  async listProfiles() {
    const l = liveLinks().find((x) => x.browser === "chrome");
    if (!l) return [];
    const cid = `profiles-${randomUUID()}`;
    try {
      const r = await l.rpc(cid, "gateway/profiles", "gateway", true, "host.profiles", {}, true);
      return (r.profiles ?? []).filter((p: any) => (!this.key.browsers || this.key.browsers.includes(p.browser)) && (!this.key.instances || this.key.instances.includes(p.id))).map((p: any) => ({ id: p.id, browser: p.browser, label: p.label, profileName: p.profileName }));
    } catch {
      return [];
    } finally {
      l.closeChannel(cid);
    }
  }
  async select(browser: string) {
    if (this.key.browsers && !this.key.browsers.includes(browser.split(":")[0])) throw new NoHeadError("policy_denied", `key "${this.key.name}" may not use ${browser}`);
    this.browser = browser;
    if (this.persistent) stickyBrowser.set(this.session, browser);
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
  // public listener: only MCP + OAuth, meant to sit behind Tailscale Funnel / Cloudflare Tunnel (bind it to loopback)
  const publicPort = Number(opt("--public-port", process.env.NOHEAD_PUBLIC_PORT || "0"));
  const publicHost = opt("--public-host", process.env.NOHEAD_PUBLIC_BIND || "127.0.0.1")!;
  const publicUrls = (opt("--public-url", process.env.NOHEAD_PUBLIC_URLS) || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  const token = linkToken();
  const oauth = createOAuth({
    dataDir: DATA,
    findKey,
    access,
    instances: (): Instance[] => liveLinks().map((l) => ({ spec: specOf(l), browser: l.browser, label: l.label, hostname: l.hostname })),
  });
  // tools of other MCP servers offered on /mcp next to the browser tools (Full Computer: the computer itself)
  const upstreams = createUpstreams(DATA);
  if (upstreams.length) console.error(`upstream MCP servers: ${upstreams.map((u) => `${u.spec.name} (${u.spec.url})`).join(", ")}`);
  // path routes forwarded to local services (Full Computer: /vm, /desktop)
  const proxy = createProxy({ dataDir: DATA, isAdminKey: (raw) => { const k = findKey(raw); return k?.admin && !k.oauth ? k.name : null; }, totp: createTotp(DATA), access });
  if (proxy.routes.length) console.error(`proxied paths: ${proxy.routes.map((r) => `${r.prefix} -> ${r.target}${r.public ? " (public)" : ""}`).join(", ")}`);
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
    return findKey(raw) ?? oauth.authenticate(raw);
  };
  const first = (v: unknown) => String(Array.isArray(v) ? v[0] : (v ?? "")).split(",")[0].trim();
  /** Origin the client used to reach us; on the public listener it must be one of the configured public URLs. */
  const baseUrl = (req: http.IncomingMessage, pub: boolean) => {
    const host = first(req.headers["x-forwarded-host"]) || first(req.headers.host);
    if (pub) {
      const m = publicUrls.find((u) => new URL(u).host.toLowerCase() === host.toLowerCase());
      return m ?? publicUrls[0] ?? `https://${host}`;
    }
    return `${first(req.headers["x-forwarded-proto"]) || "http"}://${host || `127.0.0.1:${httpPort}`}`;
  };
  const corsMcp = (res: http.ServerResponse) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "authorization, content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id, x-nohead-browser");
    res.setHeader("access-control-expose-headers", "mcp-session-id, www-authenticate");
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

  const handler = (pub: boolean) => async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url || "/", "http://x");
    try {
      if (url.pathname === "/health") return sendJson(res, 200, pub ? { ok: true } : { ok: true, version: VERSION, browsers: liveLinks().map((l) => l.browser) });
      if (await oauth.handle(req, res, url, baseUrl(req, pub))) return;
      if (await proxy.handle(req, res, url, pub, pub ? first(req.headers["cf-connecting-ip"]) || first(req.headers["x-forwarded-for"]) || req.socket.remoteAddress : req.socket.remoteAddress)) return;
      if (url.pathname === "/mcp") {
        corsMcp(res);
        if (req.method === "OPTIONS") return void res.writeHead(204).end();
      }
      // the public listener (Funnel / Cloudflare Tunnel) only serves MCP and OAuth
      if (pub && url.pathname !== "/mcp") return sendJson(res, 404, { error: "not found" });
      if (url.pathname === "/" || url.pathname === "/admin" || url.pathname === "/admin/") {
        if (url.pathname === "/") {
          res.writeHead(302, { location: "/admin/" }).end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:", "x-frame-options": "DENY", "referrer-policy": "no-referrer" }).end(ADMIN_HTML);
        return;
      }
      const key = keyFrom(req);
      const ip = pub ? first(req.headers["cf-connecting-ip"]) || first(req.headers["x-forwarded-for"]) || req.socket.remoteAddress : req.socket.remoteAddress;
      if (!key) {
        access({ ip, path: url.pathname, status: 401, ...(pub ? { public: true } : {}) });
        const sent = /^Bearer\s/.test(req.headers.authorization || "") || !!req.headers["x-api-key"];
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": oauth.wwwAuthenticate(baseUrl(req, pub), url.pathname, sent) }).end(JSON.stringify({ error: sent ? "invalid_token" : "unauthorized" }));
        return;
      }
      const browser = (req.headers["x-nohead-browser"] as string) || url.searchParams.get("browser") || undefined;

      if (url.pathname.startsWith("/admin/api/")) {
        if (!key.admin) return sendJson(res, 403, { error: "admin key required" });
        access({ ip, key: key.name, admin: req.method + " " + url.pathname });
        return adminApi(req, res, url, key);
      }

      if (url.pathname === "/v1/browsers" && req.method === "GET") {
        const be = new RemoteBackend(key, "x");
        return sendJson(res, 200, { browsers: await be.listBrowsers(), profiles: await be.listProfiles() });
      }

      if (url.pathname === "/v1/rpc" && req.method === "POST") {
        const body = await readBody(req);
        const name = ((req.headers["x-nohead-session"] as string) || "rpc").replace(/[^\w.:-]/g, "_").slice(0, 48);
        const session = `${key.name}/${name}`;
        const bk = `${session}|${browser ?? ""}`;
        access({ ip, key: key.name, session, method: body?.method });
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
        if (key.oauth || pub) access({ ip, key: key.name, mcp: req.method, ...(pub ? { public: true } : {}) });
        const body = req.method === "POST" ? await readBody(req) : undefined;
        const sid = req.headers["mcp-session-id"] as string | undefined;
        let entry = sid ? mcpSessions.get(sid) : undefined;
        if (entry && entry.key !== key.id) return sendJson(res, 403, { error: "session belongs to another key" });
        if (!entry) {
          if (req.method !== "POST" || !isInitializeRequest(body)) return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "no valid MCP session" }, id: null });
          let backend: RemoteBackend;
          try {
            // Tab ownership follows the browser session. By default every MCP session gets its own, but some hosted
            // clients (ChatGPT) open a new MCP session for each tool call, so their tabs would belong to the previous
            // call. OAuth grants therefore share one persistent session per grant; API-key clients can opt in with
            // X-Nohead-Session / ?session=. Persistent sessions keep their tabs (until the tab TTL) across disconnects.
            const pinned = ((req.headers["x-nohead-session"] as string) || url.searchParams.get("session") || "").replace(/[^\w.:-]/g, "_").slice(0, 48);
            backend = pinned
              ? new RemoteBackend(key, `${key.name}/${pinned}`, browser, true)
              : key.oauth
                ? new RemoteBackend(key, `${key.name}/mcp`, browser, true)
                : new RemoteBackend(key, `${key.name}/mcp-${randomBytes(3).toString("hex")}`, browser, false);
          } catch (e: any) {
            return sendJson(res, 403, { jsonrpc: "2.0", error: { code: -32000, message: String(e?.message ?? e), data: { code: e?.code } }, id: null });
          }
          const t = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => mcpSessions.set(id, { t, backend, key: key.id, lastSeen: Date.now() }) });
          t.onclose = () => {
            if (t.sessionId) mcpSessions.delete(t.sessionId);
            backend.close();
          };
          await buildServer(backend, upstreams).connect(t);
          entry = { t, backend, key: key.id, lastSeen: Date.now() };
          access({ ip, key: key.name, mcp: "initialize", session: backend.session });
        }
        entry.lastSeen = Date.now();
        await entry.t.handleRequest(req, res, body);
        return;
      }
      sendJson(res, 404, { error: "not found", endpoints: ["/health", "/mcp", "/v1/rpc", "/v1/browsers"] });
    } catch (e: any) {
      if (!res.headersSent) sendJson(res, 500, { error: String(e?.message ?? e) });
    }
  };
  const srv = http.createServer(handler(false));
  srv.on("upgrade", (req, socket, head) => proxy.upgrade(req, socket as net.Socket, head, false));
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
      if (parts[0] === "oauth") {
        if (req.method === "GET" && !parts[1]) return ok({ ...oauth.list(), publicUrls });
        if (req.method === "DELETE" && parts[1] === "grants" && parts[2]) return ok(oauth.revokeGrant(decodeURIComponent(parts[2])));
        if (req.method === "DELETE" && parts[1] === "clients" && parts[2]) return ok(oauth.deleteClient(decodeURIComponent(parts[2])));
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
  if (publicPort)
    http.createServer(handler(true)).on("upgrade", (req, socket, head) => proxy.upgrade(req, socket as net.Socket, head, true)).listen(publicPort, publicHost, () => console.error(`public listener (MCP + OAuth only) on http://${publicHost}:${publicPort}${publicUrls.length ? ` for ${publicUrls.join(", ")}` : ""}`));
}

export async function gatewayCommand(args: string[]) {
  const sub = args[0];
  if (sub === "keys") return console.log(JSON.stringify(keysCommand(args.slice(1)), null, 2));
  if (sub === "link-token") return console.log(linkToken());
  if (sub === "totp") {
    const t = createTotp(DATA);
    const [cmd, arg] = args.slice(1).filter((x) => x !== "--qr");
    if (cmd === "setup" && args.includes("--qr")) {
      // human-readable: QR code (scan with the authenticator app) + the secret for manual entry
      const r = t.setup(arg);
      const QRCode = (await import("qrcode")).default;
      process.stdout.write("\n" + (await QRCode.toString(r.otpauth_uri, { type: "terminal", small: true, errorCorrectionLevel: "M" })) + "\n");
      console.log(`  QR이 안 읽히면 '설정 키 입력'으로 추가하세요:  ${r.secret.replace(/(.{4})/g, "$1 ").trim()}\n  (계정 NoHeadless, 시간 기반, 6자리, 30초)\n`);
      return;
    }
    const out = cmd === "setup" ? t.setup(arg) : cmd === "activate" && arg ? t.activate(arg) : cmd === "reset" ? t.reset() : !cmd || cmd === "status" ? t.status() : null;
    if (!out) throw new Error("usage: nohead gateway totp status | setup [label] | activate <code> | reset");
    return console.log(JSON.stringify(out, null, 2));
  }
  if (sub === "oauth") {
    const o = createOAuth({ dataDir: DATA, findKey, access, instances: () => [] });
    const [cmd, id] = args.slice(1);
    const out = cmd === "revoke" && id ? o.revokeGrant(id) : cmd === "delete-client" && id ? o.deleteClient(id) : !cmd || cmd === "list" ? o.list() : null;
    if (!out) throw new Error("usage: nohead gateway oauth list | revoke <grant id|name> | delete-client <client_id>");
    return console.log(JSON.stringify(out, null, 2));
  }
  return runGateway(args[0] === "serve" ? args.slice(1) : args);
}
