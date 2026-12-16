// OAuth 2.1 authorization server for the gateway, so hosted MCP clients (Claude, ChatGPT, …) that can't send a
// static API key can connect. Implements what the MCP authorization spec asks for:
//   * RFC 9728 protected-resource metadata  /.well-known/oauth-protected-resource[/mcp]
//   * RFC 8414 authorization-server metadata /.well-known/oauth-authorization-server
//   * RFC 7591 dynamic client registration   /oauth/register
//   * authorization code + PKCE (S256 only)  /oauth/authorize, /oauth/token
//   * refresh-token rotation, RFC 7009 revocation /oauth/revoke
// Consent is given on the gateway's own page by typing an *admin* API key and picking which browser instances
// the client may drive. A grant then acts like a non-admin API key restricted to exactly those instances.
import type http from "node:http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiKey } from "./gateway.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const b64u = (b: Buffer) => b.toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const ACCESS_TTL = Number(process.env.NOHEAD_OAUTH_ACCESS_MINUTES || 60) * 60;
const REFRESH_TTL = Number(process.env.NOHEAD_OAUTH_REFRESH_DAYS || 30) * 86400;
const CODE_TTL = 300;
const PENDING_TTL = 900;
const MAX_CLIENTS = 500;

interface Client {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  auth_method: "none" | "client_secret_post" | "client_secret_basic";
  secret_hash?: string;
  created: string;
  last_used?: string;
}
interface Grant {
  id: string;
  name: string; // session namespace, e.g. oauth-claude-3f2a
  client_id: string;
  client_name: string;
  browsers: string[]; // exact instance specs: "chrome", "chrome:main", "firefox"
  created: string;
  last_used?: string;
  resource?: string;
  refresh_hash: string;
  refresh_exp: number;
  access: { hash: string; exp: number }[];
}
interface Store {
  clients: Client[];
  grants: Grant[];
}

