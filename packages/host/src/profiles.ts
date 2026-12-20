// Browser profile registry (~/.nohead/profiles.json): which Chrome-family profile directory each
// extension instance ("chrome", "chrome:main", …) lives in, so a request for an instance whose
// profile has no window open (macOS unloads such profiles) can open one.
import { readFileSync, writeFileSync, readdirSync, existsSync, renameSync, readlinkSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir, platform } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { HOME, log, loadPolicy } from "./config.js";
import { CHROME_EXTENSION_ID } from "@nohead/protocol";

export interface ProfileRec {
  id: string; // "chrome" or "chrome:<label>"
  browser: "chrome" | "firefox";
  label: string | null;
  exe: string; // browser executable
  app?: string; // macOS .app bundle
  userDataDir: string;
  customUserDataDir?: boolean; // launched with --user-data-dir
  profileDir: string; // "Default", "Profile 1", …
  profileName?: string;
  updated: string;
}

export const PROFILES_PATH = join(HOME, "profiles.json");
/** Page of the extension opened to bring a profile up; it minimizes its own window. */
export const KEEPALIVE_URL = `chrome-extension://${CHROME_EXTENSION_ID}/keepalive.html`;

export function loadProfiles(): Record<string, ProfileRec> {
  try {
    return JSON.parse(readFileSync(PROFILES_PATH, "utf8"));
  } catch {
    return {};
  }
}
function saveProfiles(all: Record<string, ProfileRec>) {
  const tmp = PROFILES_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  renameSync(tmp, PROFILES_PATH);
}
/** add a discovered (not yet connected) profile unless that id or profile dir is already known */
export function recordDiscovered(rec: ProfileRec) {
  const all = loadProfiles();
  if (all[rec.id] || Object.values(all).some((v) => v.userDataDir === rec.userDataDir && v.profileDir === rec.profileDir)) return false;
  all[rec.id] = rec;
  saveProfiles(all);
  return true;
}
export function recordProfile(rec: ProfileRec) {
  const all = loadProfiles();
  // one entry per profile directory (a label change renames the entry)
  for (const [k, v] of Object.entries(all)) if (k !== rec.id && v.userDataDir === rec.userDataDir && v.profileDir === rec.profileDir) delete all[k];
  all[rec.id] = rec;
  saveProfiles(all);
}

// ------------------------------------------------------------------ discovery (runs inside the native host)
type Proc = { pid: number; ppid: number; exe: string; args: string };

/** process info on macOS / Linux / Windows (best effort) */
function procInfo(pid: number): Proc | null {
  try {
    const os = platform();
    if (os === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      let exe = "";
      try {
        exe = readlinkSync(`/proc/${pid}/exe`);
      } catch {}
      return { pid, ppid, exe, args: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ") };
    }
    if (os === "win32") {
      const ps = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
      const j = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 15000, windowsHide: true }) || "null");
      return j ? { pid, ppid: Number(j.ParentProcessId), exe: j.ExecutablePath ?? "", args: j.CommandLine ?? "" } : null;
    }
    // macOS / BSD
    const ppid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    const exe = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return { pid, ppid, exe, args };
  } catch {
    return null;
  }
}

