// Registers the native messaging host for Chrome(-family) and Firefox.
import { homedir, platform } from "node:os";
import { join, dirname } from "node:path";
import { mkdirSync, writeFileSync, existsSync, unlinkSync, chmodSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { HOST_NAME, CHROME_EXTENSION_ID, FIREFOX_EXTENSION_ID } from "@nohead/protocol";
import { HOME, writeDefaultConfig, ensureDirs } from "./config.js";

function targets() {
  const h = homedir();
  const os = platform();
  if (os === "darwin") {
    const as = join(h, "Library/Application Support");
    return {
      chrome: ["Google/Chrome", "Google/Chrome Beta", "Google/Chrome Canary", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge", "Arc/User Data"].map((d) => join(as, d, "NativeMessagingHosts")),
      firefox: [join(as, "Mozilla/NativeMessagingHosts")],
    };
  }
  if (os === "linux") {
    return {
      chrome: [".config/google-chrome", ".config/chromium", ".config/BraveSoftware/Brave-Browser", ".config/microsoft-edge"].map((d) => join(h, d, "NativeMessagingHosts")),
      firefox: [join(h, ".mozilla/native-messaging-hosts")],
    };
  }
  return { chrome: [join(HOME, "manifests/chrome")], firefox: [join(HOME, "manifests/firefox")] };
}

export function install(args: string[]) {
  ensureDirs();
  writeDefaultConfig();
  const which = args.includes("--chrome") ? ["chrome"] : args.includes("--firefox") ? ["firefox"] : ["chrome", "firefox"];
  const i = args.indexOf("--chrome-id");
  const chromeIds = [CHROME_EXTENSION_ID, ...(i >= 0 ? [args[i + 1]] : [])];
  const script = realpathSync(process.argv[1]);
  const node = process.execPath;
  const os = platform();
  const binDir = join(HOME, "bin");
  mkdirSync(binDir, { recursive: true });
  let wrapper: string;
  if (os === "win32") {
    wrapper = join(binDir, "nohead-host.bat");
    writeFileSync(wrapper, `@echo off\r\n"${node}" "${script}" native-host %*\r\n`);
  } else {
    wrapper = join(binDir, "nohead-host");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${node}" "${script}" native-host "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  const base = { name: HOST_NAME, description: "NoHeadless native host", path: wrapper, type: "stdio" };
  const written: string[] = [];
  const t = targets();
  for (const b of which) {
    const manifest = b === "chrome" ? { ...base, allowed_origins: chromeIds.map((id) => `chrome-extension://${id}/`) } : { ...base, allowed_extensions: [FIREFOX_EXTENSION_ID] };
    for (const dir of (t as any)[b] as string[]) {
      // only create dirs for browsers that exist (parent of NativeMessagingHosts)
      if (os !== "win32" && !existsSync(dirname(dir)) && !(b === "firefox")) continue;
      mkdirSync(dir, { recursive: true });
      const f = join(dir, `${HOST_NAME}.json`);
      writeFileSync(f, JSON.stringify(manifest, null, 2) + "\n");
      written.push(f);
      if (os === "win32") {
        // Chrome, Chromium, Edge and Brave each read their own registry key
        const vendors = b === "chrome" ? ["Google\\Chrome", "Chromium", "Microsoft\\Edge", "BraveSoftware\\Brave-Browser"] : ["Mozilla"];
        for (const v of vendors) execFileSync("reg", ["add", `HKCU\\Software\\${v}\\NativeMessagingHosts\\${HOST_NAME}`, "/ve", "/t", "REG_SZ", "/d", f, "/f"]);
      }
    }
  }
  return { wrapper, manifests: written, chromeExtensionIds: chromeIds, firefoxExtensionId: FIREFOX_EXTENSION_ID, config: join(HOME, "config.json") };
}

export function uninstall() {
  const removed: string[] = [];
  const t = targets();
  for (const dir of [...t.chrome, ...t.firefox]) {
    const f = join(dir, `${HOST_NAME}.json`);
    if (existsSync(f)) {
      unlinkSync(f);
      removed.push(f);
    }
  }
  return { removed };
}
