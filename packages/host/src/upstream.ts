// Upstream MCP servers whose tools the gateway offers next to the browser tools, on the same /mcp endpoint.
//
// Full Computer uses this for the computer itself (shell, files, screen, mouse and keyboard from the NeuralNetUI
// virtual computer server), so a client such as Claude or ChatGPT connects once and gets the browser and the
// computer together. Configure with NOHEAD_UPSTREAMS (JSON) or <data>/upstreams.json:
//
//   [{ "name": "computer", "url": "http://127.0.0.1:8765/mcp", "headers": { "Authorization": "Bearer …" },
//      "instructions": "…" }]
//
// "headersFrom" maps a header to a file whose contents (trimmed) are its value, so a key generated at first start
// need not be written into the configuration: { "Authorization": "Bearer @/var/lib/full-computer/vm-key" }.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { VERSION } from "@nohead/protocol";

export interface UpstreamSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
  instructions?: string;
}

interface ToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export function loadUpstreamSpecs(dataDir: string): UpstreamSpec[] {
  let raw = process.env.NOHEAD_UPSTREAMS || "";
  if (!raw.trim()) {
    try {
      raw = readFileSync(join(dataDir, "upstreams.json"), "utf8");
    } catch {
      return [];
    }
  }
  try {
    const list = JSON.parse(raw);
    return (Array.isArray(list) ? list : []).filter((u) => u && typeof u.name === "string" && typeof u.url === "string");
  } catch (e: any) {
    console.error(`ignoring upstreams: ${e?.message ?? e}`);
    return [];
  }
}

/** Header values may be "@/path" or contain "@/path" after a scheme ("Bearer @/path"): read from that file. */
function resolveHeaders(headers: Record<string, string> = {}) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = String(v).replace(/@(\/\S+)/, (_, file) => {
      try {
        return readFileSync(file, "utf8").trim();
      } catch {
        return "";
      }
    });
  }
  return out;
}

const LIST_TTL_MS = 30_000;

export class Upstream {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private cache: { at: number; tools: ToolDef[] } | null = null;

  constructor(public spec: UpstreamSpec) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const transport = new StreamableHTTPClientTransport(new URL(this.spec.url), { requestInit: { headers: resolveHeaders(this.spec.headers) } });
        const client = new Client({ name: "noheadless-gateway", version: VERSION });
        client.onclose = () => {
          if (this.client === client) this.client = null;
        };
        await client.connect(transport);
        this.client = client;
        return client;
      })().finally(() => (this.connecting = null));
    }
    return this.connecting;
  }

  private reset() {
    const c = this.client;
    this.client = null;
    c?.close().catch(() => {});
  }

  /** The upstream's tools, cached briefly; an unreachable upstream offers none (and is retried on the next list). */
  async tools(): Promise<ToolDef[]> {
    if (this.cache && Date.now() - this.cache.at < LIST_TTL_MS) return this.cache.tools;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const client = await this.connect();
        const tools: ToolDef[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: 15_000 });
          tools.push(...(page.tools as ToolDef[]));
          cursor = page.nextCursor;
        } while (cursor);
        this.cache = { at: Date.now(), tools };
        return tools;
      } catch (e: any) {
        this.reset();
        if (attempt) {
          console.error(`upstream ${this.spec.name}: ${e?.message ?? e}`);
          this.cache = { at: Date.now() - LIST_TTL_MS + 5_000, tools: [] };
        }
      }
    }
    return [];
  }

  async call(name: string, args: unknown, onprogress?: (p: { progress: number; total?: number; message?: string }) => void) {
    for (let attempt = 0; ; attempt++) {
      try {
        const client = await this.connect();
        return await client.callTool({ name, arguments: (args ?? {}) as Record<string, unknown> }, undefined, {
          timeout: 3_600_000,
          resetTimeoutOnProgress: true,
          ...(onprogress ? { onprogress } : {}),
        });
      } catch (e: any) {
        // A dropped connection (the upstream restarted) is retried once with a fresh session; tool errors are not.
        const transport = /fetch failed|ECONNRE|socket|session|404|terminated/i.test(String(e?.message ?? e));
        if (!transport || attempt) throw e;
        this.reset();
      }
    }
  }
}

export function createUpstreams(dataDir: string) {
  return loadUpstreamSpecs(dataDir).map((s) => new Upstream(s));
}

/** Extra server instructions describing the upstreams' tools. */
export function upstreamInstructions(upstreams: Upstream[]) {
  return upstreams.map((u) => u.spec.instructions).filter(Boolean).join(" ");
}

/**
 * Adds the upstreams' tools to an McpServer whose own tools are already registered: tools/list returns both, and a
 * call to an upstream tool is forwarded (with progress). The server's own tools win on a name clash.
 */
export function attachUpstreams(server: McpServer, upstreams: Upstream[]) {
  if (!upstreams.length) return;
  const handlers: Map<string, (req: any, extra: any) => Promise<any>> = (server.server as any)._requestHandlers;
  const ownList = handlers.get("tools/list");
  const ownCall = handlers.get("tools/call");
  if (!ownList || !ownCall) throw new Error("attachUpstreams: register the server's own tools first");
  const owners = new Map<string, Upstream>();
  const listAll = async (req: any, extra: any) => {
    const own = await ownList(req, extra);
    const taken = new Set<string>(own.tools.map((t: ToolDef) => t.name));
    const extraTools: ToolDef[] = [];
    owners.clear();
    for (const u of upstreams) {
      for (const t of await u.tools()) {
        if (taken.has(t.name)) continue;
        taken.add(t.name);
        owners.set(t.name, u);
        extraTools.push({ name: t.name, description: t.description, inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) });
      }
    }
    return { ...own, tools: [...own.tools, ...extraTools] };
  };
  handlers.set("tools/list", listAll);
  handlers.set("tools/call", async (req: any, extra: any) => {
    const name = req?.params?.name;
    let owner = owners.get(name);
    // A client that calls without listing first (or after an upstream came back) still reaches the tool.
    if (!owner && !(server as any)._registeredTools?.[name]) {
      await listAll({ method: "tools/list", params: {} }, extra).catch(() => {});
      owner = owners.get(name);
    }
    if (!owner) return ownCall(req, extra);
    const token = req?.params?._meta?.progressToken;
    const onprogress = token !== undefined ? (p: any) => void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, ...p } }).catch(() => {}) : undefined;
    try {
      return await owner.call(name, req.params.arguments, onprogress);
    } catch (e: any) {
      return { isError: true, content: [{ type: "text", text: `${owner.spec.name}: ${e?.message ?? e}` }] };
    }
  });
}
