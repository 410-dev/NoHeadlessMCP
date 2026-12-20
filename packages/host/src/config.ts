import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, statSync, writeFileSync, existsSync, appendFileSync } from "node:fs";

export const HOME = process.env.NOHEAD_HOME || join(homedir(), ".nohead");
export const SOCK_DIR = join(HOME, "sock");
export const LOG_DIR = join(HOME, "logs");
export const CONFIG_PATH = join(HOME, "config.json");
export const AUDIT_PATH = join(HOME, "audit.log");

export interface Policy {
  allowUserTabs: boolean;
  allowEvaluate: boolean;
  allowedDomains: string[];
  blockedDomains: string[];
  downloadDir: string;
  maxDownloadBytes: number;
  fetchMaxBytes: number;
  maxConcurrentDownloads: number;
  blockedExtensions: string[];
  closeTabsOnSessionEnd: boolean;
  audit: boolean;
  tabGroups: boolean;
  /** open a window in a recorded browser profile when a request names an instance that isn't connected */
  autoLaunchProfiles: boolean;
  /** manual profile map for auto-launch, e.g. {"chrome": "Profile 3", "chrome:main": "Default"} (see chrome://version) */
  profileDirs: Record<string, string>;
  tabTtl: { enabled: boolean; idleMinutes: number; orphanedMinutes: number; maxLifetimeMinutes: number; maxTabsPerSession: number };
}

export const DEFAULT_POLICY: Policy = {
  allowUserTabs: false,
  allowEvaluate: false,
  allowedDomains: [],
  blockedDomains: [],
  downloadDir: "~/Downloads/nohead",
  maxDownloadBytes: 2 * 1024 * 1024 * 1024,
  fetchMaxBytes: 50 * 1024 * 1024,
  maxConcurrentDownloads: 4,
  blockedExtensions: ["exe", "msi", "bat", "cmd", "com", "scr", "ps1", "vbs", "jar", "app", "pkg", "command", "sh"],
  closeTabsOnSessionEnd: false,
  audit: true,
  tabGroups: false,
  autoLaunchProfiles: true,
  profileDirs: {},
  tabTtl: { enabled: true, idleMinutes: 30, orphanedMinutes: 5, maxLifetimeMinutes: 0, maxTabsPerSession: 30 },
};

export function ensureDirs() {
  for (const d of [HOME, SOCK_DIR, LOG_DIR]) mkdirSync(d, { recursive: true, mode: 0o700 });
}

let cache: { mtime: number; policy: Policy } | null = null;
export function loadPolicy(): Policy {
  try {
    const st = statSync(CONFIG_PATH);
    if (cache && cache.mtime === st.mtimeMs) return cache.policy;
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const policy = { ...DEFAULT_POLICY, ...raw, tabTtl: { ...DEFAULT_POLICY.tabTtl, ...(raw.tabTtl || {}) } };
    cache = { mtime: st.mtimeMs, policy };
    return policy;
  } catch {
    return { ...DEFAULT_POLICY };
  }
}
export function writeDefaultConfig() {
  ensureDirs();
  if (!existsSync(CONFIG_PATH)) writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_POLICY, null, 2) + "\n", { mode: 0o600 });
}

export function expandHome(p: string) {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : resolve(p);
}

export function hostMatches(url: string, list: string[]) {
  let h = "";
  try {
    h = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return list.some((d) => {
    d = d.toLowerCase().replace(/^\*\./, "");
    return h === d || h.endsWith("." + d);
  });
}
export function urlAllowed(url: string, p: Policy): string | null {
  if (!/^https?:|^file:|^about:blank$/.test(url)) return `scheme not allowed: ${url.split(":")[0]}`;
  if (url.startsWith("about:")) return null;
  if (p.blockedDomains.length && hostMatches(url, p.blockedDomains)) return "domain blocked by policy";
  if (p.allowedDomains.length && !hostMatches(url, p.allowedDomains)) return "domain not in allowedDomains";
  return null;
}

export function log(...a: any[]) {
  try {
    ensureDirs();
    appendFileSync(join(LOG_DIR, "host.log"), `[${new Date().toISOString()}] ${process.pid} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`);
  } catch {}
}
export function audit(entry: any) {
  try {
    appendFileSync(AUDIT_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  } catch {}
}

/** Validate + merge a partial policy update and write it to config.json (used by the admin UI). */
export function updatePolicy(patch: any): Policy {
  const cur = loadPolicy();
  const out: any = { ...cur };
  const bool = (k: string) => {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be boolean`);
      out[k] = patch[k];
    }
  };
  const num = (o: any, src: any, k: string, min = 0) => {
    if (src[k] !== undefined) {
      const v = Number(src[k]);
      if (!Number.isFinite(v) || v < min) throw new Error(`${k} must be a number >= ${min}`);
      o[k] = v;
    }
  };
  const strs = (k: string) => {
    if (patch[k] !== undefined) {
      if (!Array.isArray(patch[k]) || patch[k].some((x: any) => typeof x !== "string")) throw new Error(`${k} must be a list of strings`);
      out[k] = patch[k].map((x: string) => x.trim()).filter(Boolean);
    }
  };
  for (const k of ["allowUserTabs", "allowEvaluate", "closeTabsOnSessionEnd", "audit", "tabGroups", "autoLaunchProfiles"]) bool(k);
  for (const k of ["allowedDomains", "blockedDomains", "blockedExtensions"]) strs(k);
  for (const k of ["maxDownloadBytes", "fetchMaxBytes"]) num(out, patch, k);
  num(out, patch, "maxConcurrentDownloads", 1);
  if (patch.downloadDir !== undefined) {
    if (typeof patch.downloadDir !== "string" || !patch.downloadDir.trim()) throw new Error("downloadDir must be a path");
    out.downloadDir = patch.downloadDir.trim();
  }
  if (patch.profileDirs !== undefined) {
    const pd = patch.profileDirs;
    if (!pd || typeof pd !== "object" || Array.isArray(pd)) throw new Error("profileDirs must be an object");
    const next: Record<string, string> = { ...(cur.profileDirs || {}) };
    for (const [k, v] of Object.entries(pd)) {
      if (!/^chrome(:[\w.-]{1,32})?$/.test(k)) throw new Error(`profileDirs key ${k}: chrome or chrome:<label>`);
      if (v === null || v === "") delete next[k];
      else if (typeof v !== "string" || !/^[\w .-]{1,64}$/.test(v)) throw new Error(`profileDirs.${k} must be a profile directory name like "Profile 3"`);
      else next[k] = v;
    }
    out.profileDirs = next;
  }
  if (patch.tabTtl !== undefined) {
    const t = { ...cur.tabTtl };
    if (patch.tabTtl.enabled !== undefined) t.enabled = !!patch.tabTtl.enabled;
    for (const k of ["idleMinutes", "orphanedMinutes", "maxLifetimeMinutes", "maxTabsPerSession"]) num(t, patch.tabTtl, k);
    out.tabTtl = t;
  }
  ensureDirs();
  writeFileSync(CONFIG_PATH, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  cache = null;
  return loadPolicy();
}
