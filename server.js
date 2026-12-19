#!/usr/bin/env node
// MCP server for Cosmos Cloud (https://github.com/azukaar/Cosmos-Server).
// Talks to the Cosmos REST API with an API token (Bearer).
//
// Environment variables:
//   COSMOS_URL           URL of the Cosmos panel, e.g. https://cosmos.example.com
//   COSMOS_TOKEN         API token created in Settings → API Tokens (starts with cosmos_)
//   COSMOS_INSECURE_TLS  "1" to accept self-signed certificates (local network only)
//   COSMOS_OPENAPI_URL   (optional) where to download the Cosmos OpenAPI spec from

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const BASE_URL = (process.env.COSMOS_URL || "").trim().replace(/\/+$/, "");
const TOKEN = (process.env.COSMOS_TOKEN || "").trim();
const MAX_TEXT = 60_000;

if (process.env.COSMOS_INSECURE_TLS === "1") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  console.error("[cosmos-mcp] Warning: TLS verification disabled (COSMOS_INSECURE_TLS=1).");
}

// ---------- OpenAPI spec (for endpoint search) ----------
// The spec belongs to the Cosmos-Server project and is not shipped with this package:
// it is downloaded from the official repository and cached for 7 days.
const SPEC_URL =
  process.env.COSMOS_OPENAPI_URL ||
  "https://raw.githubusercontent.com/azukaar/Cosmos-Server/master/api-docs/openapi.json";
const SPEC_CACHE = join(here, "openapi.cache.json");
const SPEC_MAX_AGE = 7 * 24 * 3600 * 1000;

let spec = null;
async function getSpec() {
  if (spec) return spec;
  const cached = existsSync(SPEC_CACHE);
  if (cached && Date.now() - statSync(SPEC_CACHE).mtimeMs < SPEC_MAX_AGE) {
    spec = JSON.parse(readFileSync(SPEC_CACHE, "utf8"));
    return spec;
  }
  try {
    const res = await fetch(SPEC_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    spec = JSON.parse(text);
    try { writeFileSync(SPEC_CACHE, text, "utf8"); } catch { /* read-only folder */ }
  } catch (err) {
    if (!cached) throw new Error(`Could not download the OpenAPI spec from ${SPEC_URL}: ${err.message}`);
    spec = JSON.parse(readFileSync(SPEC_CACHE, "utf8")); // a stale cache beats nothing
  }
  return spec;
}

// ---------- HTTP client ----------
function normalizePath(path) {
  let p = path.trim();
  if (/^https?:\/\//i.test(p)) throw new Error("Pass only the path (e.g. /api/servapps), not a full URL.");
  if (!p.startsWith("/")) p = "/" + p;
  if (!p.startsWith("/cosmos/")) p = "/cosmos" + p;
  return p;
}

async function cosmos(method, path, { query, body, timeoutMs = 60_000 } = {}) {
  if (!BASE_URL) throw new Error("COSMOS_URL is not set.");
  if (!TOKEN) throw new Error("COSMOS_TOKEN is not set.");

  const url = new URL(BASE_URL + normalizePath(path));
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  const headers = { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" };
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const cause = err?.cause?.code || err?.cause?.message || err.message;
    throw new Error(`Could not connect to ${url.origin}: ${cause}`);
  }

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg = typeof data === "object" && data ? data.message || data.error || JSON.stringify(data) : text;
    const hint =
      res.status === 401 ? " (invalid or expired token)" :
      res.status === 403 ? " (the token lacks permission for this action)" : "";
    throw new Error(`Cosmos returned ${res.status}${hint}: ${String(msg).slice(0, 2000)}`);
  }
  return data;
}

// Regular Cosmos responses look like { status: "OK", data: ... }
const unwrap = (r) => (r && typeof r === "object" && "data" in r ? r.data : r);

function ok(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length > MAX_TEXT) {
    text = text.slice(0, MAX_TEXT) + `\n\n[… response truncated: ${text.length} characters in total]`;
  }
  return { content: [{ type: "text", text }] };
}

function fail(err) {
  return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
}

const run = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (err) {
    return fail(err);
  }
};

