// OAuth flow against a gateway's public URL, the way hosted MCP clients (Claude, ChatGPT) drive it:
// discovery -> dynamic registration -> consent (admin key) -> code + PKCE -> MCP calls -> refresh -> revoke.
// Opens no tabs. Usage:
//   NOHEAD_ADMIN_KEY=nhk_... node tests/e2e/oauth.mjs https://browser-mcp.example.com [browser-spec]
// (without NOHEAD_ADMIN_KEY it reads ~/.nohead/gateway-admin.key)
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = (process.argv[2] || process.env.NOHEAD_PUBLIC_URL || "").replace(/\/+$/, "");
const SPECS = (process.argv[3] || "chrome").split(","); // e.g. "chrome,chrome:main"
if (!BASE) throw new Error("usage: node tests/e2e/oauth.mjs <public base url> [browser spec]");
const ADMIN = (process.env.NOHEAD_ADMIN_KEY || readFileSync(join(homedir(), ".nohead", "gateway-admin.key"), "utf8")).trim();
const REDIRECT = "http://127.0.0.1:53682/callback";
// second factor: NOHEAD_TOTP_SECRET (base32) when the gateway has TOTP turned on
const TOTP = process.env.NOHEAD_TOTP_SECRET;
const totp = (offset = 0) => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, val = 0;
  const key = [];
  for (const ch of TOTP.toUpperCase()) {
    val = ((val << 5) | A.indexOf(ch)) & 0xffff;
    bits += 5;
    if (bits >= 8) key.push((val >>> (bits - 8)) & 255), (bits -= 8);
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const h = createHmac("sha1", Buffer.from(key)).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
};

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  cond ? pass++ : fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
};
// object -> form body; a `b` array becomes repeated b= fields
const form = (o) => new URLSearchParams(Object.entries(o).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]))).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };

// 1. discovery
const unauth = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
const wa = unauth.headers.get("www-authenticate") || "";
ok("401 with resource_metadata", unauth.status === 401 && wa.includes("resource_metadata="), wa);
const prm = await (await fetch(wa.match(/resource_metadata="([^"]+)"/)[1])).json();
ok("protected resource metadata", prm.resource === `${BASE}/mcp` && prm.authorization_servers?.[0] === BASE);
const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
ok("authorization server metadata", asm.issuer === BASE && asm.code_challenge_methods_supported?.includes("S256") && !!asm.registration_endpoint);
ok("admin UI not on public URL", (await fetch(`${BASE}/admin/`)).status === 404);
ok("RPC not on public URL", (await fetch(`${BASE}/v1/rpc`, { method: "POST" })).status === 404);

// 2. registration
const reg = await (await fetch(asm.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "oauth-e2e", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }) })).json();
ok("dynamic registration", !!reg.client_id && !reg.client_secret, reg.client_id);
const badReg = await fetch(asm.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
ok("non-loopback http redirect rejected", badReg.status === 400);

// 3. authorize + consent
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(8).toString("hex");
const authUrl = `${asm.authorization_endpoint}?` + form({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state, scope: "browser", resource: `${BASE}/mcp` });
const consent = await (await fetch(authUrl)).text();
const reqId = consent.match(/name="req" value="([^"]+)"/)?.[1];
ok("consent page", !!reqId && consent.includes("oauth-e2e"));
ok(`consent lists ${SPECS}`, SPECS.every((x) => consent.includes(`value="${x}"`)));
const noPkce = await fetch(authUrl.replace(/&code_challenge=[^&]+/, ""), { redirect: "manual" });
ok("missing PKCE -> error redirect", noPkce.status === 302 && noPkce.headers.get("location").includes("error=invalid_request"));
const wrong = await fetch(asm.authorization_endpoint, { method: "POST", headers: FORM, body: form({ req: reqId, action: "approve", admin_key: "nhk_wrong", b: SPECS }), redirect: "manual" });
ok("wrong admin key refused", wrong.status === 200 && (await wrong.text()).includes("올바르지 않습니다") && !wrong.headers.get("location"));
if (TOTP) {
  ok("consent asks for TOTP", consent.includes('name="totp"'));
  const noCode = await fetch(asm.authorization_endpoint, { method: "POST", headers: FORM, body: form({ req: reqId, action: "approve", admin_key: ADMIN, b: SPECS }), redirect: "manual" });
  ok("admin key without TOTP refused", noCode.status === 200 && (await noCode.text()).includes("인증 코드가 올바르지 않습니다"));
  const badCode = await fetch(asm.authorization_endpoint, { method: "POST", headers: FORM, body: form({ req: reqId, action: "approve", admin_key: ADMIN, b: SPECS, totp: totp(5) }), redirect: "manual" });
  ok("wrong TOTP refused", badCode.status === 200 && !badCode.headers.get("location"));
} else ok("consent without TOTP is blocked (TOTP required by default)", consent.includes("2단계 인증(TOTP)이 아직 설정되지 않아"));
const appr = await fetch(asm.authorization_endpoint, { method: "POST", headers: FORM, body: form({ req: reqId, action: "approve", admin_key: ADMIN, b: SPECS, ...(TOTP ? { totp: totp() } : {}) }), redirect: "manual" });
const loc = new URL(appr.headers.get("location") || "http://x/");
ok("approve -> redirect with code", appr.status === 302 && loc.origin + loc.pathname === REDIRECT && loc.searchParams.get("state") === state && loc.searchParams.get("iss") === BASE && !!loc.searchParams.get("code"));
const code = loc.searchParams.get("code");
if (TOTP) {
  // the same TOTP code can't approve a second request
  const again = await (await fetch(authUrl)).text();
  const req2 = again.match(/name="req" value="([^"]+)"/)?.[1];
  const reuse = await fetch(asm.authorization_endpoint, { method: "POST", headers: FORM, body: form({ req: req2, action: "approve", admin_key: ADMIN, b: SPECS, totp: totp() }), redirect: "manual" });
  ok("TOTP code can't be reused", reuse.status === 200 && !reuse.headers.get("location"));
}

