// NoHeadless extension background (Chrome MV3 service worker / Firefox MV2 persistent page).
import { HOST_NAME, VERSION, ErrorCodes, applyMediaFilter, extOf, kindFromMime, streamTypeOf, EXT_KIND, type MediaItem } from "@nohead/protocol";

const g: any = globalThis as any;
const api: any = g.browser ?? g.chrome;
const IS_FIREFOX = typeof g.browser !== "undefined" && /Firefox\//.test(navigator.userAgent);
const BROWSER = IS_FIREFOX ? "firefox" : "chrome";
const actionApi = api.action ?? api.browserAction;

class RpcError extends Error {
  constructor(public code: string, message: string, public data?: any) {
    super(message);
  }
}

// ---------------------------------------------------------------- state
type Owner = { session: string; orphaned?: boolean; orphanedAt?: number; created: number; lastUsed: number; ttl?: number; keep?: boolean };
const expired = new Map<number, string>(); // tabId -> reason (recently closed by TTL)
const userSeen = new Map<number, number>(); // agent tab -> last time the *user* activated it
const selfActivated = new Map<number, number>(); // tabs we activated ourselves (ignore those activations)
async function activate(tabId: number) {
  selfActivated.set(tabId, Date.now());
  return api.tabs.update(tabId, { active: true });
}
api.tabs.onActivated.addListener(({ tabId }: any) => {
  const o = owners.get(tabId);
  if (!o) return;
  const self = selfActivated.get(tabId);
  if ((self && Date.now() - self < 2000) || Date.now() - o.created < 2000) return;
  userSeen.set(tabId, Date.now());
});
const DEFAULT_TTL = { enabled: true, idleMinutes: 30, orphanedMinutes: 5, maxLifetimeMinutes: 0, maxTabsPerSession: 30 };
function ttlPolicy(): typeof DEFAULT_TTL {
  return { ...DEFAULT_TTL, ...(lastPolicy?.tabTtl || {}) };
}
function setOwner(tabId: number, session: string, extra: Partial<Owner> = {}) {
  const prev = owners.get(tabId);
  const now = Date.now();
  owners.set(tabId, { created: prev?.created ?? now, lastUsed: now, ttl: prev?.ttl, keep: prev?.keep, ...extra, session, orphaned: extra.orphaned ?? false, orphanedAt: extra.orphaned ? now : undefined });
  saveState();
}
function touch(tabId: number) {
  const o = owners.get(tabId);
  if (o) {
    o.lastUsed = Date.now();
    saveState();
  }
}
let saveTimer: any = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api.storage?.local
      ?.set({ nhState: { owners: [...owners.entries()], agentWindows: [...agentWindows.entries()], current: [...current.entries()], granted: [...userGranted], policy: lastPolicy } })
      .catch(() => {});
  }, 300);
}
async function loadState() {
  try {
    const { nhState } = (await api.storage.local.get("nhState")) || {};
    if (!nhState) return;
    const live = new Set((await api.tabs.query({})).map((t: any) => t.id));
    for (const [id, o] of nhState.owners || []) if (live.has(id) && !owners.has(id)) owners.set(id, o);
    for (const [s, w] of nhState.agentWindows || []) if (!agentWindows.has(s)) agentWindows.set(s, w);
    for (const [s, t] of nhState.current || []) if (live.has(t) && !current.has(s)) current.set(s, t);
    for (const t of nhState.granted || []) if (live.has(t)) userGranted.add(t);
    if (nhState.policy && !Object.keys(lastPolicy).length) lastPolicy = nhState.policy;
    updateBadge();
  } catch (e) {
    console.warn("loadState failed", e);
  }
}
function expiresAt(tabId: number, t?: any): number | null {
  const o = owners.get(tabId);
  const pol = ttlPolicy();
  if (!o || o.keep || !pol.enabled) return null;
  const last = Math.max(o.lastUsed, userSeen.get(tabId) ?? 0);
  let exp = o.orphaned ? Math.max(o.orphanedAt ?? 0, last) + pol.orphanedMinutes * 60000 : last + (o.ttl ?? pol.idleMinutes) * 60000;
  if (pol.maxLifetimeMinutes > 0) exp = Math.min(exp, o.created + pol.maxLifetimeMinutes * 60000);
  return exp;
}
async function expireTab(tabId: number, reason: string) {
  expired.set(tabId, reason);
  if (expired.size > 500) expired.delete(expired.keys().next().value!);
  owners.delete(tabId);
  saveState();
  await api.tabs.remove(tabId).catch(() => {});
  post({ type: "log", level: "info", msg: `ttl: closed tab ${tabId} (${reason})` });
}
async function sweep(): Promise<{ closed: { tab: number; reason: string }[] }> {
  const pol = ttlPolicy();
  const closed: { tab: number; reason: string }[] = [];
  if (!pol.enabled) return { closed };
  const now = Date.now();
  const tabs = new Map((await api.tabs.query({})).map((t: any) => [t.id, t]));
  for (const [tabId, o] of [...owners]) {
    const t: any = tabs.get(tabId);
    if (!t) {
      owners.delete(tabId);
      continue;
    }
    const exp = expiresAt(tabId, t);
    if (exp !== null && exp <= now) {
      const reason = o.orphaned ? `orphaned > ${pol.orphanedMinutes}m` : pol.maxLifetimeMinutes > 0 && o.created + pol.maxLifetimeMinutes * 60000 <= now ? `max lifetime ${pol.maxLifetimeMinutes}m` : `idle > ${o.ttl ?? pol.idleMinutes}m`;
      await expireTab(tabId, reason);
      closed.push({ tab: tabId, reason });
    }
  }
  if (closed.length) updateBadge();
  return { closed };
}
/** keep at most maxTabsPerSession agent tabs for a session (closing least-recently-used, never kept ones) */
async function enforceCap(session: string, reserve = 0) {
  const pol = ttlPolicy();
  if (!pol.enabled || !pol.maxTabsPerSession) return [];
  const mine = [...owners].filter(([, o]) => o.session === session && !o.orphaned && !o.keep).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  const over = mine.length + reserve - pol.maxTabsPerSession;
  const closed: number[] = [];
  for (let i = 0; i < over && i < mine.length; i++) {
    await expireTab(mine[i][0], `session tab limit ${pol.maxTabsPerSession}`);
    closed.push(mine[i][0]);
  }
  return closed;
}
const owners = new Map<number, Owner>(); // tabId -> owner
const current = new Map<string, number>(); // session -> current tabId
const userGranted = new Set<number>(); // tabs the user explicitly allowed via popup
const tabQueues = new Map<number, Promise<any>>();
const attached = new Set<number>(); // chrome.debugger attached tabs
const agentWindows = new Map<string, number>(); // session -> dedicated window
const groupByWindow = new Map<number, number>();
let lastPolicy: any = {};
let sessionsSeen = new Set<string>();

// network log (both browsers via webRequest)
type NetEntry = { url: string; type: string; status?: number; mime?: string; bytes?: number; method: string; ts: number; error?: string };
const netLog = new Map<number, NetEntry[]>();
function header(h: any[] | undefined, name: string) {
  const x = (h || []).find((e) => e.name.toLowerCase() === name);
  return x?.value;
}
try {
  api.webRequest.onCompleted.addListener(
    (d: any) => {
      if (d.tabId < 0) return;
      if (d.type === "main_frame") netLog.set(d.tabId, []);
      const arr = netLog.get(d.tabId) ?? [];
      const len = header(d.responseHeaders, "content-length");
      arr.push({ url: d.url, type: d.type, status: d.statusCode, method: d.method, ts: d.timeStamp, mime: header(d.responseHeaders, "content-type"), bytes: len ? Number(len) : undefined });
      if (arr.length > 2000) arr.splice(0, arr.length - 2000);
      netLog.set(d.tabId, arr);
    },
    { urls: ["<all_urls>"] },
    ["responseHeaders"],
  );
  api.webRequest.onErrorOccurred.addListener(
    (d: any) => {
      if (d.tabId < 0) return;
      const arr = netLog.get(d.tabId) ?? [];
      arr.push({ url: d.url, type: d.type, method: d.method, ts: d.timeStamp, error: d.error });
      netLog.set(d.tabId, arr);
    },
    { urls: ["<all_urls>"] },
  );
} catch (e) {
  console.warn("webRequest unavailable", e);
}

