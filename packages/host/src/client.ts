// Client library for the NoHeadless native host (JSON-RPC over Unix socket). Used by the MCP server, CLI, and scripts.
import net from "node:net";
import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SOCK_DIR, loadPolicy } from "./config.js";
import { autoLaunchEnabled, launchProfile, listLaunchable, profileFor } from "./profiles.js";
import { selectBrowser } from "@nohead/protocol";

export class NoHeadError extends Error {
  constructor(public code: string, message: string, public data?: any) {
    super(message);
  }
}

export class HostConnection {
  private sock!: net.Socket;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }>();
  closed = false;
  hello: any = null;
  constructor(public path: string) {}

  connect(timeoutMs = 2000): Promise<this> {
    return new Promise((resolve, reject) => {
      const s = net.createConnection(this.path);
      const t = setTimeout(() => {
        s.destroy();
        reject(new NoHeadError("timeout", "connect timeout"));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(t);
        this.sock = s;
        s.setEncoding("utf8");
        s.on("data", (d: string) => this.onData(d));
        s.on("close", () => this.onClose());
        s.on("error", () => {});
        resolve(this);
      });
      s.once("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  }
  private onData(d: string) {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new NoHeadError(msg.error.data?.code ?? "internal", msg.error.message, msg.error.data));
      else p.resolve(msg.result);
    }
  }
  private onClose() {
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new NoHeadError("no_browser", "connection to native host closed"));
    }
    this.pending.clear();
  }
  call(method: string, params: any = {}, timeoutMs?: number): Promise<any> {
    if (this.closed) return Promise.reject(new NoHeadError("no_browser", "connection closed"));
    const id = this.nextId++;
    const t = timeoutMs ?? (method === "media.download" ? 3600_000 : (params?.timeout ?? 30000) + 60000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NoHeadError("timeout", `${method} timed out`));
      }, t);
      this.pending.set(id, { resolve, reject, timer });
      this.sock.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  close() {
    this.closed = true;
    this.sock?.end();
  }
}

export interface BrowserInfo {
  browser: string;
  label?: string | null;
  path: string;
  pid: number;
  version: string;
  extension: any;
}

/** Find live native hosts (one per connected browser). Removes stale sockets. */
export async function discover(): Promise<BrowserInfo[]> {
  let files: string[] = [];
  try {
    files = readdirSync(SOCK_DIR).filter((f) => f.endsWith(".sock"));
  } catch {
    return [];
  }
  const out: BrowserInfo[] = [];
  await Promise.all(
    files.map(async (f) => {
      const path = join(SOCK_DIR, f);
      const c = new HostConnection(path);
      try {
        await c.connect(1500);
        const h = await c.call("host.hello", {}, 3000);
        out.push({ browser: h.browser, label: h.label ?? null, path, pid: h.pid, version: h.version, extension: h.extension });
      } catch (e: any) {
        if (e?.code === "ECONNREFUSED" || e?.code === "ENOENT") {
          try {
            unlinkSync(path);
          } catch {}
        }
      } finally {
        c.close();
      }
    }),
  );
  return out.sort((a, b) => b.pid - a.pid);
}

export interface NoHeadOptions {
  browser?: string; // "chrome" | "firefox"
  session?: string; // named session (persistent across reconnects)
  persistent?: boolean; // keep tabs owned after disconnect (default true for named sessions)
  waitMs?: number; // how long to wait for a browser to appear
  autoLaunch?: boolean; // open a window in a known but disconnected profile (default: policy autoLaunchProfiles)
  hostPid?: number; // pick a specific native host (local mode)
  url?: string; // remote gateway, e.g. http://m1max.tailnet.ts.net:7333 (env NOHEAD_URL)
  apiKey?: string; // gateway API key (env NOHEAD_API_KEY)
}

/** High-level client with auto-discovery and reconnect (e.g. after the extension reloads). */
export class NoHead {
  conn: HostConnection | null = null;
  browser?: string;
  session?: string;
  constructor(public opts: NoHeadOptions = {}) {
    this.browser = opts.browser ?? process.env.NOHEAD_BROWSER ?? undefined;
    this.session = opts.session ?? process.env.NOHEAD_SESSION ?? undefined;
    this.opts.url ??= process.env.NOHEAD_URL || undefined;
    this.opts.apiKey ??= process.env.NOHEAD_API_KEY || undefined;
  }

  get remote() {
    return !!this.opts.url;
  }