// 4. token
const tokenReq = (o) => fetch(asm.token_endpoint, { method: "POST", headers: FORM, body: form(o) });
const badVer = await tokenReq({ grant_type: "authorization_code", code: "nope", redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier });
ok("bad code -> invalid_grant", badVer.status === 400 && (await badVer.json()).error === "invalid_grant");
const tok = await (await tokenReq({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier })).json();
ok("code exchange", tok.access_token?.startsWith("nho_") && tok.refresh_token?.startsWith("nhr_") && tok.token_type === "Bearer");
const replay = await tokenReq({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier });
ok("code is single-use", replay.status === 400);

// 5. MCP with the access token
const mcp = async (accessToken) => {
  const client = new Client({ name: "oauth-e2e", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  return client;
};
const c1 = await mcp(tok.access_token);
const tools = await c1.listTools();
ok("MCP tools/list", tools.tools.some((t) => t.name === "snapshot"), `${tools.tools.length} tools`);
const bl = await c1.callTool({ name: "browsers_list", arguments: {} });
const text = bl.content?.[0]?.text || "";
const shown = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] || "[]").map((b) => b.id);
ok("browsers_list shows exactly the granted profiles", JSON.stringify([...shown].sort()) === JSON.stringify([...SPECS].sort()), JSON.stringify(shown));
for (const id of SPECS) {
  const r = await c1.callTool({ name: "browser_select", arguments: { browser: id } });
  ok(`browser_select ${id}`, !r.isError);
}
const other = ["chrome", "chrome:main", "firefox"].find((x) => !SPECS.includes(x));
const denied = await c1.callTool({ name: "browser_select", arguments: { browser: other } });
ok(`browser_select ${other} (not granted) refused`, !!denied.isError);
const info = async (c) => JSON.parse((await c.callTool({ name: "browsers_list", arguments: {} })).content[0].text);
// clients like ChatGPT open a new MCP session per tool call: tabs and the chosen profile must carry over
const s1 = (await info(c1)).session;
await c1.callTool({ name: "browser_select", arguments: { browser: SPECS[SPECS.length - 1] } });
const c2 = await mcp(tok.access_token);
const i2 = await info(c2);
ok("new MCP session shares the grant's browser session", i2.session === s1 && s1.endsWith("/mcp"), s1);
ok("new MCP session keeps the selected profile", i2.selected === SPECS[SPECS.length - 1], i2.selected);
await c2.close();
await c1.close();

// 6. refresh + revoke
const ref = await (await tokenReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id })).json();
ok("refresh", ref.access_token?.startsWith("nho_") && ref.refresh_token !== tok.refresh_token);
const oldRef = await tokenReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id });
ok("old refresh token rotated out", oldRef.status === 400);
await fetch(asm.revocation_endpoint, { method: "POST", headers: FORM, body: form({ token: ref.refresh_token, client_id: reg.client_id }) });
const after = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${ref.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }) });
ok("revoked grant -> 401 invalid_token", after.status === 401 && (after.headers.get("www-authenticate") || "").includes("invalid_token"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
