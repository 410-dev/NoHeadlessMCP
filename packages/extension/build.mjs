import { build } from "esbuild";
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
for (const target of ["chrome", "firefox"]) {
  const out = join(here, "dist", target);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: { background: "src/background.ts", content: "src/content.ts", "main-world": "src/main-world.ts", popup: "src/popup.ts", keepalive: "src/keepalive.ts" },
    outdir: out, bundle: true, format: "iife", target: target === "chrome" ? "chrome116" : "firefox128",
    absWorkingDir: here, logLevel: "warning", legalComments: "none",
  });
  copyFileSync(join(here, "static", `manifest.${target}.json`), join(out, "manifest.json"));
  copyFileSync(join(here, "static", "popup.html"), join(out, "popup.html"));
  copyFileSync(join(here, "static", "keepalive.html"), join(out, "keepalive.html"));
  console.log("built", out);
}