api.tabs.onRemoved.addListener((tabId: number) => {
  owners.delete(tabId);
  captures.delete(tabId);
  userGranted.delete(tabId);
  netLog.delete(tabId);
  saveState();
  attached.delete(tabId);
  for (const [s, t] of current) if (t === tabId) current.delete(s);
  updateBadge();
});
api.windows?.onRemoved?.addListener((wid: number) => {
  for (const [s, w] of agentWindows) if (w === wid) agentWindows.delete(s);
  groupByWindow.delete(wid);
});
api.debugger?.onDetach?.addListener((src: any) => {
  attached.delete(src.tabId);
  const c = captures.get(src.tabId);
  if (c) c.detached = true;
});

// ---------------------------------------------------------------- network body capture (Chrome, CDP Network domain)
type CapEntry = { request_id: string; session_id?: string; url: string; method: string; type?: string; status?: number; mime?: string; bytes?: number; finished?: boolean; failed?: string; ts: number; post_data?: string; has_post_data?: boolean; request_headers?: any; response_headers?: any; from_cache?: boolean };
type Capture = { started: number; filter?: RegExp; entries: Map<string, CapEntry>; max: number; detached?: boolean; headers: boolean; children: Set<string> };
const captures = new Map<number, Capture>();
const capKey = (sessionId: string | undefined, requestId: string) => (sessionId ? `${sessionId}:${requestId}` : requestId);
api.debugger?.onEvent?.addListener((src: any, method: string, params: any) => {
  const c = captures.get(src.tabId);
  if (!c) return;
  const sid: string | undefined = src.sessionId;
  if (method === "Target.attachedToTarget") {
    // out-of-process iframes / workers: enable Network there too (flattened sessions)
    const child = params.sessionId;
    c.children.add(child);
    const t = { tabId: src.tabId, sessionId: child };
    api.debugger.sendCommand(t, "Network.enable", { maxTotalBufferSize: 200e6, maxResourceBufferSize: 50e6 }).catch(() => {});
    api.debugger.sendCommand(t, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    api.debugger.sendCommand(t, "Runtime.runIfWaitingForDebugger").catch(() => {});
    return;
  }
  if (method === "Target.detachedFromTarget") {
    c.children.delete(params.sessionId);
    return;
  }
  if (!method.startsWith("Network.")) return;
  const key = capKey(sid, params.requestId);
  let e = c.entries.get(key);
  switch (method) {
    case "Network.requestWillBeSent": {
      const url: string = params.request?.url ?? "";
      if (c.filter && !c.filter.test(url)) return;
      if (/^data:/.test(url)) return;
      // redirects reuse the requestId: keep the final hop
      e = { request_id: params.requestId, session_id: sid, url, method: params.request?.method, type: params.type, ts: Date.now(), has_post_data: !!params.request?.hasPostData, post_data: params.request?.postData?.slice(0, 20000), ...(c.headers ? { request_headers: params.request?.headers } : {}) };
      c.entries.delete(key);
      c.entries.set(key, e);
      if (c.entries.size > c.max) c.entries.delete(c.entries.keys().next().value!);
      return;
    }
    case "Network.responseReceived":
      if (!e) return;
      e.status = params.response?.status;
      e.mime = params.response?.mimeType;
      e.type = params.type ?? e.type;
      e.from_cache = !!params.response?.fromDiskCache || !!params.response?.fromServiceWorker || undefined;
      if (c.headers) e.response_headers = params.response?.headers;
      return;
    case "Network.loadingFinished":
      if (!e) return;
      e.finished = true;
      e.bytes = params.encodedDataLength;
      return;
    case "Network.loadingFailed":
      if (!e) return;
      e.failed = params.errorText || "failed";
      return;
  }
});
async function captureStart(tabId: number, p: any) {
  if (IS_FIREFOX || !api.debugger) throw new RpcError(ErrorCodes.UNSUPPORTED, "network body capture needs Chrome (CDP); Firefox only has network_log metadata");
  if (!(await dbgAttach(tabId))) throw new RpcError(ErrorCodes.UNSUPPORTED, "could not attach the debugger to this tab (another DevTools client may be attached)");
  let filter: RegExp | undefined;
  try {
    filter = p.url_regex ? new RegExp(p.url_regex, "i") : undefined;
  } catch (e: any) {
    throw new RpcError(ErrorCodes.BAD_PARAMS, `bad url_regex: ${e.message}`);
  }
  const prev = captures.get(tabId);
  const c: Capture = { started: Date.now(), filter, entries: p.clear === false && prev ? prev.entries : new Map(), max: Math.max(100, Math.min(20000, p.max_entries ?? 2000)), headers: !!p.headers, children: prev?.children ?? new Set() };
  captures.set(tabId, c);
  await cdp(tabId, "Network.enable", { maxTotalBufferSize: 200e6, maxResourceBufferSize: 50e6 });
  await cdp(tabId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  return captureStatus(tabId);
}
async function captureStop(tabId: number) {
  const c = captures.get(tabId);
  captures.delete(tabId);
  if (c && attached.has(tabId)) {
    await cdp(tabId, "Network.disable").catch(() => {});
    for (const child of c.children) await api.debugger.sendCommand({ tabId, sessionId: child }, "Network.disable").catch(() => {});
  }
  return { tab: tabId, capturing: false, captured: c?.entries.size ?? 0 };
}
function captureStatus(tabId: number) {
  const c = captures.get(tabId);
  if (!c) return { tab: tabId, capturing: false };
  return { tab: tabId, capturing: !c.detached, since: new Date(c.started).toISOString(), captured: c.entries.size, url_regex: c.filter?.source ?? null, ...(c.detached ? { note: "the debugger was detached (e.g. the user closed the infobar); start the capture again" } : {}) };
}
function capList(tabId: number, p: any) {
  const c = captures.get(tabId)!;
  let entries = [...c.entries.values()];
  if (p.url_regex) {
    const re = new RegExp(p.url_regex, "i");
    entries = entries.filter((e) => re.test(e.url));
  }
  if (p.type) entries = entries.filter((e) => (e.type || "").toLowerCase() === String(p.type).toLowerCase());
  if (p.mime) entries = entries.filter((e) => (e.mime || "").includes(p.mime));
  return entries;
}
async function captureBody(tabId: number, p: any) {
  const c = captures.get(tabId);
  if (!c) throw new RpcError(ErrorCodes.BAD_PARAMS, "network capture is off for this tab: call network_capture {enable:true} first, then load/reload the page");
  let e: CapEntry | undefined;
  if (p.request_id) e = [...c.entries.values()].find((x) => x.request_id === p.request_id);
  else {
    const list = capList(tabId, p).filter((x) => x.finished && !x.failed);
    e = list[list.length - 1];
  }
  if (!e) throw new RpcError(ErrorCodes.NOT_FOUND, p.request_id ? `request ${p.request_id} was not captured` : "no finished request matches");
  if (e.failed) throw new RpcError(ErrorCodes.NOT_FOUND, `request failed: ${e.failed}`, { entry: e });
  if (!e.finished) throw new RpcError(ErrorCodes.NOT_FOUND, "the response has not finished loading yet", { entry: e });
  let r: any;
  try {
    r = await api.debugger.sendCommand(e.session_id ? { tabId, sessionId: e.session_id } : { tabId }, "Network.getResponseBody", { requestId: e.request_id });
  } catch (err: any) {
    throw new RpcError(ErrorCodes.NOT_FOUND, `body unavailable: ${err?.message ?? err} (evicted from Chrome's buffer, a redirect, or the frame went away)`, { entry: e });
  }
  const max = p.max_bytes ?? 20 * 1024 * 1024;
  let body: string = r.body ?? "";
  const b64enc = !!r.base64Encoded;
  const size = b64enc ? Math.floor((body.length * 3) / 4) : new TextEncoder().encode(body).length;
  let truncated = false;
  if (size > max) {
    truncated = true;
    body = b64enc ? body.slice(0, Math.floor(max / 3) * 4) : body.slice(0, max);
  }
  let post: string | undefined = e.post_data;
  if (p.include_request && e.has_post_data && !post) {
    try {
      post = (await api.debugger.sendCommand(e.session_id ? { tabId, sessionId: e.session_id } : { tabId }, "Network.getRequestPostData", { requestId: e.request_id })).postData;
    } catch {}
  }
  return { ...e, ...(p.include_request ? { post_data: post } : { post_data: undefined, request_headers: undefined }), base64: b64enc, body, size, truncated };
}

// ---------------------------------------------------------------- native port
let port: any = null;
let connected = false;
let backoff = 1000;
let reconnectTimer: any = null;

function connect() {
  if (port) return;
  clearTimeout(reconnectTimer);
  try {
    port = api.runtime.connectNative(HOST_NAME);
  } catch (e) {
    port = null;
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const err = api.runtime.lastError?.message || port?.error?.message;
    if (err) console.debug("native disconnect:", err);
    port = null;
    connected = false;
    updateBadge();
    scheduleReconnect();
  });
  api.storage.local.get("nhLabel").then((r: any) => post({ type: "hello", browser: BROWSER, version: VERSION, userAgent: navigator.userAgent, extensionId: api.runtime.id, label: r?.nhLabel || null }), () => post({ type: "hello", browser: BROWSER, version: VERSION, userAgent: navigator.userAgent, extensionId: api.runtime.id, label: null }));
  connected = true;
  backoff = 1000;
  updateBadge();
}
function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 30000);
}
function post(msg: any) {
  try {
    port?.postMessage(msg);
  } catch (e) {
    console.warn("post failed", e);
  }
}