// ---------------------------------------------------------------- TOTP (second factor on the consent page)
// RFC 6238: SHA-1, 6 digits, 30 s steps, ±1 step tolerance, and a code (step) can't be used twice.
const TOTP_REQUIRED = process.env.NOHEAD_OAUTH_REQUIRE_TOTP !== "0";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32encode(buf: Buffer) {
  let bits = 0, val = 0, out = "";
  for (const b of buf) {
    val = ((val << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s: string) {
  const out: number[] = [];
  let bits = 0, val = 0;
  for (const ch of s.toUpperCase().replace(/[\s=-]/g, "")) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    val = ((val << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export function totpCode(secret: string, step: number) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
interface TotpState {
  secret: string;
  active: boolean;
  created: string;
  last_step?: number;
  label?: string;
}
export function createTotp(dataDir: string) {
  const PATH = join(dataDir, "totp.json");
  const read = (): TotpState | null => {
    try {
      return JSON.parse(readFileSync(PATH, "utf8"));
    } catch {
      return null;
    }
  };
  const write = (t: TotpState | null) => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (!t) return writeFileSync(PATH, "null\n", { mode: 0o600 });
    const tmp = PATH + ".tmp";
    writeFileSync(tmp, JSON.stringify(t, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, PATH);
  };
  const step = () => Math.floor(Date.now() / 30_000);
  /** Returns the matching time step, or -1. */
  const match = (t: TotpState, code: string) => {
    const c = code.replace(/\s/g, "");
    if (!/^\d{6}$/.test(c)) return -1;
    const s = step();
    for (const d of [0, -1, 1]) {
      const want = Buffer.from(totpCode(t.secret, s + d)), got = Buffer.from(c);
      if (timingSafeEqual(want, got)) return s + d;
    }
    return -1;
  };
  return {
    required: TOTP_REQUIRED,
    active: () => !!read()?.active,
    status: () => {
      const t = read();
      return { configured: !!t?.active, pending_setup: !!t && !t.active, required_for_oauth: TOTP_REQUIRED, created: t?.created ?? null };
    },
    /** Start (or restart) setup: a new secret that becomes active after `activate` with a valid code. */
    setup(label = "NoHeadless") {
      const cur = read();
      if (cur?.active) throw new Error("TOTP is already active; run `totp reset` first (needs shell access to the gateway)");
      const secret = b32encode(randomBytes(20));
      write({ secret, active: false, created: new Date().toISOString(), label });
      const issuer = "NoHeadless";
      const uri = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
      return { secret, otpauth_uri: uri, next: "add it to your authenticator app, then run: nohead gateway totp activate <6-digit code>" };
    },
    activate(code: string) {
      const t = read();
      if (!t) throw new Error("run `totp setup` first");
      if (t.active) throw new Error("TOTP is already active");
      const s = match(t, code);
      if (s < 0) throw new Error("code doesn't match; check the device clock and try the current code");
      write({ ...t, active: true, last_step: s });
      return { activated: true };
    },
    reset() {
      write(null);
      return { reset: true, note: TOTP_REQUIRED ? "OAuth approvals are blocked until TOTP is set up again" : "OAuth approvals need only the admin key now" };
    },
    /** Verify a code for an active secret; each time step is accepted once. */
    verify(code: string) {
      const t = read();
      if (!t?.active) return false;
      const s = match(t, code);
      if (s < 0 || (t.last_step !== undefined && s <= t.last_step)) return false;
      write({ ...t, last_step: s });
      return true;
    },
  };
}

export interface Instance {
  spec: string; // "chrome" or "chrome:main"
  browser: string;
  label: string | null;
  hostname: string;
}
export interface OAuthDeps {
  dataDir: string;
  findKey: (raw?: string) => ApiKey | null;
  instances: () => Instance[];
  access: (e: any) => void;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
function redirectAllowed(u: string) {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === "https:") return true;
    if (x.protocol === "http:") return LOOPBACK.has(x.hostname);
    if (["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"].includes(x.protocol)) return false;
    return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(x.protocol); // private-use URI scheme (RFC 8252 §7.1), e.g. com.example.app:
  } catch {
    return false;
  }
}
function redirectMatches(registered: string, given: string) {
  if (registered === given) return true;
  // RFC 8252 §7.3: loopback redirects may use any port
  try {
    const a = new URL(registered), b = new URL(given);
    return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "client";

async function readRaw(req: http.IncomingMessage, limit = 64 * 1024) {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function readParams(req: http.IncomingMessage): Promise<Record<string, string | string[]>> {
  const raw = await readRaw(req);
  const ct = String(req.headers["content-type"] || "");
  if (ct.includes("application/json")) {
    const j = raw ? JSON.parse(raw) : {};
    return j && typeof j === "object" ? j : {};
  }
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}
const str = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? "") : v == null ? "" : String(v));
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v == null || v === "" ? [] : [String(v)]);

export function createOAuth(deps: OAuthDeps) {
  const PATH = join(deps.dataDir, "oauth.json");
  const totp = createTotp(deps.dataDir);
  let store: Store = { clients: [], grants: [] };
  let mtime = 0;
  const load = () => {
    try {
      const m = statSync(PATH).mtimeMs;
      if (m === mtime) return;
      store = JSON.parse(readFileSync(PATH, "utf8"));
      store.clients ??= [];
      store.grants ??= [];
      mtime = m;
    } catch {}
  };
  const save = () => {
    mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
    const tmp = PATH + ".tmp";
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, PATH);
    try {
      mtime = statSync(PATH).mtimeMs;
    } catch {}
  };
  load();

  // in-memory, short-lived
  const pending = new Map<string, { exp: number; client_id: string; redirect_uri: string; redirect_given: boolean; state?: string; code_challenge: string; scope: string; resource?: string; issuer: string }>();
  const codes = new Map<string, { exp: number; client_id: string; redirect_uri: string; redirect_given: boolean; code_challenge: string; browsers: string[]; scope: string; resource?: string }>();
  const failures = new Map<string, number[]>(); // ip -> timestamps of bad admin keys
  let globalFailures: number[] = [];
  let registrations: number[] = [];
  setInterval(() => {
    const t = now();
    for (const [k, v] of pending) if (v.exp < t) pending.delete(k);
    for (const [k, v] of codes) if (v.exp < t) codes.delete(k);
    load();
    let dirty = false;
    for (const g of store.grants) {
      const before = g.access.length;
      g.access = g.access.filter((a) => a.exp > t);
      if (g.access.length !== before) dirty = true;
    }
    const alive = store.grants.filter((g) => g.refresh_exp > t);
    if (alive.length !== store.grants.length) (store.grants = alive), (dirty = true);
    if (dirty) save();
  }, 60_000).unref();

  const clientIp = (req: http.IncomingMessage) =>
    String(req.headers["cf-connecting-ip"] || String(req.headers["x-forwarded-for"] || "").split(",")[0] || req.socket.remoteAddress || "").trim();
  const tooManyFailures = (ip: string) => {
    const t = Date.now(), win = 10 * 60_000;
    globalFailures = globalFailures.filter((x) => t - x < win);
    const mine = (failures.get(ip) ?? []).filter((x) => t - x < win);
    failures.set(ip, mine);
    return mine.length >= 5 || globalFailures.length >= 30;
  };
  const noteFailure = (ip: string) => {
    failures.set(ip, [...(failures.get(ip) ?? []), Date.now()]);
    globalFailures.push(Date.now());
  };

  const cors = (res: http.ServerResponse) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "authorization, content-type, mcp-protocol-version");
    res.setHeader("access-control-max-age", "600");
  };
  const json = (res: http.ServerResponse, code: number, obj: any, extra: Record<string, string> = {}) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", ...extra }).end(JSON.stringify(obj));
  };
  const oerr = (res: http.ServerResponse, code: number, error: string, description?: string, extra: Record<string, string> = {}) => json(res, code, { error, ...(description ? { error_description: description } : {}) }, extra);
  const page = (res: http.ServerResponse, code: number, title: string, body: string) => {
    res
      .writeHead(code, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // no form-action: Chrome applies it to the redirect that follows the form post (to the client's callback)
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      })
      .end(PAGE(title, body));
  };

  function metadata(base: string) {
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ["browser"],
      authorization_response_iss_parameter_supported: true,
      service_documentation: "https://github.com/410-dev/NoHeadlessMCP/blob/main/docs/GATEWAY.md",
    };
  }
  const resourceMetadata = (base: string, path: string) => ({
    resource: `${base}${path}`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: ["browser"],
    resource_name: "NoHeadless browser",
  });

  function getClient(id: string) {
    load();
    return store.clients.find((c) => c.client_id === id);
  }
  /** Authenticate the client at the token/revocation endpoints. */
  function authClient(req: http.IncomingMessage, p: Record<string, unknown>): Client | string {
    let id = str(p.client_id), secret = str(p.client_secret);
    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Basic ")) {
      const dec = Buffer.from(auth.slice(6), "base64").toString("utf8");
      const i = dec.indexOf(":");
      if (i > 0) (id = decodeURIComponent(dec.slice(0, i))), (secret = decodeURIComponent(dec.slice(i + 1)));
    }
    const c = id ? getClient(id) : undefined;
    if (!c) return "unknown client_id";
    if (c.auth_method !== "none") {
      if (!secret || !c.secret_hash) return "client authentication failed";
      const a = Buffer.from(sha(secret), "hex"), b = Buffer.from(c.secret_hash, "hex");
      if (a.length !== b.length || !timingSafeEqual(a, b)) return "client authentication failed";
    }
    return c;
  }

  function issueTokens(g: Grant) {
    const access = "nho_" + b64u(randomBytes(32));
    const refresh = "nhr_" + b64u(randomBytes(32));
    const t = now();
    g.access = [...g.access.filter((a) => a.exp > t).slice(-4), { hash: sha(access), exp: t + ACCESS_TTL }];
    g.refresh_hash = sha(refresh);
    g.refresh_exp = t + REFRESH_TTL;
    g.last_used = new Date().toISOString();
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: "browser" };
  }

  // ---------------------------------------------------------------- endpoints
  async function register(req: http.IncomingMessage, res: http.ServerResponse) {
    const t = Date.now();
    registrations = registrations.filter((x) => t - x < 60_000);
    if (registrations.length >= 20) return oerr(res, 429, "temporarily_unavailable", "too many registrations; try again in a minute");
    let p: any;
    try {
      p = await readParams(req);
    } catch {
      return oerr(res, 400, "invalid_client_metadata", "body must be JSON");
    }
    const uris = list(p.redirect_uris).map((u) => u.trim()).filter(Boolean);
    if (!uris.length || uris.length > 10) return oerr(res, 400, "invalid_redirect_uri", "redirect_uris: 1 to 10 URIs required");
    const badUri = uris.find((u) => !redirectAllowed(u));
    if (badUri) return oerr(res, 400, "invalid_redirect_uri", `redirect URI not allowed (https, http loopback or a private-use scheme only): ${badUri}`);
    const method = str(p.token_endpoint_auth_method) || "client_secret_basic";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return oerr(res, 400, "invalid_client_metadata", "unsupported token_endpoint_auth_method");
    const gt = list(p.grant_types);
    if (gt.length && gt.some((g) => !["authorization_code", "refresh_token"].includes(g))) return oerr(res, 400, "invalid_client_metadata", "unsupported grant_types");
    load();
    if (store.clients.length >= MAX_CLIENTS) {
      // prune clients that never completed an authorization and are older than a day
      const used = new Set(store.grants.map((g) => g.client_id));
      store.clients = store.clients.filter((c) => used.has(c.client_id) || c.last_used || Date.now() - Date.parse(c.created) < 86400_000);
      if (store.clients.length >= MAX_CLIENTS) return oerr(res, 400, "invalid_client_metadata", "client limit reached; delete clients in the admin UI");
    }
    registrations.push(t);
    const client: Client = {
      client_id: "nhc_" + b64u(randomBytes(12)),
      client_name: (str(p.client_name) || "MCP client").replace(/[\u0000-\u001f]/g, "").slice(0, 80),
      redirect_uris: uris,
      auth_method: method as Client["auth_method"],
      created: new Date().toISOString(),
    };
    let secret: string | undefined;
    if (method !== "none") {
      secret = "nhs_" + b64u(randomBytes(32));
      client.secret_hash = sha(secret);
    }
    store.clients.push(client);
    save();
    deps.access({ ip: clientIp(req), oauth: "register", client: client.client_name, client_id: client.client_id });
    return json(res, 201, {
      client_id: client.client_id,
      client_id_issued_at: Math.floor(Date.parse(client.created) / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: client.client_name,
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "browser",
    });
  }

  function authorizeGet(req: http.IncomingMessage, res: http.ServerResponse, url: URL, base: string) {
    const q = url.searchParams;
    const client = getClient(q.get("client_id") || "");
    if (!client) return page(res, 400, "잘못된 요청", `<p>등록되지 않은 클라이언트입니다 (<code>client_id</code>). 클라이언트에서 연결을 처음부터 다시 시도하세요.</p>`);
    let redirect = q.get("redirect_uri") || "";
    const redirectGiven = !!redirect;
    if (!redirect) {
      if (client.redirect_uris.length !== 1) return page(res, 400, "잘못된 요청", `<p><code>redirect_uri</code>가 필요합니다.</p>`);
      redirect = client.redirect_uris[0];
    }
    if (!client.redirect_uris.some((r) => redirectMatches(r, redirect))) return page(res, 400, "잘못된 요청", `<p>등록되지 않은 <code>redirect_uri</code>입니다.</p>`);
    const back = (error: string, desc: string) => {
      const u = new URL(redirect);
      u.searchParams.set("error", error);
      u.searchParams.set("error_description", desc);
      if (q.get("state")) u.searchParams.set("state", q.get("state")!);
      u.searchParams.set("iss", base);
      res.writeHead(302, { location: u.toString(), "cache-control": "no-store" }).end();
    };
    if (q.get("response_type") !== "code") return back("unsupported_response_type", "only response_type=code is supported");
    const challenge = q.get("code_challenge") || "";
    if (!challenge || (q.get("code_challenge_method") || "plain") !== "S256") return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return back("invalid_request", "malformed code_challenge");

    const id = b64u(randomBytes(18));
    pending.set(id, { exp: now() + PENDING_TTL, client_id: client.client_id, redirect_uri: redirect, redirect_given: redirectGiven, state: q.get("state") ?? undefined, code_challenge: challenge, scope: "browser", resource: q.get("resource") ?? undefined, issuer: base });
    renderConsent(res, id, client, redirect);
  }

  function renderConsent(res: http.ServerResponse, id: string, client: Client, redirect: string, error?: string, checked?: string[]) {
    const inst = deps.instances();
    const seen = new Set<string>();
    const rows = inst
      .filter((i) => !seen.has(i.spec) && seen.add(i.spec))
      .map((i) => {
        const on = checked ? checked.includes(i.spec) : !i.label;
        return `<label class="chk"><input type="checkbox" name="b" value="${esc(i.spec)}"${on ? " checked" : ""}><span><b>${esc(i.spec)}</b> <small>${esc(i.hostname)}${i.label ? " · 라벨된 프로필 (실제 로그인 정보가 있을 수 있음)" : ""}</small></span></label>`;
      })
      .join("");
    let host = redirect;
    try {
      host = new URL(redirect).host || redirect;
    } catch {}
    page(
      res,
      200,
      "NoHeadless 접근 승인",
      `<h1>브라우저 접근 승인</h1>
<p class="lead"><b>${esc(client.client_name)}</b> 이(가) 이 게이트웨이를 통해 브라우저를 조작하려고 합니다.</p>
<p class="meta">승인 후 이동할 주소: <code>${esc(host)}</code></p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/oauth/authorize" autocomplete="off">
<input type="hidden" name="req" value="${esc(id)}">
${totp.required && !totp.active() ? `<p class="err">2단계 인증(TOTP)이 아직 설정되지 않아 승인할 수 없습니다. 게이트웨이 머신에서 <code>scripts/totp-setup.sh</code>를 실행하세요.</p>` : ""}
<fieldset><legend>허용할 브라우저</legend>${rows || `<p class="err">연결된 브라우저가 없습니다. 브라우저를 켜고 새로고침하세요.</p>`}</fieldset>
<label class="f">관리자 API 키<input type="password" name="admin_key" placeholder="nhk_…" required autofocus></label>
${totp.active() ? `<label class="f">인증 앱 코드 (6자리)<input type="text" name="totp" inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" placeholder="123456" required></label>` : ""}
<div class="row"><button class="btn primary" name="action" value="approve">승인</button><button class="btn" name="action" value="deny" formnovalidate>거부</button></div>
</form>
<p class="meta">승인하면 이 클라이언트는 선택한 브라우저에서 자기 탭을 열고 읽고 조작할 수 있습니다. 관리 화면의 <b>OAuth</b> 탭에서 언제든 철회할 수 있습니다.</p>`,
    );
  }

  async function authorizePost(req: http.IncomingMessage, res: http.ServerResponse) {
    let p: Record<string, string | string[]>;
    try {
      p = await readParams(req);
    } catch {
      return page(res, 400, "잘못된 요청", "<p>요청을 읽을 수 없습니다.</p>");
    }
    const id = str(p.req);
    const pr = pending.get(id);
    if (!pr || pr.exp < now()) return page(res, 400, "만료됨", "<p>승인 요청이 만료되었습니다. 클라이언트에서 연결을 다시 시도하세요.</p>");
    const client = getClient(pr.client_id);
    if (!client) return page(res, 400, "잘못된 요청", "<p>클라이언트가 삭제되었습니다.</p>");
    const redirectTo = (params: Record<string, string>) => {
      pending.delete(id);
      const u = new URL(pr.redirect_uri);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (pr.state !== undefined) u.searchParams.set("state", pr.state);
      u.searchParams.set("iss", pr.issuer);
      res.writeHead(302, { location: u.toString(), "cache-control": "no-store" }).end();
    };
    const ip = clientIp(req);
    if (str(p.action) === "deny") {
      deps.access({ ip, oauth: "deny", client: client.client_name });
      return redirectTo({ error: "access_denied", error_description: "the user denied the request" });
    }
    const chosen = list(p.b);
    if (tooManyFailures(ip)) return renderConsent(res, id, client, pr.redirect_uri, "실패가 너무 많습니다. 10분 뒤에 다시 시도하세요.", chosen);
    if (totp.required && !totp.active()) return renderConsent(res, id, client, pr.redirect_uri, "2단계 인증이 설정되지 않았습니다.", chosen);
    const admin = deps.findKey(str(p.admin_key).trim());
    // check both factors before answering, and don't say which one failed
    const secondOk = !admin?.admin ? false : totp.active() ? totp.verify(str(p.totp)) : true;
    if (!admin?.admin || !secondOk) {
      noteFailure(ip);
      deps.access({ ip, oauth: "consent", client: client.client_name, status: 401 });
      return renderConsent(res, id, client, pr.redirect_uri, totp.active() ? "관리자 키 또는 인증 코드가 올바르지 않습니다." : "관리자 키가 올바르지 않습니다.", chosen);
    }
    const valid = new Set(deps.instances().map((i) => i.spec));
    const browsers = [...new Set(chosen)].filter((b) => valid.has(b));
    if (!browsers.length) return renderConsent(res, id, client, pr.redirect_uri, "허용할 브라우저를 하나 이상 고르세요.", chosen);
    const code = b64u(randomBytes(32));
    codes.set(sha(code), { exp: now() + CODE_TTL, client_id: client.client_id, redirect_uri: pr.redirect_uri, redirect_given: pr.redirect_given, code_challenge: pr.code_challenge, browsers, scope: pr.scope, resource: pr.resource });
    deps.access({ ip, key: admin.name, oauth: "approve", client: client.client_name, browsers, totp: totp.active() });
    redirectTo({ code });
  }

  async function token(req: http.IncomingMessage, res: http.ServerResponse) {
    let p: Record<string, string | string[]>;
    try {
      p = await readParams(req);
    } catch {
      return oerr(res, 400, "invalid_request", "unreadable body");
    }
    const c = authClient(req, p);
    if (typeof c === "string") return oerr(res, 401, "invalid_client", c, { "www-authenticate": 'Basic realm="noheadless"' });
    const gt = str(p.grant_type);
    if (gt === "authorization_code") {
      const h = sha(str(p.code));
      const code = codes.get(h);
      codes.delete(h); // single use, even on failure
      if (!code || code.exp < now() || code.client_id !== c.client_id) return oerr(res, 400, "invalid_grant", "invalid or expired authorization code");
      const ru = str(p.redirect_uri);
      if (code.redirect_given ? ru !== code.redirect_uri : ru && ru !== code.redirect_uri) return oerr(res, 400, "invalid_grant", "redirect_uri mismatch");
      const verifier = str(p.code_verifier);
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oerr(res, 400, "invalid_grant", "invalid code_verifier");
      const got = Buffer.from(b64u(createHash("sha256").update(verifier).digest())), want = Buffer.from(code.code_challenge);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return oerr(res, 400, "invalid_grant", "PKCE verification failed");
      load();
      const gid = b64u(randomBytes(9));
      const g: Grant = {
        id: gid,
        name: `oauth-${slug(c.client_name)}-${gid.slice(0, 4).replace(/[^A-Za-z0-9]/g, "x")}`,
        client_id: c.client_id,
        client_name: c.client_name,
        browsers: code.browsers,
        created: new Date().toISOString(),
        resource: code.resource,
        refresh_hash: "",
        refresh_exp: 0,
        access: [],
      };
      const out = issueTokens(g);
      store.grants.push(g);
      c.last_used = g.created;
      save();
      deps.access({ ip: clientIp(req), oauth: "token", client: c.client_name, grant: g.name });
      return json(res, 200, out);
    }
    if (gt === "refresh_token") {
      load();
      const h = sha(str(p.refresh_token));
      const g = store.grants.find((x) => x.refresh_hash === h);
      if (!g || g.refresh_exp < now() || g.client_id !== c.client_id) return oerr(res, 400, "invalid_grant", "invalid or expired refresh token");
      const out = issueTokens(g);
      save();
      return json(res, 200, out);
    }
    return oerr(res, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
  }

  async function revoke(req: http.IncomingMessage, res: http.ServerResponse) {
    let p: Record<string, string | string[]>;
    try {
      p = await readParams(req);
    } catch {
      return oerr(res, 400, "invalid_request");
    }
    const c = authClient(req, p);
    if (typeof c === "string") return oerr(res, 401, "invalid_client", c);
    const h = sha(str(p.token));
    load();
    const byRefresh = store.grants.find((g) => g.refresh_hash === h && g.client_id === c.client_id);
    if (byRefresh) {
      store.grants = store.grants.filter((g) => g !== byRefresh);
      save();
    } else {
      const g = store.grants.find((x) => x.client_id === c.client_id && x.access.some((a) => a.hash === h));
      if (g) {
        g.access = g.access.filter((a) => a.hash !== h);
        save();
      }
    }
    res.writeHead(200, { "cache-control": "no-store" }).end();
  }

  // ---------------------------------------------------------------- public API
  let lastTouch = 0;
  return {
    /** Handles /.well-known/* and /oauth/*. Returns false when the path isn't an OAuth path. */
    async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL, base: string): Promise<boolean> {
      const p = url.pathname;
      const isMeta = p.startsWith("/.well-known/");
      if (!isMeta && !p.startsWith("/oauth/")) return false;
      if (p !== "/oauth/authorize") cors(res);
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return true;
      }
      if (isMeta) {
        if (req.method !== "GET") return oerr(res, 405, "invalid_request"), true;
        if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") return json(res, 200, metadata(base), { "cache-control": "max-age=300" }), true;
        if (p === "/.well-known/oauth-protected-resource") return json(res, 200, resourceMetadata(base, "/mcp"), { "cache-control": "max-age=300" }), true;
        if (p.startsWith("/.well-known/oauth-protected-resource/")) return json(res, 200, resourceMetadata(base, p.slice("/.well-known/oauth-protected-resource".length)), { "cache-control": "max-age=300" }), true;
        if (p.startsWith("/.well-known/oauth-authorization-server/")) return json(res, 200, metadata(base), { "cache-control": "max-age=300" }), true;
        res.writeHead(404).end();
        return true;
      }
      if (p === "/oauth/register" && req.method === "POST") return await register(req, res), true;
      if (p === "/oauth/authorize" && req.method === "GET") return authorizeGet(req, res, url, base), true;
      if (p === "/oauth/authorize" && req.method === "POST") return await authorizePost(req, res), true;
      if (p === "/oauth/token" && req.method === "POST") return await token(req, res), true;
      if (p === "/oauth/revoke" && req.method === "POST") return await revoke(req, res), true;
      oerr(res, 404, "invalid_request", "unknown OAuth endpoint");
      return true;
    },
    /** Resolve an OAuth access token to a key-like principal restricted to the granted browser instances. */
    authenticate(raw?: string): ApiKey | null {
      if (!raw?.startsWith("nho_")) return null;
      load();
      const h = sha(raw), t = now();
      for (const g of store.grants) {
        if (!g.access.some((a) => a.hash === h && a.exp > t)) continue;
        if (Date.now() - lastTouch > 60_000) {
          lastTouch = Date.now();
          g.last_used = new Date().toISOString();
          save();
        }
        return { id: "oauth-" + g.id, name: g.name, hash: "", prefix: raw.slice(0, 8), created: g.created, instances: g.browsers, oauth: true };
      }
      return null;
    },
    wwwAuthenticate(base: string, path: string, invalid: boolean) {
      return `Bearer realm="noheadless", resource_metadata="${base}/.well-known/oauth-protected-resource${path === "/mcp" ? "/mcp" : ""}"${invalid ? ', error="invalid_token"' : ""}`;
    },
    list() {
      load();
      const t = now();
      return {
        totp: totp.status(),
        clients: store.clients.map(({ secret_hash, ...c }) => ({ ...c, confidential: !!secret_hash, grants: store.grants.filter((g) => g.client_id === c.client_id).length })),
        grants: store.grants.map((g) => ({ id: g.id, name: g.name, client_id: g.client_id, client_name: g.client_name, browsers: g.browsers, created: g.created, last_used: g.last_used, resource: g.resource, refresh_expires: new Date(g.refresh_exp * 1000).toISOString(), active_access_tokens: g.access.filter((a) => a.exp > t).length })),
      };
    },
    revokeGrant(id: string) {
      load();
      const g = store.grants.find((x) => x.id === id || x.name === id);
      if (!g) throw new Error("no such grant");
      store.grants = store.grants.filter((x) => x !== g);
      save();
      return { revoked: g.name };
    },
    deleteClient(id: string) {
      load();
      const c = store.clients.find((x) => x.client_id === id);
      if (!c) throw new Error("no such client");
      store.clients = store.clients.filter((x) => x !== c);
      const n = store.grants.length;
      store.grants = store.grants.filter((g) => g.client_id !== id);
      save();
      return { deleted: c.client_name, grants_revoked: n - store.grants.length };
    },
  };
}
export type OAuth = ReturnType<typeof createOAuth>;

const PAGE = (title: string, body: string) => `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
:root{--bg:#f6f6f8;--panel:#fff;--text:#16161d;--muted:#6b6b7b;--line:#e4e4ea;--accent:#6d28d9;--danger:#b42318;--danger-soft:#fee4e2}
@media (prefers-color-scheme:dark){:root{--bg:#0f0f14;--panel:#17171f;--text:#ececf1;--muted:#9a9aab;--line:#2a2a36;--accent:#a78bfa;--danger:#f97066;--danger-soft:#3b1a17}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",system-ui,sans-serif}
main{max-width:460px;margin:8vh auto;padding:0 16px}.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:22px 22px 18px}
h1{font-size:18px;margin:0 0 10px}.lead{margin:0 0 6px}.meta{color:var(--muted);font-size:13px;margin:10px 0}
code{font:12.5px ui-monospace,Menlo,monospace;background:var(--bg);padding:1px 5px;border-radius:5px;word-break:break-all}
.err{background:var(--danger-soft);color:var(--danger);padding:8px 11px;border-radius:8px;font-size:14px}
fieldset{border:1px solid var(--line);border-radius:9px;margin:14px 0;padding:8px 12px}legend{font-size:13px;color:var(--muted);padding:0 4px}
.chk{display:flex;gap:9px;align-items:flex-start;padding:5px 0;cursor:pointer}.chk input{margin-top:5px;accent-color:var(--accent)}.chk small{color:var(--muted)}
.f{display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--muted);margin:12px 0}
input[type=password]{font:inherit;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:9px 10px}
.row{display:flex;gap:10px;margin-top:14px}.btn{font:inherit;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:8px;padding:9px 16px;cursor:pointer}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}@media (prefers-color-scheme:dark){.btn.primary{color:#120a26}}
</style></head><body><main><div class="card">${body}</div></main></body></html>`;
