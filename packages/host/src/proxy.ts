// Path routes the gateway forwards to local services (HTTP and WebSocket), so one address serves everything.
//
// Full Computer uses two:  /vm → the NeuralNetUI virtual computer server (it checks its own key), and
// /desktop → noVNC (the web desktop), which the gateway guards with a sign-in (admin key, plus the TOTP code when
// TOTP is set up) that sets an HttpOnly cookie. Configure with NOHEAD_PROXIES (JSON) or <data>/proxies.json:
//
//   [{ "prefix": "/vm", "target": "http://127.0.0.1:8765", "auth": "upstream", "public": true },
//    { "prefix": "/desktop", "target": "http://127.0.0.1:6080", "auth": "admin", "public": true,
//      "index": "/vnc.html?autoconnect=1&resize=remote&reconnect=1&path=desktop/websockify" }]
//
// auth "upstream": passed through untouched; the target authenticates.  auth "admin": the gateway's sign-in.
// public: also served on the public listener (Funnel / Cloudflare Tunnel).  index: where "<prefix>/" redirects.
import http from "node:http";
import net from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ProxyRoute {
  prefix: string;
  target: string;
  auth: "upstream" | "admin";
  public?: boolean;
  index?: string;
}

interface Deps {
  dataDir: string;
  /** true when raw is an admin API key */
  isAdminKey(raw: string): string | null;
  totp: { active(): boolean; verify(code: string): boolean };
  access(e: any): void;
}

const COOKIE = "nohead_session";
const SESSION_HOURS = Number(process.env.NOHEAD_PROXY_SESSION_HOURS || 12);