async function onHostMessage(msg: any) {
  if (msg?.type === "policy") {
    lastPolicy = msg.policy || {};
    saveState();
    return;
  }
  if (msg?.type !== "req") return;
  const { id, session, method, params, policy } = msg;
  if (policy) lastPolicy = { ...lastPolicy, ...policy };
  if (session) sessionsSeen.add(session);
  try {
    const result = await dispatch(method, params || {}, session || "default", policy || lastPolicy);
    post({ type: "res", id, result });
  } catch (e: any) {
    const code = e instanceof RpcError ? e.code : ErrorCodes.INTERNAL;
    post({ type: "res", id, error: { code, message: String(e?.message ?? e), data: e?.data } });
  }
}

// keep-alive / wake-ups (Chrome MV3 SW)
api.alarms?.create?.("nohead-keepalive", { periodInMinutes: 0.5 });
api.alarms?.onAlarm?.addListener(() => {
  if (!port) connect();
  sweep().catch(() => {});
});
setInterval(() => sweep().catch(() => {}), 20000);
api.runtime.onStartup?.addListener(connect);
api.runtime.onInstalled?.addListener(connect);
loadState().finally(connect);

// popup messages
api.runtime.onMessage.addListener((m: any, _s: any, reply: any) => {
  (async () => {
    if (m?.type === "status") {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      return {
        connected,
        browser: BROWSER,
        version: VERSION,
        ownedTabs: owners.size,
        sessions: [...new Set([...owners.values()].map((o) => o.session))],
        tab: tab ? { id: tab.id, title: tab.title, owner: owners.get(tab.id)?.session ?? null, granted: userGranted.has(tab.id) } : null,
      };
    }
    if (m?.type === "grant") {
      if (m.grant) userGranted.add(m.tabId);
      else userGranted.delete(m.tabId);
      return { ok: true };
    }
    if (m?.type === "release-all") {
      for (const tabId of [...owners.keys()]) owners.delete(tabId);
      saveState();
      updateBadge();
      return { ok: true };
    }
  })().then(reply);
  return true;
});

function updateBadge() {
  try {
    actionApi?.setBadgeBackgroundColor?.({ color: connected ? "#7c3aed" : "#6b7280" });
    actionApi?.setBadgeText?.({ text: connected ? (owners.size ? String(owners.size) : "on") : "off" });
  } catch {}
}

// ---------------------------------------------------------------- helpers
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTabQueue<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const prev = tabQueues.get(tabId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  tabQueues.set(
    tabId,
    next.catch(() => {}),
  );
  return next;
}

function isUrlScriptable(url?: string) {
  return !!url && /^(https?|file):/.test(url);
}

async function getTab(tabId: number) {
  try {
    return await api.tabs.get(tabId);
  } catch {
    const why = expired.get(tabId);
    throw new RpcError(ErrorCodes.NOT_FOUND, why ? `tab ${tabId} expired (TTL: ${why}); open a new tab` : `tab ${tabId} not found`, why ? { expired: true } : undefined);
  }
}

function canUse(tabId: number, session: string, policy: any, write = true) {
  const o = owners.get(tabId);
  if (o && o.session === session) return;
  if (o && o.orphaned) return; // orphaned tabs may be used/claimed by anyone
  if (o && o.session !== session) throw new RpcError(ErrorCodes.TAB_NOT_OWNED, `tab ${tabId} is owned by another session`);
  if (policy?.allowUserTabs || userGranted.has(tabId)) return;
  throw new RpcError(ErrorCodes.TAB_NOT_OWNED, `tab ${tabId} is a user tab; open your own tab, or let the user grant it (extension popup) / enable allowUserTabs`, { write });
}

async function resolveTab(params: any, session: string, policy: any, write = true): Promise<number> {
  let tabId: number | undefined = params.tab ?? current.get(session);
  if (tabId === undefined) throw new RpcError(ErrorCodes.BAD_PARAMS, "no tab: open one with tabs.open or pass `tab`");
  tabId = Number(tabId);
  await getTab(tabId);
  canUse(tabId, session, policy, write);
  if (owners.get(tabId)?.orphaned) setOwner(tabId, session);
  touch(tabId);
  current.set(session, tabId);
  return tabId;
}

function waitTabComplete(tabId: number, timeout = 30000): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err?: any) => {
      if (done) return;
      done = true;
      api.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    const listener = (id: number, info: any) => {
      if (id === tabId && info.status === "complete") finish();
    };
    api.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(new RpcError(ErrorCodes.TIMEOUT, "page load timeout")), timeout);
    api.tabs.get(tabId).then(
      (t: any) => {
        if (t.status === "complete") setTimeout(() => api.tabs.get(tabId).then((t2: any) => t2.status === "complete" && finish(), () => {}), 150);
      },
      () => finish(new RpcError(ErrorCodes.NOT_FOUND, "tab closed")),
    );
  });
}

async function navAndWait(tabId: number, start: () => Promise<any>, wait: string, timeout: number) {
  if (wait === "none") {
    await start();
    return;
  }
  // Attach the listener before starting navigation, but ignore an already-"complete" state
  let sawLoading = false;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (err?: any) => {
      if (done) return;
      done = true;
      api.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    const listener = (id: number, info: any) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (info.status === "complete" && sawLoading) finish();
    };
    api.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(new RpcError(ErrorCodes.TIMEOUT, "navigation timeout")), timeout);
    start().then(
      () => {
        // same-document navigations / bfcache may not emit loading; poll a bit
        setTimeout(async () => {
          if (sawLoading) return;
          try {
            const t = await api.tabs.get(tabId);
            if (t.status === "complete") finish();
          } catch {}
        }, 800);
      },
      (e: any) => finish(e),
    );
  });
}

async function exec(tabId: number, opts: any) {
  try {
    return await api.scripting.executeScript({ target: { tabId, ...(opts.allFrames ? { allFrames: true } : { frameIds: [0] }) }, ...opts.inject });
  } catch (e: any) {
    throw new RpcError(ErrorCodes.UNSUPPORTED, `cannot script this page: ${e?.message ?? e}`);
  }
}

