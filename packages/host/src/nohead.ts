// nohead: native host + MCP server + CLI in one binary.
import { writeFileSync, readFileSync } from "node:fs";
import { VERSION } from "@nohead/protocol";
import { NoHead, discover } from "./client.js";

const USAGE = `nohead ${VERSION} — control your real Chrome/Firefox from agents and scripts

Setup:
  nohead install [--chrome|--firefox] [--chrome-id ID]   register native messaging host
  nohead uninstall
  nohead status                                         connected browsers

Servers:
  nohead mcp [--browser chrome|firefox] [--session NAME]         MCP over stdio
  nohead mcp --http --token SECRET [--port 7333] [--host 127.0.0.1]
  nohead gateway [--port 7333] [--link-port 7334]                 network gateway (API keys; see docs/GATEWAY.md)
       [--public-port 7335 --public-url https://a,https://b]     + public MCP/OAuth-only listener (for Funnel / Cloudflare Tunnel)
  nohead gateway oauth list | oauth revoke <grant> | oauth delete-client <client_id>
  nohead gateway totp status | totp setup [label] | totp activate <code> | totp reset   second factor for OAuth approval
  nohead gateway keys add <name> [--browsers chrome,firefox] | keys list | keys revoke <name>
  nohead gateway link-token                                       print the token native hosts use to link
  nohead link set <tcp://host:7334> <link-token> | link off | link status   connect this machine's browsers to a gateway

Remote use: set NOHEAD_URL=http://<gateway>:7333 and NOHEAD_API_KEY=nhk_... and every command below
(and the TS/Python SDKs, and \`nohead mcp\`) goes through the gateway instead of local sockets.

Browser (global: --browser B, --session NAME (default "cli"), --tab ID, --json):
  nohead tabs [--all]
  nohead open <url> [--current-window]
  nohead close [--tab ID]
  nohead nav <url> | back | forward | reload
  nohead snapshot [--ref e1 | --selector CSS]
  nohead content [--format markdown|text|links]
  nohead html [--source] [--strip] [--selector CSS] [-o file]
  nohead screenshot [-o file.png] [--full] [--ref e1] [--css] [--jpeg]
  nohead click <ref> | click --x X --y Y [--button right] [--double]
  nohead type <ref> <text> [--submit] [--clear] | press <keys>
  nohead hover --x X --y Y | drag X Y TO_X TO_Y [--steps N] [--duration MS]
  nohead wheel X Y [--dy N] [--dx N]                    mouse wheel at a viewport point
  nohead wait --text T | --selector CSS [--gone] [--timeout MS] | wait --ms N
  nohead capture on|off|status [--regex RE]             (Chrome) record responses incl. bodies
  nohead body [--id REQUEST_ID | --regex RE] [-o file]  (Chrome) response body of a captured request
  nohead eval <expression>
  nohead console | network
  nohead media [--kind image,video] [--ext jpg,png] [--min-width N] [--min-bytes N]
               [--domain host] [--exclude-domain host] [--same-origin] [--regex RE]
               [--visible] [--scroll] [--source dom,css,...] [--all-srcset]
  nohead media download [--from FILE|-] [urls...] [-o SUBDIR] [--method auto|fetch|browser]
                        [--quality best|worst|720] [--no-remux]   (HLS/DASH streams too)
  nohead profile [list] | set <id> "<Profile dir>" | launch <id>
                                                        profiles opened on demand when not connected
  nohead call <method> [json-params]                    raw JSON-RPC
  nohead reload-extension                               (dev) reload the extension
`;