  private async remoteFetch(path: string, init: any = {}) {
    const base = this.opts.url!.replace(/\/+$/, "");
    const r = await fetch(base + path, {
      ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey ?? ""}`, ...(this.session ? { "x-nohead-session": this.session } : {}), ...(this.browser ? { "x-nohead-browser": this.browser } : {}), ...(init.headers || {}) },
    });
    if (r.status === 401) throw new NoHeadError("unauthorized", "gateway rejected the API key");
    if (!r.ok) throw new NoHeadError("internal", `gateway HTTP ${r.status}: ${await r.text()}`);
    return r.json();
  }

  async connect(): Promise<HostConnection> {
    if (this.conn && !this.conn.closed) return this.conn;
    let deadline = Date.now() + (this.opts.waitMs ?? 10000);
    let launched: string | null = null;
    for (;;) {
      const list = await discover();
      const pick = this.opts.hostPid ? list.find((b) => b.pid === this.opts.hostPid) : selectBrowser(list, this.browser);
      if (!pick && !launched && !this.opts.hostPid && this.opts.autoLaunch !== false && autoLaunchEnabled(loadPolicy()) && profileFor(this.browser)) {
        // the profile is known but not connected (e.g. its last window was closed): open a window in it
        const r = launchProfile(this.browser);
        if (r.launched) {
          launched = r.profile!.id;
          deadline = Math.max(deadline, Date.now() + 30000);
        }
      }
      if (pick) {
        const c = await new HostConnection(pick.path).connect();
        c.hello = await c.call("host.hello");
        if (this.session) await c.call("session.set", { name: this.session, persistent: this.opts.persistent ?? true });
        else this.session = c.hello.session;
        this.conn = c;
        return c;
      }
      if (Date.now() > deadline) {
        const avail = list.map((b) => (b.label ? `${b.browser}:${b.label}` : b.browser)).join(", ") || "none";
        throw new NoHeadError("no_browser", `no connected browser${this.browser ? ` for "${this.browser}"` : ""} (available: ${avail})${launched ? `; opened a window in profile ${launched}, but its extension did not connect in time` : ". Is the NoHeadless extension installed and the native host registered (nohead install)?"}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async call(method: string, params: any = {}): Promise<any> {
    if (this.remote) {
      const r: any = await this.remoteFetch("/v1/rpc", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (r.error) throw new NoHeadError(r.error.data?.code ?? "internal", r.error.message, r.error.data);
      return r.result;
    }
    for (let attempt = 0; ; attempt++) {
      const c = await this.connect();
      try {
        return await c.call(method, params);
      } catch (e: any) {
        if (e?.code === "no_browser" && attempt === 0) {
          this.conn = null;
          continue;
        }
        throw e;
      }
    }
  }

  close() {
    this.conn?.close();
    this.conn = null;
  }

  async listBrowsers() {
    if (this.remote) return (await this.remoteFetch("/v1/browsers")).browsers;
    return discover();
  }

  async listProfiles() {
    if (this.remote) return (await this.remoteFetch("/v1/browsers")).profiles ?? [];
    return listLaunchable().map((p) => ({ id: p.id, browser: p.browser, label: p.label, profileName: p.profileName }));
  }

  async select(browser: string) {
    this.browser = browser;
    this.close();
    if (!this.remote) await this.connect();
  }

  // convenience
  tabs(all = false) { return this.call("tabs.list", { all }); }
  open(url: string, opts: any = {}) { return this.call("tabs.open", { url, ...opts }); }
  navigate(url: string, opts: any = {}) { return this.call("page.navigate", { url, ...opts }); }
  snapshot(opts: any = {}) { return this.call("page.snapshot", opts); }
  content(opts: any = {}) { return this.call("page.content", opts); }
  html(opts: any = {}) { return this.call("page.html", opts); }
  click(ref: string, opts: any = {}) { return this.call("page.click", { ref, ...opts }); }
  clickAt(x: number, y: number, opts: any = {}) { return this.call("page.click", { x, y, ...opts }); }
  drag(x: number, y: number, to_x: number, to_y: number, opts: any = {}) { return this.call("page.drag", { x, y, to_x, to_y, ...opts }); }
  wheel(x: number, y: number, dy = 100, opts: any = {}) { return this.call("page.scroll", { x, y, dy, ...opts }); }
  captureNetwork(enable = true, opts: any = {}) { return this.call("page.networkCapture", { enable, ...opts }); }
  responseBody(opts: { request_id?: string; url_regex?: string; type?: string; mime?: string }) { return this.call("page.networkBody", opts); }
  type(ref: string, text: string, opts: any = {}) { return this.call("page.type", { ref, text, ...opts }); }
  press(key: string, opts: any = {}) { return this.call("page.press", { key, ...opts }); }
  screenshot(opts: any = {}) { return this.call("page.screenshot", opts); }
  media(filter: any = {}) { return this.call("media.list", filter); }
  download(urlsOrItems: any[], opts: any = {}) {
    const items = urlsOrItems.filter((x) => typeof x === "object");
    const urls = urlsOrItems.filter((x) => typeof x === "string");
    return this.call("media.download", { items, urls, ...opts });
  }
}