async function ensureContent(tabId: number, allFrames = false) {
  const tab = await getTab(tabId);
  if (!isUrlScriptable(tab.url)) throw new RpcError(ErrorCodes.UNSUPPORTED, `page not scriptable: ${tab.url}`);
  const r = await exec(tabId, { allFrames, inject: { func: () => !!(globalThis as any).__nohead } });
  if (r.some((x: any) => !x.result)) await exec(tabId, { allFrames, inject: { files: ["content.js"] } });
}

/** call a content-script handler in the top frame (retries once if the document changed mid-call) */
async function content(tabId: number, session: string, method: string, params: any = {}): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    await ensureContent(tabId);
    let r: any;
    try {
      r = await api.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: (m: string, p: any, s: string) => (globalThis as any).__nohead.handle(m, p, s),
        args: [method, params, session],
      });
    } catch (e: any) {
      if (attempt === 0) {
        await sleep(300);
        continue;
      }
      throw new RpcError(ErrorCodes.INTERNAL, `content call failed: ${e?.message ?? e}`);
    }
    const res = r?.[0]?.result;
    if (res && res.__error) throw new RpcError(res.__error.code, res.__error.message, res.__error.data);
    return res;
  }
}

async function contentAllFrames(tabId: number, session: string, method: string, params: any = {}) {
  await ensureContent(tabId, true);
  const r = await api.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (m: string, p: any, s: string) => (globalThis as any).__nohead.handle(m, p, s),
    args: [method, params, session],
  });
  return r.map((x: any) => ({ frameId: x.frameId, result: x.result }));
}

// ---------------------------------------------------------------- Chrome debugger (trusted input)
async function dbgAttach(tabId: number): Promise<boolean> {
  if (IS_FIREFOX || !api.debugger) return false;
  if (attached.has(tabId)) return true;
  try {
    await api.debugger.attach({ tabId }, "1.3");
    attached.add(tabId);
    await sleep(120); // infobar may resize viewport
    return true;
  } catch (e) {
    console.warn("debugger attach failed", e);
    return false;
  }
}
async function cdp(tabId: number, method: string, params: any = {}) {
  return api.debugger.sendCommand({ tabId }, method, params);
}

const KEYS: Record<string, { code: string; key: string; vk: number; text?: string }> = {
  enter: { code: "Enter", key: "Enter", vk: 13, text: "\r" },
  tab: { code: "Tab", key: "Tab", vk: 9 },
  escape: { code: "Escape", key: "Escape", vk: 27 },
  esc: { code: "Escape", key: "Escape", vk: 27 },
  backspace: { code: "Backspace", key: "Backspace", vk: 8 },
  delete: { code: "Delete", key: "Delete", vk: 46 },
  arrowup: { code: "ArrowUp", key: "ArrowUp", vk: 38 },
  arrowdown: { code: "ArrowDown", key: "ArrowDown", vk: 40 },
  arrowleft: { code: "ArrowLeft", key: "ArrowLeft", vk: 37 },
  arrowright: { code: "ArrowRight", key: "ArrowRight", vk: 39 },
  home: { code: "Home", key: "Home", vk: 36 },
  end: { code: "End", key: "End", vk: 35 },
  pageup: { code: "PageUp", key: "PageUp", vk: 33 },
  pagedown: { code: "PageDown", key: "PageDown", vk: 34 },
  space: { code: "Space", key: " ", vk: 32, text: " " },
};
function parseKey(combo: string) {
  const parts = combo.split("+").map((s) => s.trim()).filter(Boolean);
  const keyName = parts.pop() || "";
  let modifiers = 0;
  const mods: string[] = [];
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === "alt" || l === "option") { modifiers |= 1; mods.push("Alt"); }
    else if (l === "ctrl" || l === "control") { modifiers |= 2; mods.push("Control"); }
    else if (l === "meta" || l === "cmd" || l === "command") { modifiers |= 4; mods.push("Meta"); }
    else if (l === "shift") { modifiers |= 8; mods.push("Shift"); }
  }
  const k = KEYS[keyName.toLowerCase()];
  if (k) return { ...k, modifiers, mods };
  const ch = keyName.length === 1 ? keyName : keyName;
  const upper = ch.toUpperCase();
  const isLetter = /^[a-z]$/i.test(ch);
  const isDigit = /^[0-9]$/.test(ch);
  return {
    key: ch,
    code: isLetter ? "Key" + upper : isDigit ? "Digit" + ch : ch,
    vk: isLetter || isDigit ? upper.charCodeAt(0) : ch.charCodeAt(0),
    text: modifiers & ~8 ? undefined : ch,
    modifiers,
    mods,
  };
}
async function cdpKey(tabId: number, combo: string) {
  const k = parseKey(combo);
  await cdp(tabId, "Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers: k.modifiers, text: k.text, unmodifiedText: k.text });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers: k.modifiers });
}
async function cdpClick(tabId: number, x: number, y: number, button = "left", clickCount = 1) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  for (let i = 1; i <= clickCount; i++) {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i });
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i });
  }
}
async function cdpMove(tabId: number, x: number, y: number, buttons = 0, button = "none") {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons, button });
}
const CDP_BUTTONS: Record<string, number> = { left: 1, right: 2, middle: 4 };
async function cdpDrag(tabId: number, a: { x: number; y: number }, b: { x: number; y: number }, button = "left", steps = 12, durationMs = 300) {
  const buttons = CDP_BUTTONS[button] ?? 1;
  await cdpMove(tabId, a.x, a.y);
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button, buttons, clickCount: 1 });
  const delay = Math.max(0, durationMs / steps);
  for (let i = 1; i <= steps; i++) {
    await cdpMove(tabId, a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps, buttons, button);
    if (delay) await sleep(delay);
  }
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button, buttons: 0, clickCount: 1 });
}
async function cdpWheel(tabId: number, x: number, y: number, dx: number, dy: number) {
  await cdpMove(tabId, x, y);
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: dx, deltaY: dy });
}
function wantTrusted(params: any) {
  const t = params.trusted ?? "auto";
  if (t === false || t === "false") return false;
  return !IS_FIREFOX; // auto/true -> chrome only
}

// ---------------------------------------------------------------- windows / groups
async function agentWindow(session: string): Promise<number | null> {
  const wid = agentWindows.get(session);
  if (wid !== undefined) {
    try {
      await api.windows.get(wid);
      return wid;
    } catch {
      agentWindows.delete(session);
    }
  }
  return null;
}

/** trusted (CDP) input only reaches the active tab of a window: activate our tab first */
async function ensureActive(tabId: number) {
  const t = await api.tabs.get(tabId);
  if (!t.active) {
    await activate(tabId);
    await sleep(150);
  }
}
async function trustedReady(tabId: number, p: any) {
  if (!wantTrusted(p)) return false;
  if (!(await dbgAttach(tabId))) return false;
  await ensureActive(tabId);
  return true;
}
async function groupTab(tab: any) {
  // off by default: Chrome saves tab groups to the bookmarks bar ("saved tab groups")
  if (!lastPolicy?.tabGroups || IS_FIREFOX || !api.tabGroups || !api.tabs.group) return;
  try {
    let gid = groupByWindow.get(tab.windowId);
    if (gid !== undefined) {
      try {
        await api.tabs.group({ groupId: gid, tabIds: [tab.id] });
        return;
      } catch {
        groupByWindow.delete(tab.windowId);
      }
    }
    gid = await api.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    groupByWindow.set(tab.windowId, gid!);
    await api.tabGroups.update(gid, { title: "NoHeadless", color: "purple" });
  } catch (e) {
    console.warn("group failed", e);
  }
}

function tabInfo(t: any) {
  const o = owners.get(t.id);
  const exp = expiresAt(t.id, t);
  return { id: t.id, url: t.url, title: t.title, active: t.active, status: t.status, windowId: t.windowId, owner: o ? (o.orphaned ? "(orphaned)" : o.session) : null, granted: userGranted.has(t.id), ...(o ? { keep: !!o.keep, ttl_minutes: o.ttl ?? null, last_used: new Date(o.lastUsed).toISOString(), expires_at: exp ? new Date(exp).toISOString() : null } : {}) };
}