const cleanName = (n) => String(n).replace(/^\//, "");
const enc = (s) => encodeURIComponent(cleanName(s));

function summarizeContainer(c) {
  return {
    name: cleanName((c.Names && c.Names[0]) || c.Name || c.Id),
    image: c.Image,
    state: c.State,
    status: c.Status,
    ports: (c.Ports || []).map((p) => (p.PublicPort ? `${p.PublicPort}->${p.PrivatePort}/${p.Type}` : `${p.PrivatePort}/${p.Type}`)),
    autoUpdate: c.Labels?.["cosmos-auto-update"] === "true",
    networkSecured: c.Labels?.["cosmos-force-network-secured"] === "true",
    stack: c.Labels?.["cosmos-stack"] || c.Labels?.["com.docker.compose.project"] || undefined,
  };
}

// ---------- server ----------
const server = new McpServer({ name: "cosmos-cloud", version: "1.1.1" });

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DANGER = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

server.registerTool(
  "cosmos_status",
  {
    title: "Server status",
    description: "Overall status of the Cosmos server: version, HTTPS, database, Docker, warnings and available updates.",
    annotations: READ,
  },
  run(async () => unwrap(await cosmos("GET", "/api/status")))
);

server.registerTool(
  "cosmos_list_servapps",
  {
    title: "List ServApps",
    description: "List containers (ServApps) with name, image, state and ports. Use 'filter' to search by name or image and 'raw' to get the full Docker objects.",
    inputSchema: {
      filter: z.string().optional().describe("Text to look for in the name or image"),
      raw: z.boolean().optional().describe("Return the full data instead of the summary"),
    },
    annotations: READ,
  },
  run(async ({ filter, raw }) => {
    let list = unwrap(await cosmos("GET", "/api/servapps")) || [];
    if (filter) {
      const f = filter.toLowerCase();
      list = list.filter((c) => JSON.stringify([c.Names, c.Image]).toLowerCase().includes(f));
    }
    return raw ? list : list.map(summarizeContainer);
  })
);

server.registerTool(
  "cosmos_get_servapp",
  {
    title: "ServApp details",
    description: "Full inspection of a container (configuration, environment, volumes, networks, labels, state and health checks).",
    inputSchema: { name: z.string().describe("Container name or ID") },
    annotations: READ,
  },
  run(async ({ name }) => unwrap(await cosmos("GET", `/api/servapps/${enc(name)}/`)))
);

server.registerTool(
  "cosmos_get_logs",
  {
    title: "ServApp logs",
    description: "Read a container's logs. Can filter by text or show errors only.",
    inputSchema: {
      name: z.string().describe("Container name or ID"),
      limit: z.number().int().min(50).max(5000).optional().describe("Number of lines (minimum 50, default 150)"),
      search: z.string().optional().describe("Only lines containing this text"),
      errorOnly: z.boolean().optional().describe("Only error lines"),
    },
    annotations: READ,
  },
  run(async ({ name, limit = 150, search, errorOnly }) => {
    const data = unwrap(
      await cosmos("GET", `/api/servapps/${enc(name)}/logs`, {
        query: { search: search || "", limit, lastReceivedLogs: "", errorOnly: errorOnly ? "true" : "" },
      })
    );
    if (Array.isArray(data)) {
      return data.map((l) => (typeof l === "string" ? l : l.output ?? JSON.stringify(l))).join("\n");
    }
    return data;
  })
);

server.registerTool(
  "cosmos_manage_servapp",
  {
    title: "Manage a ServApp",
    description:
      "Run an action on a container: start, stop, restart, pause, unpause, recreate, update (pulls the new image and recreates), kill or remove. 'remove' deletes the container and only works once it is stopped; named volumes are kept.",
    inputSchema: {
      name: z.string().describe("Container name or ID"),
      action: z.enum(["start", "stop", "restart", "kill", "remove", "pause", "unpause", "recreate", "update"]),
    },
    annotations: DANGER,
  },
  run(async ({ name, action }) => {
    const slow = action === "update" || action === "recreate";
    const r = await cosmos("GET", `/api/servapps/${enc(name)}/manage/${action}`, { timeoutMs: slow ? 15 * 60_000 : 120_000 });
    return typeof r === "string" ? r.trim().split("\n").slice(-40).join("\n") : unwrap(r) ?? r;
  })
);

server.registerTool(
  "cosmos_export_servapp",
  {
    title: "Export ServApp as compose",
    description: "Export a container's configuration as Cosmos compose JSON (useful to copy it, or to change it and create it again).",
    inputSchema: { name: z.string().describe("Container name or ID") },
    annotations: READ,
  },
  run(async ({ name }) => unwrap(await cosmos("GET", `/api/servapps/${enc(name)}/export`)))
);

server.registerTool(
  "cosmos_create_service",
  {
    title: "Create service (compose)",
    description:
      "Create containers, networks and volumes from a Cosmos compose JSON: { services: {...}, networks: {...}, volumes: {...} }. Declare every network a service joins under top-level 'networks'; existing ones are reused. If anything fails, Cosmos rolls the changes back. Returns the creation log.",
    inputSchema: {
      compose: z.record(z.any()).describe("Compose object with 'services' and, when needed, 'networks' and 'volumes'"),
    },
    annotations: WRITE,
  },
  run(async ({ compose }) => {
    const r = await cosmos("POST", "/api/docker-service", { body: compose, timeoutMs: 15 * 60_000 });
    const log = typeof r === "string" ? r : JSON.stringify(r, null, 2);
    const failed = /\[OPERATION FAILED\]|\[ERROR\]/.test(log);
    const tail = log.trim().split("\n").slice(-60).join("\n");
    if (failed) throw new Error(`Creation failed and was rolled back:\n${tail}`);
    return tail;
  })
);

server.registerTool(
  "cosmos_list_routes",
  {
    title: "List routes (URLs)",
    description: "List the Cosmos reverse-proxy routes (domain, target, authentication, mode).",
    inputSchema: { filter: z.string().optional().describe("Text to look for in the route name, host or target") },
    annotations: READ,
  },
  run(async ({ filter }) => {
    let routes = unwrap(await cosmos("GET", "/api/routes")) || [];
    if (filter && Array.isArray(routes)) {
      const f = filter.toLowerCase();
      routes = routes.filter((r) =>
        JSON.stringify([r.Name ?? r.name, r.Host ?? r.host, r.Target ?? r.target]).toLowerCase().includes(f)
      );
    }
    return routes;
  })
);

const routeSchema = z
  .object({
    name: z.string(),
    target: z.string().describe("Target, e.g. http://my-container:8080"),
    mode: z.string().optional().describe("SERVAPP, PROXY, STATIC, SPA or REDIRECT"),
    host: z.string().optional().describe("Domain, e.g. app.example.com"),
    useHost: z.boolean().optional(),
    pathPrefix: z.string().optional(),
    usePathPrefix: z.boolean().optional(),
    authEnabled: z.boolean().optional(),
  })
  .passthrough();

server.registerTool(
  "cosmos_create_route",
  {
    title: "Create route (URL)",
    description:
      "Create a reverse-proxy route. For a ServApp: mode 'SERVAPP', target 'http://<container>:<port>', host set to the domain and useHost true. Accepts any field of utils.ProxyRouteConfig.",
    inputSchema: { route: routeSchema },
    annotations: WRITE,
  },
  run(async ({ route }) => unwrap(await cosmos("POST", "/api/routes", { body: route })) ?? "Route created.")
);

server.registerTool(
  "cosmos_update_route",
  {
    title: "Update route (URL)",
    description: "Replace the configuration of an existing route. Read it first with cosmos_list_routes and send the full, changed object.",
    inputSchema: {
      name: z.string().describe("Current route name"),
      route: routeSchema,
    },
    annotations: DANGER,
  },
  run(async ({ name, route }) => unwrap(await cosmos("PUT", `/api/routes/${encodeURIComponent(name)}`, { body: route })) ?? "Route updated.")
);

server.registerTool(
  "cosmos_delete_route",
  {
    title: "Delete route (URL)",
    description: "Delete a reverse-proxy route.",
    inputSchema: { name: z.string().describe("Route name") },
    annotations: DANGER,
  },
  run(async ({ name }) => unwrap(await cosmos("DELETE", `/api/routes/${encodeURIComponent(name)}`)) ?? "Route deleted.")
);

server.registerTool(
  "cosmos_find_endpoints",
  {
    title: "Search API endpoints",
    description:
      "Search the Cosmos OpenAPI spec (about 200 endpoints: backups, users, volumes, networks, cron, alerts, configuration, Constellation, etc.). Returns method, path, summary and parameters. Use it before cosmos_api_request.",
    inputSchema: {
      query: z.string().describe("Words to look for in the path, summary, description or tag (e.g. 'backup', 'volume', 'users')"),
      details: z.boolean().optional().describe("Include the request body schema"),
    },
    annotations: READ,
  },
  run(async ({ query, details }) => {
    const s = await getSpec();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const [path, ops] of Object.entries(s.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        const hay = [path, op.summary, op.description, ...(op.tags || [])].join(" ").toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
        const item = {
          method: method.toUpperCase(),
          path,
          summary: op.summary,
          params: (op.parameters || []).map((p) => `${p.name} (${p.in}${p.required ? ", required" : ""})`),
        };
        if (op.description && op.description !== op.summary) item.description = op.description;
        if (details && op.requestBody) {
          const ref = op.requestBody.content?.["application/json"]?.schema?.$ref;
          item.body = ref ? { schema: ref.split("/").pop(), definition: s.components.schemas[ref.split("/").pop()] } : op.requestBody;
        }
        out.push(item);
      }
    }
    return out.length ? out.slice(0, 60) : "No endpoint found. Try other words.";
  })
);

server.registerTool(
  "cosmos_api_request",
  {
    title: "Raw Cosmos API request",
    description:
      "Send any request to the Cosmos API. 'path' is relative, e.g. /api/volumes or /api/backups (the /cosmos prefix is added). Use cosmos_find_endpoints to discover paths and bodies.",
    inputSchema: {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string(),
      query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      body: z.any().optional().describe("JSON request body"),
      timeoutSeconds: z.number().int().min(5).max(1800).optional(),
    },
    annotations: DANGER,
  },
  run(async ({ method, path, query, body, timeoutSeconds }) =>
    cosmos(method, path, { query, body, timeoutMs: (timeoutSeconds || 60) * 1000 })
  )
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[cosmos-mcp] Ready. Cosmos: ${BASE_URL || "(COSMOS_URL missing)"}`);
