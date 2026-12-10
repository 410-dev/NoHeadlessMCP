import { build } from "esbuild";
import { chmodSync } from "node:fs";
await build({
  entryPoints: ["src/nohead.ts"], outfile: "dist/nohead.mjs", bundle: true, platform: "node", format: "esm", target: "node20",
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  loader: { ".html": "text" }, logLevel: "warning", legalComments: "none",
});
chmodSync("dist/nohead.mjs", 0o755);
console.log("built dist/nohead.mjs");