// ---------------------------------------------------------------- media helpers
const headCache = new Map<string, { bytes?: number; mime?: string; status?: number }>();
async function head(url: string) {
  if (headCache.has(url)) return headCache.get(url)!;
  let info: any = {};
  try {
    const r = await fetch(url, { method: "HEAD", credentials: "include" });
    const len = r.headers.get("content-length");
    info = { status: r.status, bytes: len ? Number(len) : undefined, mime: r.headers.get("content-type") || undefined };
  } catch (e: any) {
    info = { error: String(e?.message ?? e) };
  }
  headCache.set(url, info);
  return info;
}
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

function networkMedia(tabId: number, pageUrl: string): MediaItem[] {
  const out: MediaItem[] = [];
  for (const e of netLog.get(tabId) ?? []) {
    if (e.error || !/^https?:/.test(e.url)) continue;
    if (e.type === "main_frame" || e.type === "script" || e.type === "stylesheet" || e.type === "font") continue;
    const ext = extOf(e.url);
    const st = streamTypeOf(e.url, e.mime);
    const kind = st ? "stream" : kindFromMime(e.mime) ?? (ext ? EXT_KIND[ext] : undefined);
    if (!kind) continue;
    out.push({ url: e.url, kind, mime: e.mime?.split(";")[0], ext, source: "network", bytes: e.bytes, page_url: pageUrl, stream_type: st, tag: e.type });
  }
  return out;
}

function b64(buf: Uint8Array) {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < buf.length; i += CH) s += String.fromCharCode.apply(null, buf.subarray(i, i + CH) as any);
  return btoa(s);
}

async function dataUrlToB64(d: string) {
  return d.slice(d.indexOf(",") + 1);
}

async function cropPng(dataUrl: string, rect: { x: number; y: number; width: number; height: number }, scale: number) {
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(rect.width * scale)));
  const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(rect.height * scale)));
  const c = new OffscreenCanvas(sw, sh);
  c.getContext("2d")!.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  const out = await c.convertToBlob({ type: "image/png" });
  return b64(new Uint8Array(await out.arrayBuffer()));
}

// ---------------------------------------------------------------- dispatch
async function dispatch(method: string, p: any, session: string, policy: any): Promise<any> {
  switch (method) {
    case "ping":
      return { pong: true, browser: BROWSER };
    case "ext.probe":
      // the native host looks for this value on disk to learn which profile directory we live in
      await api.storage.local.set({ nhProbe: String(p.nonce) });
      return { ok: true };
    case "ext.setLabel": {
      const label = p.label ? String(p.label).trim() : "";
      if (label && !/^[\w.-]{1,32}$/.test(label)) throw new RpcError(ErrorCodes.BAD_PARAMS, "label must match [A-Za-z0-9_.-]{1,32}");
      await api.storage.local.set({ nhLabel: label || null });
      // reconnect so the native host (and gateway link) restart with the new label
      setTimeout(() => {
        try { port?.disconnect(); } catch {}
        port = null;
        connect();
      }, 200);
      return { label: label || null, reconnecting: true };
    }
    case "dev.reload":
      setTimeout(() => api.runtime.reload(), 100);
      return { reloading: true };
    case "session.end": {
      for (const [tabId, o] of owners) {
        if (o.session !== p.session) continue;
        if (p.closeTabs) api.tabs.remove(tabId).catch(() => {});
        else setOwner(tabId, o.session, { orphaned: true, lastUsed: o.lastUsed });
      }
      updateBadge();
      return { ok: true };
    }

    // ---------------- tabs
    case "tabs.list": {
      const tabs = await api.tabs.query({});
      const visible = tabs.filter((t: any) => {
        const o = owners.get(t.id);
        if (o && (o.session === session || o.orphaned)) return true;
        if (p.all && (policy.allowUserTabs || userGranted.has(t.id))) return true;
        return userGranted.has(t.id);
      });
      return { tabs: visible.map(tabInfo), current: current.get(session) ?? null, total: tabs.length };
    }
    case "tabs.open": {
      if (p.capture_network && !IS_FIREFOX && p.url && p.url !== "about:blank") {
        // open blank, start capturing, then load the URL so the first requests are recorded too
        const r = await dispatch("tabs.open", { ...p, url: "about:blank", capture_network: false }, session, policy);
        const tabId = r.tab.id;
        await captureStart(tabId, typeof p.capture_network === "object" ? p.capture_network : {});
        await navAndWait(tabId, () => api.tabs.update(tabId, { url: p.url }), p.wait ?? "load", p.timeout ?? 30000).catch((e) => {
          if (p.wait !== "none") throw e;
        });
        return { ...r, tab: tabInfo(await api.tabs.get(tabId)), capture: captureStatus(tabId) };
      }
      const url = p.url || "about:blank";
      const where = p.window ?? "dedicated";
      let tab: any;
      const evicted = await enforceCap(session, 1);
      let wid = where === "dedicated" ? await agentWindow(session) : null;
      if (where === "dedicated" && wid === null) {
        const minimized = p.window_state === "minimized";
        const w = await api.windows.create({ url, focused: false, ...(IS_FIREFOX ? {} : { width: 1280, height: 900 }) });
        // Chrome ignores state:"minimized" at creation on macOS: minimize right after
        if (minimized) await api.windows.update(w.id, { state: "minimized" }).catch(() => {});
        agentWindows.set(session, w.id);
        tab = w.tabs?.[0] ?? (await api.tabs.query({ windowId: w.id }))[0];
      } else {
        tab = await api.tabs.create({ url, active: p.active ?? where === "dedicated", ...(wid !== null ? { windowId: wid } : {}) });
        if (wid !== null && p.window_state === "minimized") await api.windows.update(wid, { state: "minimized" }).catch(() => {});
      }
      setOwner(tab.id, session, { ...(p.keep ? { keep: true } : {}), ...(p.ttl_minutes ? { ttl: Number(p.ttl_minutes) } : {}) });
      current.set(session, tab.id);
      evicted.push(...(await enforceCap(session)));
      updateBadge();
      groupTab(tab);
      if (p.wait !== "none" && url !== "about:blank") {
        const deadline = Date.now() + (p.timeout ?? 30000);
        while (Date.now() < deadline) {
          const t = await api.tabs.get(tab.id).catch(() => null);
          if (!t) break;
          if (t.status === "complete" && t.url && t.url !== "about:blank" && !t.pendingUrl) break;
          await sleep(100);
        }
      }
      const t = await api.tabs.get(tab.id);
      return { tab: tabInfo(t), ...(evicted.length ? { evicted } : {}) };
    }
    case "tabs.close": {
      const tabId = await resolveTab(p, session, policy);
      await api.tabs.remove(tabId);
      return { closed: tabId };
    }
    case "tabs.focus": {
      const tabId = await resolveTab(p, session, policy, false);
      const t = await activate(tabId);
      if (p.window !== false) await api.windows.update(t.windowId, { focused: true });
      return { tab: tabInfo(await api.tabs.get(tabId)) };
    }
    case "tabs.keep": {
      const tabId = await resolveTab(p, session, policy);
      const o = owners.get(tabId);
      if (!o) throw new RpcError(ErrorCodes.TAB_NOT_OWNED, "only agent tabs have a TTL");
      if (p.keep !== undefined) o.keep = !!p.keep;
      if (p.ttl_minutes !== undefined) o.ttl = p.ttl_minutes === null ? undefined : Number(p.ttl_minutes);
      o.lastUsed = Date.now();
      saveState();
      return { tab: tabInfo(await api.tabs.get(tabId)) };
    }
    case "tabs.cleanup": {
      const closed: number[] = [];
      const idleMs = p.idle_minutes !== undefined ? Number(p.idle_minutes) * 60000 : null;
      for (const [tabId, o] of [...owners]) {
        if (o.session !== session || (o.keep && !p.include_kept)) continue;
        if (p.mode !== "all" && idleMs !== null && Date.now() - o.lastUsed < idleMs) continue;
        if (p.mode !== "all" && idleMs === null) continue;
        await expireTab(tabId, "cleanup");
        closed.push(tabId);
      }
      updateBadge();
      return { closed };
    }
    case "tabs.sweep":
      return sweep();
    case "admin.tabs": {
      const tabs = await api.tabs.query({});
      return { policy: ttlPolicy(), tabs: tabs.filter((t: any) => owners.has(t.id)).map(tabInfo) };
    }
    case "admin.closeTab": {
      if (!owners.has(Number(p.tab))) throw new RpcError(ErrorCodes.TAB_NOT_OWNED, "admin can only close agent tabs");
      await expireTab(Number(p.tab), "closed by admin");
      updateBadge();
      return { closed: Number(p.tab) };
    }
    case "admin.keepTab": {
      const o = owners.get(Number(p.tab));
      if (!o) throw new RpcError(ErrorCodes.NOT_FOUND, "not an agent tab");
      o.keep = !!p.keep;
      saveState();
      return { tab: tabInfo(await api.tabs.get(Number(p.tab))) };
    }
    case "tabs.claim": {
      const tabId = Number(p.tab);
      await getTab(tabId);
      const o = owners.get(tabId);
      if (o && !o.orphaned && o.session !== session) throw new RpcError(ErrorCodes.TAB_NOT_OWNED, "tab owned by another session");
      if (!o && !(policy.allowUserTabs || userGranted.has(tabId))) throw new RpcError(ErrorCodes.POLICY_DENIED, "user tab: needs user grant (extension popup) or allowUserTabs");
      setOwner(tabId, session);
      current.set(session, tabId);
      updateBadge();
      return { tab: tabInfo(await api.tabs.get(tabId)) };
    }
  }

  // ---------------- per-tab methods (serialized)
  const write = !["page.snapshot", "page.content", "page.html", "page.console", "page.network", "page.networkBody", "media.list", "media.head", "page.waitFor"].includes(method);
  if (method === "media.head") return head(p.url);
  if (method === "media.text") return mediaText(p);
  if (method === "media.fetch") return mediaFetch(p);
  if (method === "media.browserDownload") return browserDownload(p);
  const tabId = await resolveTab(p, session, policy, write);
  return withTabQueue(tabId, () => tabMethod(method, p, session, policy, tabId));
}

