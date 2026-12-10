// Tab TTL / cap tests (short TTLs via ~/.nohead/config.json, restored afterwards).
// usage: node tests/e2e/ttl.mjs [--browser chrome|firefox]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { start } from "../fixtures/server.mjs";

const execFileP = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const NOHEAD = join(root, "packages/host/dist/nohead.mjs");
const CONFIG = join(homedir(), ".nohead", "config.json");
const args = process.argv.slice(2);
const browsers = args.includes("--browser") ? [args[args.indexOf("--browser") + 1]] : ["chrome", "firefox"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, NOHEAD_URL: "", NOHEAD_API_KEY: "" };

async function mcp(browser) {
  const c = new Client({ name: "ttl-test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [NOHEAD, "mcp", "--browser", browser], env, stderr: "inherit" }));
  const call = async (name, a = {}) => {
    const r = await c.callTool({ name, arguments: a }, undefined, { timeout: 60000 });
    const t = r.content?.find((x) => x.type === "text")?.text;
    if (r.isError) throw new Error(t);
    try { return JSON.parse(t); } catch { return t; }
  };
  return { call, close: () => c.close() };
}
const cli = async (browser, ...a) => (await execFileP(process.execPath, [NOHEAD, ...a, "--browser", browser], { env, encoding: "utf8" })).stdout;
const sweep = async (browser) => JSON.parse(await cli(browser, "call", "tabs.sweep"));
const assert = (c, m) => { if (!c) throw new Error("assertion failed: " + m); };
// a tab counts as closed if the sweep closed it now or the background sweep already did
const closedBy = async (browser, listFn, id) => {
  await sweep(browser);
  const l = await listFn();
  return !l.tabs.some((x) => x.id === id);
};

const orig = existsSync(CONFIG) ? readFileSync(CONFIG, "utf8") : null;
const setTtl = (t) => {
  const cur = orig ? JSON.parse(orig) : {};
  writeFileSync(CONFIG, JSON.stringify({ ...cur, tabTtl: { enabled: true, idleMinutes: 30, orphanedMinutes: 5, maxLifetimeMinutes: 0, maxTabsPerSession: 30, ...t } }, null, 2));
};
const server = await start(0);
const base = `http://127.0.0.1:${server.address().port}`;
let failed = 0, total = 0;
try {
  for (const browser of browsers) {
    console.log(`\n=== ${browser} ===`);
    const test = async (name, fn) => {
      total++;
      try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}: ${e.message.slice(0, 300)}`); }
    };
    const A = await mcp(browser);
    try {
      await test("idle TTL closes tab; kept tab survives; expired error", async () => {
        setTtl({ idleMinutes: 0.05 });
        const t = (await A.call("tab_open", { url: `${base}/basic.html` })).tab;
        assert(t.expires_at, "expires_at missing: " + JSON.stringify(t));
        const k = (await A.call("tab_open", { url: `${base}/page2.html`, keep: true })).tab;
        assert(k.keep === true && k.expires_at === null, JSON.stringify(k));
        await sleep(4000);
        assert(await closedBy(browser, () => A.call("tabs_list"), t.id), "not closed");
        let err;
        try { await A.call("snapshot", { tab: t.id }); } catch (e) { err = e; }
        assert(err && /expired \(TTL/.test(err.message), "expected expired error, got " + err?.message);
        const l = await A.call("tabs_list");
        assert(l.tabs.some((x) => x.id === k.id), "kept tab missing");
      });
      await test("activity extends TTL", async () => {
        setTtl({ idleMinutes: 0.05 });
        const t = (await A.call("tab_open", { url: `${base}/basic.html` })).tab;
        await sleep(2000);
        await A.call("snapshot", { tab: t.id });
        await sleep(2000);
        assert(!(await closedBy(browser, () => A.call("tabs_list"), t.id)), "closed too early");
        await sleep(2500);
        assert(await closedBy(browser, () => A.call("tabs_list"), t.id), "not closed after idle");
      });
      await test("per-tab ttl_minutes via tab_keep", async () => {
        setTtl({ idleMinutes: 30 });
        const t = (await A.call("tab_open", { url: `${base}/basic.html` })).tab;
        const u = await A.call("tab_keep", { tab: t.id, ttl_minutes: 0.05 });
        assert(u.tab.ttl_minutes === 0.05, JSON.stringify(u));
        await sleep(4000);
        assert(await closedBy(browser, () => A.call("tabs_list"), t.id), "custom ttl not applied");
      });
      await test("session tab cap evicts least recently used", async () => {
        setTtl({ maxTabsPerSession: 3 });
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push((await A.call("tab_open", { url: `${base}/basic.html?i=${i}` })).tab.id);
        await A.call("snapshot", { tab: ids[0] }); // ids[1] becomes LRU
        const r = await A.call("tab_open", { url: `${base}/basic.html?i=3` });
        assert(JSON.stringify(r.evicted) === JSON.stringify([ids[1]]), "evicted " + JSON.stringify(r.evicted) + " expected " + ids[1]);
        const l = await A.call("tabs_list");
        const me = l.tabs.find((x) => x.id === ids[0]).owner;
        const unkept = l.tabs.filter((x) => !x.keep && x.owner === me);
        assert(unkept.length === 3, "expected 3 unkept tabs, got " + unkept.length);
      });
      await test("tabs_cleanup", async () => {
        const r = await A.call("tabs_cleanup", { mode: "all" });
        assert(r.closed.length === 3, JSON.stringify(r));
        const l = await A.call("tabs_list");
        const mine = l.tabs.filter((x) => x.owner !== "(orphaned)");
        assert(mine.length === 1 && mine[0].keep, "only kept tab should remain: " + JSON.stringify(mine.map((x) => [x.id, x.owner, x.keep])));
        const r2 = await A.call("tabs_cleanup", { mode: "all", include_kept: true });
        assert(r2.closed.length === 1, JSON.stringify(r2));
      });
      await test("orphaned tab TTL after session ends", async () => {
        setTtl({ orphanedMinutes: 0.05 });
        const B = await mcp(browser);
        const t = (await B.call("tab_open", { url: `${base}/basic.html` })).tab;
        await B.close();
        await sleep(1500);
        const l = JSON.parse(await cli(browser, "tabs", "--json", "--session", "ttl-observer"));
        assert(l.tabs.some((x) => x.id === t.id && x.owner === "(orphaned)"), "not orphaned: " + JSON.stringify(l.tabs.map((x) => [x.id, x.owner])));
        await sleep(3500);
        assert(await closedBy(browser, async () => JSON.parse(await cli(browser, "tabs", "--json", "--session", "ttl-observer")), t.id), "orphan not closed");
      });
      await test("ownership survives extension reload", async () => {
        setTtl({});
        const o = JSON.parse(await cli(browser, "open", `${base}/page2.html`, "--session", "ttl-persist"));
        await cli(browser, "reload-extension");
        await sleep(4000);
        const l = JSON.parse(await cli(browser, "tabs", "--json", "--session", "ttl-persist"));
        const t = l.tabs.find((x) => x.id === o.tab.id);
        assert(t && t.owner === "ttl-persist" && l.current === o.tab.id, JSON.stringify(l));
        await cli(browser, "close", "--session", "ttl-persist");
      });
    } finally {
      await A.close().catch(() => {});
    }
  }
} finally {
  if (orig !== null) writeFileSync(CONFIG, orig);
  server.close();
}
console.log(`\n${total - failed}/${total} passed`);
process.exit(failed ? 1 : 0);
