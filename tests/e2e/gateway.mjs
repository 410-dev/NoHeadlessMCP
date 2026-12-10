// Gateway tests: API-key auth, per-key browser restriction, revocation, cross-key isolation, link token.
// usage: NOHEAD_URL=http://<gateway>:7333 node tests/e2e/gateway.mjs   (gateway container "noheadless-gateway" running)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { start } from "../fixtures/server.mjs";

const URL_ = (process.env.NOHEAD_URL || "").replace(/\/$/, "");
if (!URL_) throw new Error("set NOHEAD_URL");
const dx = (...a) => execFileSync("docker", ["exec", "noheadless-gateway", "node", "/app/nohead.mjs", "gateway", ...a], { encoding: "utf8" });
const addKey = (name, ...extra) => JSON.parse(dx("keys", "add", name, ...extra)).key;
const revoke = (name) => dx("keys", "revoke", name);
let failed = 0, total = 0;
const test = async (name, fn) => {
  total++;
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message.slice(0, 300)}`); }
};
const assert = (c, m) => { if (!c) throw new Error("assertion failed: " + m); };
async function mcp(key, browser) {
  const c = new Client({ name: "gw-test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${URL_}/mcp${browser ? `?browser=${browser}` : ""}`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
    const t = r.content?.find((x) => x.type === "text")?.text;
    if (r.isError) throw new Error(t);
    try { return JSON.parse(t); } catch { return t; }
  };
  return { call, close: () => c.close() };
}
const rpc = (key, method, params = {}, headers = {}) =>
  fetch(`${URL_}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

const server = await start(0);
const base = `http://127.0.0.1:${server.address().port}`;
const suffix = Date.now().toString(36);
const kA = addKey(`t-a-${suffix}`);
const kB = addKey(`t-b-${suffix}`);
const kC = addKey(`t-chrome-${suffix}`, "--browsers", "chrome");
try {
  await test("health without key", async () => {
    const r = await fetch(`${URL_}/health`).then((r) => r.json());
    assert(r.ok && r.browsers.length >= 1, JSON.stringify(r));
  });
  await test("bad / missing key -> 401", async () => {
    assert((await rpc("nhk_wrong", "tabs.list")).status === 401, "rpc");
    assert((await fetch(`${URL_}/mcp`, { method: "POST", body: "{}" })).status === 401, "mcp");
    assert((await fetch(`${URL_}/v1/browsers`, { headers: { "x-api-key": "nope" } })).status === 401, "browsers");
  });
  await test("X-API-Key header works", async () => {
    const r = await fetch(`${URL_}/v1/browsers`, { headers: { "x-api-key": kA } });
    assert(r.status === 200, String(r.status));
  });
  for (const browser of ["chrome", "firefox"]) {
    await test(`MCP over gateway (${browser}): open/snapshot/media/close`, async () => {
      const A = await mcp(kA, browser);
      try {
        const o = await A.call("tab_open", { url: `${base}/media.html` });
        assert(o.tab.owner.startsWith(`t-a-${suffix}/mcp-`), "session namespaced by key: " + o.tab.owner);
        const s = await A.call("snapshot");
        assert(String(s).includes("Media fixture"), "snapshot");
        const m = await A.call("list_media", { kind: ["stream"] });
        assert(m.items.length === 2, "streams");
        await A.call("tab_close");
      } finally { await A.close(); }
    });
  }
  await test("cross-key isolation", async () => {
    const A = await mcp(kA, "chrome");
    const B = await mcp(kB, "chrome");
    try {
      const o = await A.call("tab_open", { url: `${base}/basic.html` });
      let err;
      try { await B.call("snapshot", { tab: o.tab.id }); } catch (e) { err = e; }
      assert(err && /tab_not_owned/.test(err.message), "B accessed A's tab: " + err?.message);
      await A.call("tab_close");
    } finally { await A.close(); await B.close(); }
  });
  await test("per-key browser restriction", async () => {
    const C = await mcp(kC);
    try {
      const l = await C.call("browsers_list");
      assert(l.browsers.every((b) => b.browser === "chrome"), JSON.stringify(l));
      let err;
      try { await C.call("browser_select", { browser: "firefox" }); } catch (e) { err = e; }
      assert(err && /policy_denied/.test(err.message), "firefox should be denied");
    } finally { await C.close(); }
    const r = await rpc(kC, "tabs.list", {}, { "x-nohead-browser": "firefox" }).then((r) => r.json());
    assert(r.error?.data?.code === "policy_denied", JSON.stringify(r));
  });
  await test("JSON-RPC session persists across requests", async () => {
    const h = { "x-nohead-session": "persist", "x-nohead-browser": "chrome" };
    const o = await rpc(kA, "tabs.open", { url: `${base}/page2.html` }, h).then((r) => r.json());
    const s = await rpc(kA, "page.snapshot", {}, h).then((r) => r.json());
    assert(s.result?.snapshot.includes("Second page"), JSON.stringify(s).slice(0, 200));
    const c = await rpc(kA, "tabs.close", { tab: o.result.tab.id }, h).then((r) => r.json());
    assert(c.result?.closed, JSON.stringify(c));
  });
  await test("dev.reload / session.set blocked via gateway", async () => {
    for (const m of ["dev.reload", "session.set"]) {
      const r = await rpc(kA, m, { name: "x" }).then((r) => r.json());
      assert(r.error?.data?.code === "policy_denied", m);
    }
  });
  await test("revoked key -> 401", async () => {
    revoke(`t-b-${suffix}`);
    assert((await rpc(kB, "tabs.list")).status === 401, "still accepted");
  });
  await test("link with bad token rejected", async () => {
    const msg = await new Promise((res, rej) => {
      const s = net.createConnection(Number(process.env.NOHEAD_LINK_PORT || 7334), "127.0.0.1");
      let buf = "";
      s.on("connect", () => s.write(JSON.stringify({ t: "hello", token: "nhl_bad", browser: "evil" }) + "\n"));
      s.on("data", (d) => (buf += d));
      s.on("close", () => res(buf));
      s.on("error", rej);
      setTimeout(() => rej(new Error("no response")), 3000);
    });
    assert(/bad link token/.test(msg), msg);
    const h = await fetch(`${URL_}/health`).then((r) => r.json());
    assert(!h.browsers.includes("evil"), "evil linked");
  });
  // ---------------- admin UI / API
  const kAdm = addKey(`t-adm-${suffix}`, "--admin");
  const adm = (path, method = "GET", body) => fetch(`${URL_}/admin/api/${path}`, { method, headers: { authorization: `Bearer ${kAdm}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  await test("admin UI page served", async () => {
    const r = await fetch(`${URL_}/admin/`);
    const t = await r.text();
    assert(r.status === 200 && t.includes("NoHeadless 관리") && r.headers.get("content-security-policy"), "admin page");
  });
  await test("admin API requires admin key", async () => {
    assert((await fetch(`${URL_}/admin/api/overview`, { headers: { authorization: `Bearer ${kA}` } })).status === 403, "non-admin allowed");
    assert((await fetch(`${URL_}/admin/api/overview`)).status === 401, "anon allowed");
    const r = await rpc(kA, "host.setPolicy", { allowEvaluate: true }).then((r) => r.json());
    assert(r.error?.data?.code === "policy_denied", "setPolicy via rpc not blocked");
  });
  let host;
  await test("admin overview", async () => {
    const o = await adm("overview").then((r) => r.json());
    host = o.hosts[0];
    assert(host && host.browsers.length >= 1 && host.policy?.tabTtl, JSON.stringify(o).slice(0, 300));
  });
  await test("admin policy update + validation", async () => {
    const path = `hosts/${encodeURIComponent(host.hostname)}/policy`;
    const before = await adm(path).then((r) => r.json());
    try {
      const r = await adm(path, "PUT", { policy: { tabTtl: { idleMinutes: 31 }, blockedDomains: ["evil.example"] } }).then((r) => r.json());
      assert(r.tabTtl.idleMinutes === 31 && r.tabTtl.maxTabsPerSession === before.tabTtl.maxTabsPerSession && r.blockedDomains.includes("evil.example"), JSON.stringify(r).slice(0, 300));
      const bad = await adm(path, "PUT", { policy: { tabTtl: { idleMinutes: -1 } } });
      assert(bad.status === 400, "negative accepted: " + bad.status);
      const nav = await rpc(kA, "tabs.open", { url: "https://evil.example/" }, { "x-nohead-browser": "chrome" }).then((r) => r.json());
      assert(nav.error?.data?.code === "policy_denied", "blockedDomains not enforced");
    } finally {
      await adm(path, "PUT", { policy: { tabTtl: before.tabTtl, blockedDomains: before.blockedDomains } });
    }
  });
  await test("admin tabs: list / keep / close", async () => {
    const h = { "x-nohead-session": "admintest", "x-nohead-browser": "chrome" };
    const o = await rpc(kA, "tabs.open", { url: `${base}/page2.html` }, h).then((r) => r.json());
    const id = o.result.tab.id;
    const l = await adm("tabs").then((r) => r.json());
    const t = l.tabs.find((x) => x.id === id);
    assert(t && t.owner === `t-a-${suffix}/admintest` && t.expires_at, JSON.stringify(t));
    const k = await adm("tabs/keep", "POST", { hostname: t.hostname, browser: "chrome", pid: t.pid, tab: id, keep: true }).then((r) => r.json());
    assert(k.tab.keep === true, JSON.stringify(k));
    const c = await adm("tabs/close", "POST", { hostname: t.hostname, browser: "chrome", pid: t.pid, tab: id }).then((r) => r.json());
    assert(c.closed === id, JSON.stringify(c));
    const s2 = await rpc(kA, "page.snapshot", { tab: id }, h).then((r) => r.json());
    assert(/expired|not found/.test(s2.error?.message), JSON.stringify(s2));
    assert((await adm("sweep", "POST", {})).status === 200, "sweep");
  });
  await test("admin keys: create / use / revoke / self-protect", async () => {
    const c = await adm("keys", "POST", { name: `t-ui-${suffix}`, browsers: ["chrome"] }).then((r) => r.json());
    assert(c.key?.startsWith("nhk_") && c.browsers?.[0] === "chrome", JSON.stringify(c));
    assert((await fetch(`${URL_}/v1/browsers`, { headers: { authorization: `Bearer ${c.key}` } })).status === 200, "new key rejected");
    const list = await adm("keys").then((r) => r.json());
    assert(list.keys.some((k) => k.name === `t-ui-${suffix}` && !k.hash), "list");
    assert((await adm("keys", "POST", { name: "bad name!" })).status === 400, "bad name accepted");
    assert((await adm(`keys/t-ui-${suffix}`, "DELETE")).status === 200, "delete");
    assert((await fetch(`${URL_}/v1/browsers`, { headers: { authorization: `Bearer ${c.key}` } })).status === 401, "revoked key works");
    assert((await adm(`keys/t-adm-${suffix}`, "DELETE")).status === 400, "self revoke allowed");
  });
  await test("admin access log", async () => {
    const r = await adm("access").then((r) => r.json());
    assert(r.entries.length > 5 && r.entries.some((e) => e.status === 401), "access log");
  });
  try { revoke(`t-adm-${suffix}`); } catch {}
} finally {
  for (const n of [`t-a-${suffix}`, `t-chrome-${suffix}`]) try { revoke(n); } catch {}
  server.close();
}
console.log(`\n${total - failed}/${total} passed`);
process.exit(failed ? 1 : 0);