async function tabMethod(method: string, p: any, session: string, policy: any, tabId: number): Promise<any> {
  const timeout = p.timeout ?? 30000;
  switch (method) {
    case "page.navigate": {
      if (!p.url) throw new RpcError(ErrorCodes.BAD_PARAMS, "url required");
      await navAndWait(tabId, () => api.tabs.update(tabId, { url: p.url }), p.wait ?? "load", timeout);
      const t = await api.tabs.get(tabId);
      return { url: t.url, title: t.title, status: t.status };
    }
    case "page.back":
    case "page.forward": {
      await navAndWait(tabId, () => (method === "page.back" ? api.tabs.goBack(tabId) : api.tabs.goForward(tabId)), p.wait ?? "load", timeout).catch(() => {});
      const t = await api.tabs.get(tabId);
      return { url: t.url, title: t.title };
    }
    case "page.reload": {
      await navAndWait(tabId, () => api.tabs.reload(tabId, { bypassCache: !!p.hard }), p.wait ?? "load", timeout);
      const t = await api.tabs.get(tabId);
      return { url: t.url, title: t.title };
    }
    case "page.waitFor": {
      if (p.ms !== undefined && !p.text && !p.selector) {
        const ms = Math.max(0, Math.min(60000, Number(p.ms) || 0));
        await sleep(ms);
        return { ok: true, waited_ms: ms };
      }
      const deadline = Date.now() + (p.timeout ?? 10000);
      let last: any;
      while (Date.now() < deadline) {
        try {
          const t = await api.tabs.get(tabId);
          if (t.status === "complete" || p.text || p.selector) {
            if (!p.text && !p.selector) return { ok: true, url: t.url };
            last = await content(tabId, session, "check", p);
            if (last?.ok) return last;
          }
        } catch (e: any) {
          last = { error: String(e?.message ?? e) };
        }
        await sleep(200);
      }
      throw new RpcError(ErrorCodes.TIMEOUT, "waitFor timeout", last);
    }
    case "page.snapshot": {
      const t = await api.tabs.get(tabId);
      const r = await content(tabId, session, "snapshot", p);
      return { tab: tabId, url: t.url, title: t.title, ...r };
    }
    case "page.content": {
      const t = await api.tabs.get(tabId);
      const r = await content(tabId, session, "content", p);
      return { tab: tabId, url: t.url, title: t.title, ...r };
    }
    case "page.html": {
      const t = await api.tabs.get(tabId);
      if (p.mode === "source") {
        const r = await fetch(t.url, { credentials: "include" });
        const html = await r.text();
        return { tab: tabId, url: t.url, mode: "source", status: r.status, html: p.max_chars ? html.slice(0, p.max_chars) : html, truncated: !!p.max_chars && html.length > p.max_chars, length: html.length, note: "re-fetched with the browser session; may differ from the original response" };
      }
      if (p.include_iframes) {
        const frames = await contentAllFrames(tabId, session, "html", { ...p, include_iframes: false });
        return { tab: tabId, url: t.url, mode: "rendered", frames: frames.map((f: any) => ({ frameId: f.frameId, ...(f.result?.__error ? { error: f.result.__error } : f.result) })) };
      }
      return { tab: tabId, url: t.url, mode: "rendered", ...(await content(tabId, session, "html", p)) };
    }
    case "page.screenshot":
      return screenshot(tabId, session, p);
    case "page.click": {
      if (p.x !== undefined || p.y !== undefined) {
        const pt = await content(tabId, session, "at", p);
        if (!pt.hidden && (await trustedReady(tabId, p))) {
          const fresh = await content(tabId, session, "at", p); // the debugger infobar can resize the viewport
          await cdpClick(tabId, fresh.x, fresh.y, p.button ?? "left", p.double ? 2 : 1);
          return { clicked: fresh.target, x: fresh.x, y: fresh.y, ...(fresh.frame ? { frame: fresh.frame } : {}), viewport: fresh.viewport, trusted: true };
        }
        const r = await content(tabId, session, "click_at", p);
        return { ...r, ...(pt.frame ? { frame: pt.frame, note: "the point is inside an iframe; synthetic events stop at the iframe element (use trusted input on Chrome)" } : {}), viewport: pt.viewport, trusted: false };
      }
      const info = await content(tabId, session, "locate", p);
      if (!info.hidden && (await trustedReady(tabId, p))) {
        const fresh = await content(tabId, session, "locate", p);
        if (!fresh.hidden) {
        await cdpClick(tabId, fresh.x, fresh.y, p.button ?? "left", p.double ? 2 : 1);
        return { clicked: fresh.desc, trusted: true };
        }
      }
      await content(tabId, session, "click", p);
      return { clicked: info.desc, trusted: false };
    }
    case "page.hover": {
      if (p.x !== undefined || p.y !== undefined) {
        const pt = await content(tabId, session, "at", p);
        if (!pt.hidden && (await trustedReady(tabId, p))) {
          await cdpMove(tabId, pt.x, pt.y);
          return { hovered: pt.target, x: pt.x, y: pt.y, trusted: true };
        }
        return { ...(await content(tabId, session, "hover_at", p)), trusted: false };
      }
      if (await trustedReady(tabId, p)) {
        const l = await content(tabId, session, "locate", p);
        if (!l.hidden) {
          await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: l.x, y: l.y });
          return { hovered: l.desc, trusted: true };
        }
      }
      return { ...(await content(tabId, session, "hover", p)), trusted: false };
    }
    case "page.type": {
      if (await trustedReady(tabId, p)) {
        const f = await content(tabId, session, "focus", p);
        if (f.editable === false) throw new RpcError(ErrorCodes.BAD_PARAMS, `element is not editable: ${f.desc}`);
        if (!f.hidden) {
        if (p.text) await cdp(tabId, "Input.insertText", { text: String(p.text) });
        if (p.submit) await cdpKey(tabId, "Enter");
        const v = await content(tabId, session, "value", p);
        return { typed: f.desc, value: v.value, trusted: true };
        }
      }
      return { ...(await content(tabId, session, "type", p)), trusted: false };
    }
    case "page.fillForm": {
      const results: any[] = [];
      for (const field of p.fields || []) {
        const r = await tabMethod(field.type === "select" ? "page.select" : field.type === "checkbox" ? "page.check" : "page.type", { ...field, text: field.value, values: Array.isArray(field.value) ? field.value : [field.value], checked: field.value, clear: true, trusted: p.trusted }, session, policy, tabId);
        results.push(r);
      }
      return { filled: results.length, results };
    }
    case "page.check":
      return content(tabId, session, "check_box", p);
    case "page.select":
      return content(tabId, session, "select", p);
    case "page.press": {
      const fo = p.ref || p.selector ? await content(tabId, session, "focus", p) : await content(tabId, session, "metrics", {});
      if (!fo.hidden && (await trustedReady(tabId, p))) {
        for (const k of String(p.key).split(/\s+/).filter(Boolean)) await cdpKey(tabId, k);
        return { pressed: p.key, trusted: true };
      }
      return { ...(await content(tabId, session, "press", p)), trusted: false };
    }
    case "page.scroll": {
      if (p.x !== undefined || p.y !== undefined) {
        // mouse wheel at a viewport point (zooms maps/3D viewers, scrolls the element under the pointer)
        const pt = await content(tabId, session, "at", p);
        if (!pt.hidden && (await trustedReady(tabId, p))) {
          await cdpWheel(tabId, pt.x, pt.y, p.dx || 0, p.dy ?? 100);
          await sleep(100);
          const m = await content(tabId, session, "metrics", {});
          return { wheel: pt.target, x: pt.x, y: pt.y, dx: p.dx || 0, dy: p.dy ?? 100, scrollX: m.scrollX, scrollY: m.scrollY, trusted: true };
        }
        return { ...(await content(tabId, session, "wheel_at", p)), trusted: false };
      }
      return content(tabId, session, "scroll", p);
    }
    case "page.drag": {
      for (const k of ["x", "y", "to_x", "to_y"]) if (!Number.isFinite(Number(p[k]))) throw new RpcError(ErrorCodes.BAD_PARAMS, "x, y, to_x and to_y (viewport CSS pixels) are required");
      const pt = await content(tabId, session, "at", p);
      await content(tabId, session, "at", { x: p.to_x, y: p.to_y });
      if (!pt.hidden && (await trustedReady(tabId, p))) {
        const a = await content(tabId, session, "at", p);
        await cdpDrag(tabId, { x: a.x, y: a.y }, { x: Number(p.to_x), y: Number(p.to_y) }, p.button ?? "left", Math.max(1, Math.min(200, p.steps ?? 12)), p.duration_ms ?? 300);
        return { dragged: a.target, from: { x: a.x, y: a.y }, to: { x: Number(p.to_x), y: Number(p.to_y) }, trusted: true };
      }
      return { ...(await content(tabId, session, "drag_at", p)), trusted: false };
    }
    case "page.evaluate": {
      if (!IS_FIREFOX && (await dbgAttach(tabId))) {
        const r = await cdp(tabId, "Runtime.evaluate", { expression: String(p.expression), returnByValue: true, awaitPromise: true, userGesture: true });
        if (r.exceptionDetails) throw new RpcError(ErrorCodes.BAD_PARAMS, r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return { value: r.result?.value, type: r.result?.type };
      }
      const r = await api.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: "MAIN",
        func: async (code: string) => {
          try {
            // eslint-disable-next-line no-eval
            const v = await (0, eval)(code);
            return { value: JSON.parse(JSON.stringify(v ?? null)), type: typeof v };
          } catch (e: any) {
            return { __error: { code: "bad_params", message: String(e?.message ?? e) } };
          }
        },
        args: [String(p.expression)],
      });
      const res = r?.[0]?.result;
      if (res?.__error) throw new RpcError(res.__error.code, res.__error.message);
      return res;
    }
    case "page.console": {
      const r = await api.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: "MAIN",
        func: (clear: boolean) => {
          const w: any = window as any;
          const logs = (w.__noheadConsole || []).slice();
          if (clear && w.__noheadConsole) w.__noheadConsole.length = 0;
          return logs;
        },
        args: [!!p.clear],
      });
      let logs = r?.[0]?.result ?? [];
      if (p.level) logs = logs.filter((l: any) => l.level === p.level);
      return { logs: logs.slice(-(p.limit ?? 200)) };
    }
    case "page.networkCapture":
      if (p.enable === false) return captureStop(tabId);
      if (p.enable === undefined && !p.url_regex && !p.headers && !p.max_entries) return captureStatus(tabId);
      return captureStart(tabId, p);
    case "page.networkBody":
      return captureBody(tabId, p);
    case "page.network": {
      if (captures.has(tabId) && p.source !== "webRequest") {
        const c = captures.get(tabId)!;
        const list = capList(tabId, p);
        const out = list.slice(-(p.limit ?? 200)).map(({ session_id, post_data, request_headers, response_headers, ...rest }) => ({ ...rest, ...(post_data !== undefined || rest.has_post_data ? { has_post_data: true } : {}) }));
        if (p.clear) c.entries.clear();
        return { source: "cdp", capturing: !c.detached, total: list.length, entries: out };
      }
      let entries = netLog.get(tabId) ?? [];
      if (p.url_regex) {
        const re = new RegExp(p.url_regex, "i");
        entries = entries.filter((e) => re.test(e.url));
      }
      if (p.type) entries = entries.filter((e) => e.type === p.type);
      const out = entries.slice(-(p.limit ?? 200));
      if (p.clear) netLog.set(tabId, []);
      return { source: "webRequest", entries: out };
    }
    case "media.list":
      return mediaList(tabId, session, p);
    case "media.head":
      return head(p.url);
    case "media.text":
      return mediaText(p);
    case "media.fetch":
      return mediaFetch(p);
    case "media.browserDownload":
      return browserDownload(p);
  }
  throw new RpcError(ErrorCodes.BAD_PARAMS, `unknown method ${method}`);
}