export function loadRoutes(dataDir: string): ProxyRoute[] {
  let raw = process.env.NOHEAD_PROXIES || "";
  if (!raw.trim()) {
    try {
      raw = readFileSync(join(dataDir, "proxies.json"), "utf8");
    } catch {
      return [];
    }
  }
  try {
    const list = JSON.parse(raw);
    return (Array.isArray(list) ? list : [])
      .filter((r) => r && typeof r.prefix === "string" && /^\/[\w.-]+$/.test(r.prefix) && typeof r.target === "string" && (r.auth === "upstream" || r.auth === "admin"))
      .filter((r) => !["/mcp", "/admin", "/oauth", "/v1", "/health", "/.well-known"].includes(r.prefix));
  } catch (e: any) {
    console.error(`ignoring proxies: ${e?.message ?? e}`);
    return [];
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function createProxy(deps: Deps) {
  const routes = loadRoutes(deps.dataDir);
  const secretPath = join(deps.dataDir, "proxy-secret");
  let secret: Buffer;
  if (existsSync(secretPath)) secret = Buffer.from(readFileSync(secretPath, "utf8").trim(), "hex");
  else {
    secret = randomBytes(32);
    mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(secretPath, secret.toString("hex") + "\n", { mode: 0o600 });
  }
  const sign = (payload: string) => createHmac("sha256", secret).update(payload).digest("base64url");
  const issue = (who: string) => {
    const payload = `${Date.now() + SESSION_HOURS * 3600_000}.${Buffer.from(who).toString("base64url")}`;
    return `${payload}.${sign(payload)}`;
  };
  const cookieOf = (req: http.IncomingMessage) => {
    for (const part of (req.headers.cookie || "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === COOKIE) return v.join("=");
    }
    return "";
  };
  const signedIn = (req: http.IncomingMessage) => {
    const value = cookieOf(req);
    const i = value.lastIndexOf(".");
    if (i < 0) return null;
    const payload = value.slice(0, i), mac = Buffer.from(value.slice(i + 1)), want = Buffer.from(sign(payload));
    if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
    const [exp, who] = payload.split(".");
    if (!(Number(exp) > Date.now())) return null;
    return Buffer.from(who || "", "base64url").toString();
  };

  const match = (pathname: string, pub: boolean) =>
    routes.find((r) => (pathname === r.prefix || pathname.startsWith(r.prefix + "/")) && (!pub || r.public));

  const secure = (req: http.IncomingMessage) => String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";

  const loginPage = (res: http.ServerResponse, route: ProxyRoute, error = "", next = "") => {
    const totp = deps.totp.active();
    res.writeHead(error ? 401 : 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" }).end(`<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>로그인 · ${esc(route.prefix.slice(1))}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--fg:#1d1d1b;--mut:#6b6b66;--card:#fff;--line:#deded8;--acc:#2f5bd3;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ececea;--mut:#9a9a94;--card:#1e1e1c;--line:#34342f;--acc:#7b9cff;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;padding:16px}
form{width:100%;max-width:360px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}
h1{font-size:18px;margin:0 0 4px}p{margin:0 0 18px;color:var(--mut);font-size:13px}
label{display:block;font-size:13px;margin:12px 0 6px}input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit}
button{margin-top:18px;width:100%;padding:11px;border:0;border-radius:9px;background:var(--acc);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.err{color:var(--err);font-size:13px;margin:10px 0 0}
</style></head><body>
<form method="post" action="${esc(route.prefix)}/__login">
<h1>${esc(route.prefix.slice(1))} 로그인</h1><p>게이트웨이 관리자 키로 로그인합니다.</p>
<input type="hidden" name="next" value="${esc(next)}">
<label>관리자 키<input type="password" name="key" autocomplete="current-password" required autofocus></label>
${totp ? `<label>인증 앱 코드 (6자리)<input type="text" name="totp" inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" required></label>` : ""}
${error ? `<p class="err">${esc(error)}</p>` : ""}
<button type="submit">로그인</button>
</form></body></html>`);
  };

  const readForm = async (req: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 16 * 1024) throw new Error("form too large");
      chunks.push(c as Buffer);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  };

  const forwardHeaders = (req: http.IncomingMessage, route: ProxyRoute, target: URL) => {
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
    headers["x-forwarded-prefix"] = route.prefix;
    headers["x-forwarded-host"] = req.headers["x-forwarded-host"] || req.headers.host || "";
    headers["x-forwarded-proto"] = req.headers["x-forwarded-proto"] || "http";
    if (route.auth === "admin") {
      // the gateway's own session must not leak to the service behind it
      delete headers.authorization;
      const rest = (req.headers.cookie || "").split(";").map((s) => s.trim()).filter((s) => s && !s.startsWith(COOKIE + "="));
      if (rest.length) headers.cookie = rest.join("; ");
      else delete headers.cookie;
    }
    return headers;
  };
  const upstreamPath = (route: ProxyRoute, url: URL) => (url.pathname.slice(route.prefix.length) || "/") + url.search;

  /** Serves the request if a route matches; false otherwise. */
  async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, pub: boolean, ip?: string) {
    const route = match(url.pathname, pub);
    if (!route) return false;
    if (route.auth === "admin") {
      if (url.pathname === `${route.prefix}/__login`) {
        if (req.method !== "POST") return loginPage(res, route), true;
        const form = await readForm(req);
        const next = form.get("next") || "";
        const who = deps.isAdminKey(form.get("key") || "");
        const totpOk = !deps.totp.active() || deps.totp.verify(form.get("totp") || "");
        if (!who || !totpOk) {
          deps.access({ ip, path: url.pathname, status: 401, ...(pub ? { public: true } : {}) });
          return loginPage(res, route, deps.totp.active() ? "관리자 키 또는 인증 코드가 올바르지 않습니다." : "관리자 키가 올바르지 않습니다.", next), true;
        }
        deps.access({ ip, key: who, login: route.prefix, ...(pub ? { public: true } : {}) });
        const cookie = `${COOKIE}=${issue(who)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}${secure(req) ? "; Secure" : ""}`;
        const dest = next.startsWith(route.prefix + "/") && !next.startsWith("//") ? next : `${route.prefix}/`;
        res.writeHead(303, { location: dest, "set-cookie": cookie, "cache-control": "no-store" }).end();
        return true;
      }
      if (url.pathname === `${route.prefix}/__logout`) {
        res.writeHead(303, { location: `${route.prefix}/`, "set-cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` }).end();
        return true;
      }
      if (!signedIn(req)) {
        if (req.method === "GET" && (req.headers.accept || "").includes("text/html")) return loginPage(res, route, "", url.pathname + url.search), true;
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "sign in at " + route.prefix + "/" }));
        return true;
      }
    }
    if (route.index && (url.pathname === route.prefix || url.pathname === route.prefix + "/") && !url.search) {
      res.writeHead(302, { location: route.prefix + route.index }).end();
      return true;
    }
    if (url.pathname === route.prefix) {
      res.writeHead(302, { location: route.prefix + "/" + url.search }).end();
      return true;
    }
    const target = new URL(route.target);
    await new Promise<void>((resolve) => {
      const up = http.request(
        { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: upstreamPath(route, url), headers: forwardHeaders(req, route, target) },
        (r) => {
          const headers = { ...r.headers };
          // a relative redirect from the service stays under the prefix
          if (typeof headers.location === "string" && headers.location.startsWith("/") && !headers.location.startsWith("//")) headers.location = route.prefix + headers.location;
          res.writeHead(r.statusCode || 502, headers);
          r.pipe(res);
          r.on("end", resolve);
          r.on("error", () => resolve());
        },
      );
      up.on("error", (e) => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: `${route.prefix} is not reachable: ${e.message}` }));
        else res.destroy();
        resolve();
      });
      req.pipe(up);
      res.on("close", () => up.destroy());
    });
    return true;
  }

  /** WebSocket upgrades (noVNC's websockify). */
  function upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer, pub: boolean) {
    const url = new URL(req.url || "/", "http://x");
    const route = match(url.pathname, pub);
    if (!route || (route.auth === "admin" && !signedIn(req))) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const target = new URL(route.target);
    const up = net.connect(Number(target.port || 80), target.hostname, () => {
      const headers = forwardHeaders(req, route, target);
      const lines = [`${req.method} ${upstreamPath(route, url)} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) for (const value of Array.isArray(v) ? v : [v]) if (value !== undefined) lines.push(`${k}: ${value}`);
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const close = () => {
      up.destroy();
      socket.destroy();
    };
    up.on("error", close);
    socket.on("error", close);
    up.on("close", () => socket.destroy());
    socket.on("close", () => up.destroy());
  }

  return { routes, handle, upgrade };
}