/** Default user data dir of a Chrome-family browser executable, or null when it isn't one. */
export function defaultUserDataDir(exe: string, os = platform(), home = homedir(), env = process.env): string | null {
  const p = exe.replace(/\\/g, "/");
  if (os === "darwin") {
    const name = /\/([^/]+)\.app\/Contents\/MacOS\//.exec(p)?.[1] ?? basename(p);
    const map: Record<string, string> = {
      "Google Chrome": "Google/Chrome",
      "Google Chrome Beta": "Google/Chrome Beta",
      "Google Chrome Dev": "Google/Chrome Dev",
      "Google Chrome Canary": "Google/Chrome Canary",
      Chromium: "Chromium",
      "Brave Browser": "BraveSoftware/Brave-Browser",
      "Microsoft Edge": "Microsoft Edge",
      Vivaldi: "Vivaldi",
      Arc: "Arc/User Data",
    };
    return map[name] ? join(home, "Library/Application Support", map[name]) : null;
  }
  if (os === "win32") {
    const local = env.LOCALAPPDATA || join(home, "AppData/Local");
    const rules: [RegExp, string][] = [
      [/\/Google\/Chrome SxS\//i, "Google/Chrome SxS/User Data"],
      [/\/Google\/Chrome Beta\//i, "Google/Chrome Beta/User Data"],
      [/\/Google\/Chrome Dev\//i, "Google/Chrome Dev/User Data"],
      [/\/Google\/Chrome\//i, "Google/Chrome/User Data"],
      [/\/Chromium\//i, "Chromium/User Data"],
      [/\/BraveSoftware\/Brave-Browser\//i, "BraveSoftware/Brave-Browser/User Data"],
      [/\/Microsoft\/Edge\//i, "Microsoft/Edge/User Data"],
      [/\/Vivaldi\//i, "Vivaldi/User Data"],
    ];
    for (const [re, d] of rules) if (re.test(p) && /\.exe$/i.test(p)) return join(local, d);
    return null;
  }
  // Linux
  const cfg = env.XDG_CONFIG_HOME || join(home, ".config");
  if (/^\/snap\/chromium\//.test(p)) return join(home, "snap/chromium/common/chromium");
  const rules: [RegExp, string][] = [
    [/\/opt\/google\/chrome-beta\//, "google-chrome-beta"],
    [/\/opt\/google\/chrome-unstable\//, "google-chrome-unstable"],
    [/\/opt\/google\/chrome\//, "google-chrome"],
    [/brave/i, "BraveSoftware/Brave-Browser"],
    [/msedge|microsoft-edge/, "microsoft-edge"],
    [/vivaldi/, "vivaldi"],
    [/chromium/, "chromium"],
    [/google-chrome/, "google-chrome"],
  ];
  for (const [re, d] of rules) if (re.test(p)) return join(cfg, d);
  return null;
}

/** The browser process that launched this native host (walking up through wrapper shells / cmd.exe). */
export function parentBrowser(): { exe: string; app?: string; userDataDir: string; custom: boolean } | null {
  let pid = process.ppid;
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const p = procInfo(pid);
    if (!p) break;
    const m = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(p.args);
    const custom = m ? m[1] ?? m[2] : undefined;
    const udd = custom ?? (p.exe ? defaultUserDataDir(p.exe) : null);
    if (udd && p.exe && !/(^|[\\/])(sh|bash|zsh|dash|cmd\.exe|node(\.exe)?|powershell\.exe)$/i.test(p.exe)) {
      // renderer/utility children carry --type=; the native host's parent is the browser process itself
      const app = /^(.*?\.app)\//.exec(p.exe)?.[1];
      return { exe: p.exe, app, userDataDir: udd, custom: !!custom };
    }
    pid = p.ppid;
  }
  log("parentBrowser: no Chrome-family ancestor found");
  return null;
}

/** Find the profile directory whose extension storage contains `nonce` (just written by the extension). */
export function findProfileByNonce(userDataDir: string, extensionId: string, nonce: string): string | null {
  let dirs: string[] = [];
  try {
    dirs = readdirSync(userDataDir);
  } catch (e) {
    log("cannot list user data dir", userDataDir, String(e));
    return null;
  }
  for (const d of dirs) {
    const store = join(userDataDir, d, "Local Extension Settings", extensionId);
    if (!existsSync(store)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(store).filter((f) => f.endsWith(".log") || f.endsWith(".ldb"));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        if (readFileSync(join(store, f)).includes(nonce)) return d;
      } catch {}
    }
  }
  return null;
}

/**
 * Other profiles under the same user data dir that have the extension's storage: their label is read from
 * the stored `nhLabel` value (best effort; LevelDB log/table files). Returns [profileDir, label|null].
 */
export function siblingProfiles(userDataDir: string, extensionId: string, exclude: string): [string, string | null][] {
  const out: [string, string | null][] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(userDataDir);
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (d === exclude) continue;
    const store = join(userDataDir, d, "Local Extension Settings", extensionId);
    if (!existsSync(store)) continue;
    let label: string | null = null;
    try {
      // newest file wins: .log holds the latest writes
      const files = readdirSync(store).filter((f) => f.endsWith(".ldb") || f.endsWith(".log")).sort((a, b) => (a.endsWith(".log") ? 1 : 0) - (b.endsWith(".log") ? 1 : 0));
      for (const f of files) {
        const txt = readFileSync(join(store, f)).toString("latin1");
        const re = /nhLabel[\s\S]{0,8}?(null|"([\w.-]{1,32})")/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(txt))) label = m[2] ?? null;
      }
    } catch {
      continue;
    }
    out.push([d, label]);
  }
  return out;
}

export function profileDisplayName(userDataDir: string, profileDir: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(userDataDir, "Local State"), "utf8"))?.profile?.info_cache?.[profileDir]?.name;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ launch
/** Registry id for a browser spec ("chrome" -> "chrome", "chrome:main" -> "chrome:main"); undefined spec = "chrome". */
export function profileFor(spec?: string | null): ProfileRec | undefined {
  const id = spec || "chrome";
  const all = loadProfiles();
  // a manual entry in config.json (profileDirs) wins over discovery
  const manual = loadPolicy().profileDirs?.[id];
  if (manual) {
    const ref = Object.values(all).find((p) => p.browser === "chrome" && !p.customUserDataDir) ?? all["$chrome"];
    const app = ref?.app ?? (platform() === "darwin" ? "/Applications/Google Chrome.app" : undefined);
    const exe = ref?.exe ?? defaultChromeExe();
    return { id, browser: "chrome", label: id.includes(":") ? id.split(":")[1] : null, exe, app, userDataDir: ref?.userDataDir ?? "", profileDir: manual, updated: "config" };
  }
  return id.startsWith("$") ? undefined : all[id];
}
function defaultChromeExe(): string {
  const os = platform();
  if (os === "darwin") return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (os === "win32") {
    for (const base of [process.env["PROGRAMFILES"], process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      const p = base && join(base, "Google/Chrome/Application/chrome.exe");
      if (p && existsSync(p)) return p;
    }
    return "chrome.exe";
  }
  for (const p of ["/opt/google/chrome/chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) if (existsSync(p)) return p;
  return "google-chrome";
}
/** remember the browser installation even when the profile directory could not be determined */
export function recordInstall(exe: string, app: string | undefined, userDataDir: string) {
  const all = loadProfiles();
  all["$chrome"] = { id: "$chrome", browser: "chrome", label: null, exe, app, userDataDir, profileDir: "", updated: new Date().toISOString() };
  saveProfiles(all);
}

/** Open a window in the recorded profile (the browser starts if needed). */
export function launchProfile(spec?: string | null): { launched: boolean; profile?: ProfileRec; reason?: string } {
  const rec = profileFor(spec);
  if (!rec) return { launched: false, reason: `no recorded profile for "${spec || "chrome"}" (it is learned the first time that profile's extension connects)` };
  if (rec.browser !== "chrome") return { launched: false, profile: rec, reason: "only Chrome-family profiles can be launched" };
  const args = [`--profile-directory=${rec.profileDir}`, ...(rec.customUserDataDir ? [`--user-data-dir=${rec.userDataDir}`] : []), "--new-window", KEEPALIVE_URL];
  try {
    if (platform() === "darwin" && rec.app) spawn("open", ["-na", rec.app, "--args", ...args], { detached: true, stdio: "ignore" }).unref();
    else spawn(rec.exe, args, { detached: true, stdio: "ignore", windowsHide: false }).unref();
    log("launched profile", rec.id, rec.profileDir);
    return { launched: true, profile: rec };
  } catch (e: any) {
    return { launched: false, profile: rec, reason: String(e?.message ?? e) };
  }
}

/** every id that profileFor() can resolve: discovered profiles plus manual profileDirs */
export function listLaunchable(): ProfileRec[] {
  const ids = new Set([...Object.keys(loadProfiles()).filter((k) => !k.startsWith("$")), ...Object.keys(loadPolicy().profileDirs || {})]);
  return [...ids].map((id) => profileFor(id)!).filter(Boolean);
}

export function autoLaunchEnabled(policy: { autoLaunchProfiles?: boolean }) {
  if (process.env.NOHEAD_AUTO_LAUNCH === "0") return false;
  return policy.autoLaunchProfiles !== false;
}