/** Screenshot; for viewport shots `scale: "css"` resizes to CSS pixels so image (x, y) == click/drag (x, y). */
async function screenshot(tabId: number, session: string, p: any) {
  const viewportShot = !p.full_page && !p.ref && !p.selector;
  const r: any = await rawScreenshot(tabId, session, p);
  if (!viewportShot) return r;
  const m = await content(tabId, session, "metrics", {}).catch(() => null);
  if (!m) return r;
  const fmt = p.format === "jpeg" ? "jpeg" : "png";
  const bmp = await createImageBitmap(await (await fetch(`data:${r.mime};base64,${r.data}`)).blob());
  const meta = { viewport: { width: m.innerWidth, height: m.innerHeight, dpr: m.dpr }, scroll: { x: m.scrollX, y: m.scrollY } };
  const quality = p.quality !== undefined ? Math.max(0.05, Math.min(1, Number(p.quality) / 100)) : 0.8;
  if ((p.scale ?? "device") === "css" && (bmp.width !== m.innerWidth || bmp.height !== m.innerHeight)) {
    const c = new OffscreenCanvas(m.innerWidth, m.innerHeight);
    const ctx = c.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, m.innerWidth, m.innerHeight);
    const out = await c.convertToBlob({ type: `image/${fmt}`, ...(fmt === "jpeg" ? { quality } : {}) });
    return { mime: `image/${fmt}`, data: b64(new Uint8Array(await out.arrayBuffer())), width: m.innerWidth, height: m.innerHeight, scale: "css", ...meta };
  }
  return { ...r, width: bmp.width, height: bmp.height, scale: bmp.width === m.innerWidth ? "css" : "device", ...meta };
}