function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-o") flags.o = argv[++i];
    else if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      const boolish = ["all", "json", "source", "strip", "full", "submit", "clear", "gone", "same-origin", "visible", "scroll", "all-srcset", "current-window", "http", "chrome", "firefox", "readability", "css", "jpeg", "double", "no-remux"];
      if (boolish.includes(k) || next === undefined || next.startsWith("--")) flags[k] = true;
      else flags[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, flags };
}
const list = (v: any) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const num = (v: any) => (typeof v === "string" ? Number(v) : undefined);

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (cmd === "native-host" || argv.some((a) => a.startsWith("chrome-extension://")) || (argv.length && argv[0].endsWith(".json") && argv[1]?.includes("@"))) {
    const { runNativeHost } = await import("./native-host.js");
    return runNativeHost(argv);
  }
  if (cmd === "mcp") {
    const { runMcp } = await import("./mcp.js");
    return runMcp(argv.slice(1));
  }
  if (cmd === "gateway") {
    const { gatewayCommand } = await import("./gateway.js");
    try {
      return await gatewayCommand(argv.slice(1));
    } catch (e: any) {
      console.error(`error: ${e?.message ?? e}`);
      process.exit(1);
    }
  }
  if (cmd === "link") {
    const { join } = await import("node:path");
    const { writeFileSync, readFileSync, existsSync, mkdirSync } = await import("node:fs");
    const { HOME } = await import("./config.js");
    const f = join(HOME, "gateway.json");
    const sub = argv[1];
    if (sub === "set") {
      if (!argv[2] || !argv[3]) throw new Error("usage: nohead link set tcp://host:7334 <link-token>");
      mkdirSync(HOME, { recursive: true, mode: 0o700 });
      writeFileSync(f, JSON.stringify({ url: argv[2], token: argv[3], enabled: true }, null, 2) + "\n", { mode: 0o600 });
      console.log(`saved ${f}. Run \`nohead reload-extension\` (per browser) or restart the browser to (re)link.`);
    } else if (sub === "off") {
      if (existsSync(f)) writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), enabled: false }, null, 2) + "\n", { mode: 0o600 });
      console.log("gateway link disabled (takes effect when the native host restarts)");
    } else {
      console.log(existsSync(f) ? JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), token: "***" }, null, 2) : "no gateway link configured");
    }
    return;
  }
  if (cmd === "install") {
    const { install } = await import("./install.js");
    console.log(JSON.stringify(install(argv.slice(1)), null, 2));
    return;
  }
  if (cmd === "uninstall") {
    const { uninstall } = await import("./install.js");
    console.log(JSON.stringify(uninstall(), null, 2));
    return;
  }
  if (cmd === "--version" || cmd === "version") {
    console.log(VERSION);
    return;
  }
  if (cmd === "profile" || cmd === "profiles") {
    const { listLaunchable, launchProfile } = await import("./profiles.js");
    const { updatePolicy } = await import("./config.js");
    const sub = argv[1];
    if (sub === "set") {
      if (!argv[2] || argv[3] === undefined) throw new Error('usage: nohead profile set <chrome|chrome:label> "<Profile dir>"   (Profile Path in chrome://version; "" removes)');
      console.log(JSON.stringify(updatePolicy({ profileDirs: { [argv[2]]: argv[3] } }).profileDirs, null, 2));
    } else if (sub === "launch") {
      console.log(JSON.stringify(launchProfile(argv[2]), null, 2));
    } else {
      const live = new Set((await discover()).map((b) => (b.label ? `${b.browser}:${b.label}` : b.browser)));
      const l = listLaunchable();
      if (!l.length) console.log('no known profiles yet (learned when a profile connects, or: nohead profile set chrome "Profile 3")');
      for (const p of l) console.log(`${p.id}\t${p.profileDir}\t${p.profileName ?? ""}\t${live.has(p.id) ? "online" : "offline"}\t${p.updated === "config" ? "config" : "discovered"}`);
    }
    return;
  }
  if (cmd === "status") {
    const l: any[] = process.env.NOHEAD_URL ? await new NoHead().listBrowsers() : await discover();
    if (process.env.NOHEAD_URL) console.log(`(via gateway ${process.env.NOHEAD_URL})`);
    if (!l.length) console.log("no browsers connected (is the extension loaded and `nohead install` done?)");
    for (const b of l) console.log(`${b.browser}${b.label ? ":" + b.label : ""}\tpid ${b.pid}\text ${b.extension?.version ?? "?"}\t${b.path ?? "remote"}`);
    return;
  }

  const { pos, flags } = parse(argv.slice(1));
  const nh = new NoHead({ browser: flags.browser as string, session: (flags.session as string) ?? process.env.NOHEAD_SESSION ?? "cli", persistent: true, hostPid: num(flags["host-pid"]) });
  const tab = num(flags.tab);
  const base: any = tab !== undefined ? { tab } : {};
  const out = (o: any) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));
  try {
    switch (cmd) {
      case "tabs": {
        const r = await nh.call("tabs.list", { all: !!flags.all });
        if (flags.json) out(r);
        else for (const t of r.tabs) console.log(`${t.id === r.current ? "*" : " "} ${t.id}\t${t.owner ?? (t.granted ? "(granted)" : "(user)")}\t${t.title}\t${t.url}`);
        break;
      }
      case "open":
        out(await nh.call("tabs.open", { url: pos[0], window: flags["current-window"] ? "current" : "dedicated" }));
        break;
      case "close":
        out(await nh.call("tabs.close", base));
        break;
      case "nav":
        out(await nh.call("page.navigate", { ...base, url: pos[0] }));
        break;
      case "back":
      case "forward":
      case "reload":
        out(await nh.call(`page.${cmd}`, base));
        break;
      case "snapshot": {
        const r = await nh.call("page.snapshot", { ...base, ref: flags.ref, selector: flags.selector });
        flags.json ? out(r) : console.log(`# ${r.title}\n# ${r.url}\n${r.snapshot}`);
        break;
      }
      case "content": {
        const r = await nh.call("page.content", { ...base, format: flags.format ?? "markdown", selector: flags.selector });
        flags.json || r.format === "links" ? out(r) : console.log(r.markdown ?? r.text);
        break;
      }
      case "html": {
        const r = await nh.call("page.html", { ...base, mode: flags.source ? "source" : "rendered", strip: !!flags.strip, selector: flags.selector });
        if (flags.o) writeFileSync(flags.o as string, r.html);
        else console.log(r.html);
        break;
      }
      case "screenshot": {
        const r = await nh.call("page.screenshot", { ...base, full_page: !!flags.full, ref: flags.ref, selector: flags.selector, scale: flags.css ? "css" : undefined, format: flags.jpeg ? "jpeg" : undefined });
        const f = (flags.o as string) ?? `screenshot-${Date.now()}.${flags.jpeg ? "jpg" : "png"}`;
        writeFileSync(f, Buffer.from(r.data, "base64"));
        console.log(f);
        break;
      }
      case "click":
        out(await nh.call("page.click", { ...base, ref: pos[0], selector: flags.selector, x: num(flags.x), y: num(flags.y), button: flags.button, double: !!flags.double || undefined }));
        break;
      case "hover":
        out(await nh.call("page.hover", { ...base, ref: pos[0], selector: flags.selector, x: num(flags.x), y: num(flags.y) }));
        break;
      case "drag":
        out(await nh.call("page.drag", { ...base, x: num(pos[0]), y: num(pos[1]), to_x: num(pos[2]), to_y: num(pos[3]), steps: num(flags.steps), duration_ms: num(flags.duration), button: flags.button }));
        break;
      case "wheel":
        out(await nh.call("page.scroll", { ...base, x: num(pos[0]), y: num(pos[1]), dx: num(flags.dx), dy: num(flags.dy) }));
        break;
      case "capture":
        out(await nh.call("page.networkCapture", { ...base, ...(pos[0] === "on" ? { enable: true, url_regex: flags.regex } : pos[0] === "off" ? { enable: false } : {}) }));
        break;
      case "body": {
        const r = await nh.call("page.networkBody", { ...base, request_id: flags.id, url_regex: flags.regex });
        const buf = r.base64 ? Buffer.from(r.body, "base64") : Buffer.from(r.body, "utf8");
        if (flags.o) {
          writeFileSync(flags.o as string, buf);
          const { body, ...meta } = r;
          out({ ...meta, saved: flags.o });
        } else process.stdout.write(buf);
        break;
      }
      case "type":
        out(await nh.call("page.type", { ...base, ref: pos[0], text: pos.slice(1).join(" "), submit: !!flags.submit, clear: !!flags.clear }));
        break;
      case "press":
        out(await nh.call("page.press", { ...base, key: pos.join(" ") }));
        break;
      case "wait":
        out(await nh.call("page.waitFor", { ...base, text: flags.text, selector: flags.selector, gone: !!flags.gone, timeout: num(flags.timeout), ms: num(flags.ms) }));
        break;
      case "eval":
        out(await nh.call("page.evaluate", { ...base, expression: pos.join(" ") }));
        break;
      case "console":
        out(await nh.call("page.console", base));
        break;
      case "network":
        out(await nh.call("page.network", base));
        break;
      case "media": {
        if (pos[0] === "download") {
          let items: any[] = [];
          const urls = pos.slice(1);
          if (flags.from) {
            const raw = readFileSync(flags.from === "-" || flags.from === true ? 0 : (flags.from as string), "utf8");
            const parsed = raw.trim().startsWith("{") || raw.trim().startsWith("[") ? JSON.parse(raw) : raw.split(/\s+/).filter(Boolean);
            const arr = Array.isArray(parsed) ? parsed : parsed.items ?? [];
            for (const x of arr) typeof x === "string" ? urls.push(x) : items.push(x);
          }
          const q = flags.quality as string | undefined;
          out(await nh.call("media.download", { items, urls, dir: flags.o, method: flags.method, concurrency: num(flags.concurrency), quality: q && /^\d+$/.test(q) ? Number(q) : q, remux: flags["no-remux"] ? false : undefined }));
          break;
        }
        const r = await nh.call("media.list", {
          ...base,
          kind: list(flags.kind), ext: list(flags.ext), mime: list(flags.mime),
          min_width: num(flags["min-width"]), min_height: num(flags["min-height"]), min_bytes: num(flags["min-bytes"]), max_bytes: num(flags["max-bytes"]),
          domain_include: list(flags.domain), domain_exclude: list(flags["exclude-domain"]), same_origin: !!flags["same-origin"] || undefined,
          url_regex: flags.regex, visible_only: !!flags.visible || undefined, scroll_to_load: !!flags.scroll || undefined,
          source: list(flags.source), best_srcset: flags["all-srcset"] ? false : undefined, in_scope: flags.scope, limit: num(flags.limit),
        });
        if (flags.json) out(r);
        else {
          for (const i of r.items) console.log(`${i.kind}\t${i.source}\t${i.width ? i.width + "x" + (i.height ?? "?") : "-"}\t${i.bytes ?? "-"}\t${i.url}`);
          console.error(`${r.items.length}/${r.total} items${r.streams ? `, ${r.streams} stream manifest(s)` : ""}`);
        }
        break;
      }
      case "call":
        out(await nh.call(pos[0], pos[1] ? JSON.parse(pos[1]) : {}));
        break;
      case "label":
        out(await nh.call("ext.setLabel", { label: pos[0] ?? "" }));
        break;
      case "reload-extension":
        out(await nh.call("dev.reload", {}));
        break;
      default:
        process.stderr.write(USAGE);
        process.exitCode = 2;
    }
  } catch (e: any) {
    console.error(`error: ${e?.code ?? ""} ${e?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    nh.close();
  }
}

main();