async function rawScreenshot(tabId: number, session: string, p: any) {
  const t = await api.tabs.get(tabId);
  if (!t.active) {
    await activate(tabId);
    await sleep(250);
  }
  const fmt = p.format === "jpeg" ? "jpeg" : "png";
  if (IS_FIREFOX && api.tabs.captureTab) {
    let rect: any;
    if (p.ref || p.selector) {
      const l = await content(tabId, session, "locate", { ...p, scroll: true });
      rect = { x: l.rect.x + l.scrollX, y: l.rect.y + l.scrollY, width: l.rect.width, height: l.rect.height };
    } else if (p.full_page) {
      const m = await content(tabId, session, "metrics", {});
      rect = { x: 0, y: 0, width: m.scrollWidth, height: m.scrollHeight };
    }
    const d = await api.tabs.captureTab(tabId, { format: fmt, ...(rect ? { rect } : {}), ...(typeof p.scale === "number" ? { scale: p.scale } : {}), ...(fmt === "jpeg" ? { quality: p.quality ?? 80 } : {}) });
    return { mime: `image/${fmt}`, data: await dataUrlToB64(d) };
  }
  // Chrome: CDP renders a fresh frame even when the window is occluded (captureVisibleTab would return a stale one)
  if (!p.full_page && (await dbgAttach(tabId))) {
    let clip: any;
    if (p.ref || p.selector) {
      const l = await content(tabId, session, "locate", { ...p, scroll: true });
      clip = { x: l.rect.x + l.scrollX, y: l.rect.y + l.scrollY, width: Math.max(1, l.rect.width), height: Math.max(1, l.rect.height), scale: 1 };
    }
    const r = await cdp(tabId, "Page.captureScreenshot", { format: fmt, ...(fmt === "jpeg" ? { quality: p.quality ?? 80 } : {}), ...(clip ? { clip } : {}) });
    return { mime: `image/${fmt}`, data: r.data };
  }
  if (p.full_page && (await dbgAttach(tabId))) {
    const m = await cdp(tabId, "Page.getLayoutMetrics");
    const cs = m.cssContentSize || m.contentSize;
    const r = await cdp(tabId, "Page.captureScreenshot", { format: fmt, captureBeyondViewport: true, clip: { x: 0, y: 0, width: cs.width, height: Math.min(cs.height, 16000), scale: 1 } });
    return { mime: `image/${fmt}`, data: r.data };
  }
  let loc: any = null;
  if (p.ref || p.selector) loc = await content(tabId, session, "locate", { ...p, scroll: true });
  const d = await api.tabs.captureVisibleTab(t.windowId, { format: fmt });
  if (loc) return { mime: "image/png", data: await cropPng(d, loc.rect, loc.dpr) };
  return { mime: `image/${fmt}`, data: await dataUrlToB64(d) };
}

async function mediaList(tabId: number, session: string, p: any) {
  const t = await api.tabs.get(tabId);
  const f = p || {};
  const dom = await content(tabId, session, "media", f);
  let items: MediaItem[] = dom.items;
  const wantNet = !f.source || f.source.includes("network");
  if (wantNet && !f.in_scope) items = items.concat(networkMedia(tabId, t.url));
  // enrich from network log (mime/bytes) even for DOM items
  const net = new Map<string, NetEntry>();
  for (const e of netLog.get(tabId) ?? []) net.set(e.url, e);
  for (const it of items) {
    const e = net.get(it.url);
    if (e) {
      it.mime ||= e.mime?.split(";")[0];
      it.bytes ??= e.bytes;
    }
  }
  if (f.min_bytes || f.max_bytes || f.probe) {
    const need = items.filter((i) => i.bytes === undefined && /^https?:/.test(i.url) && i.kind !== "embed").slice(0, 300);
    await pool(need, 8, async (i) => {
      const h = await head(i.url);
      if (h.bytes !== undefined) i.bytes = h.bytes;
      if (!i.mime && h.mime) i.mime = h.mime.split(";")[0];
    });
  }
  for (const it of items) {
    if (!it.kind || it.kind === "other") {
      const k = kindFromMime(it.mime);
      if (k) it.kind = k;
    }
  }
  const res = applyMediaFilter(items, f, t.url);
  const streams = res.items.filter((i) => i.kind === "stream").length;
  return { tab: tabId, page_url: t.url, ...res, streams, blob_media: dom.blob_media, note: streams ? "streams are detection-only; use an external downloader (yt-dlp/ffmpeg) with the manifest URL" : undefined };
}

// small text resources (HLS/DASH manifests, keys as base64) fetched with the browser's cookies
async function mediaText(p: any) {
  const r = await fetch(p.url, { credentials: "include" });
  if (!r.ok) throw new RpcError(ErrorCodes.NOT_FOUND, `HTTP ${r.status} for ${p.url}`, { status: r.status });
  const max = p.maxBytes ?? 20 * 1024 * 1024;
  const len = Number(r.headers.get("content-length") || 0);
  if (len > max) throw new RpcError(ErrorCodes.POLICY_DENIED, `too large (${len} > ${max})`);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > max) throw new RpcError(ErrorCodes.POLICY_DENIED, `too large (${buf.length} > ${max})`);
  return { url: r.url || p.url, status: r.status, mime: r.headers.get("content-type") || undefined, ...(p.binary ? { base64: b64(buf) } : { text: new TextDecoder().decode(buf) }) };
}

// stream a URL to the host in chunks (uses the browser's cookies via host permissions)
async function mediaFetch(p: any) {
  const { url, transfer } = p;
  const max = p.maxBytes ?? 50 * 1024 * 1024;
  const r = await fetch(url, { credentials: "include", ...(p.range ? { headers: { Range: `bytes=${p.range}` } } : {}) });
  if (p.range && r.status === 200) {
    r.body?.cancel().catch(() => {});
    throw new RpcError(ErrorCodes.UNSUPPORTED, `server ignored the Range header for ${url}`, { noRange: true });
  }
  if (!r.ok) throw new RpcError(ErrorCodes.NOT_FOUND, `HTTP ${r.status}`, { status: r.status });
  const mime = r.headers.get("content-type") || undefined;
  const len = Number(r.headers.get("content-length") || 0) || undefined;
  if (len && len > max) throw new RpcError(ErrorCodes.POLICY_DENIED, `too large for fetch path (${len} > ${max})`, { bytes: len, tooLarge: true });
  const reader = r.body!.getReader();
  let seq = 0;
  let total = 0;
  let pending = new Uint8Array(0);
  const CH = 512 * 1024;
  const flush = (final: boolean) => {
    while (pending.length >= CH || (final && pending.length)) {
      const part = pending.subarray(0, CH);
      post({ type: "chunk", transfer, seq: seq++, data: b64(part) });
      pending = pending.subarray(part.length);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      reader.cancel().catch(() => {});
      post({ type: "chunk", transfer, seq: seq++, data: "", done: true, error: "too_large" });
      throw new RpcError(ErrorCodes.POLICY_DENIED, `exceeded fetch limit ${max}`, { tooLarge: true });
    }
    const merged = new Uint8Array(pending.length + value.length);
    merged.set(pending);
    merged.set(value, pending.length);
    pending = merged;
    flush(false);
  }
  flush(true);
  post({ type: "chunk", transfer, seq: seq++, data: "", done: true });
  return { bytes: total, mime, status: r.status, chunks: seq };
}

async function browserDownload(p: any) {
  const id = await api.downloads.download({ url: p.url, filename: p.filename, conflictAction: "uniquify", saveAs: false });
  const deadline = Date.now() + (p.timeout ?? 600000);
  const started = Date.now();
  while (Date.now() < deadline) {
    const [item] = await api.downloads.search({ id });
    // no target file yet after a while = the browser is asking where to save (profile setting)
    if (item && item.state === "in_progress" && !item.filename && Date.now() - started > 8000) {
      await api.downloads.cancel(id).catch(() => {});
      throw new RpcError(ErrorCodes.UNSUPPORTED, "the browser is asking where to save each download (profile setting 'Ask where to save'); use method 'fetch' or turn that setting off", { savePrompt: true });
    }
    if (item?.state === "complete") return { path: item.filename, bytes: item.fileSize ?? item.bytesReceived, mime: item.mime, id };
    if (item?.state === "interrupted") throw new RpcError(ErrorCodes.INTERNAL, `download interrupted: ${item.error}`);
    await sleep(300);
  }
  throw new RpcError(ErrorCodes.TIMEOUT, "download timeout");
}
