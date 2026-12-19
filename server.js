#!/usr/bin/env node
// Servidor MCP para o Cosmos Cloud (https://github.com/azukaar/Cosmos-Server).
// Fala com a API REST do Cosmos usando um token de API (Bearer).
//
// Variáveis de ambiente:
//   COSMOS_URL           endereço do painel, ex.: https://cosmos.exemplo.pt
//   COSMOS_TOKEN         token de API criado em Settings → API Tokens (começa por cosmos_)
//   COSMOS_INSECURE_TLS  "1" para aceitar certificados auto-assinados (só em rede local)
//   COSMOS_OPENAPI_URL   (opcional) de onde descarregar a especificação OpenAPI do Cosmos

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
  console.error("[cosmos-mcp] Aviso: verificação TLS desligada (COSMOS_INSECURE_TLS=1).");
}

// ---------- especificação OpenAPI (para pesquisar endpoints) ----------
// A especificação pertence ao projeto Cosmos-Server e não vem com este pacote:
// é descarregada do repositório oficial e guardada em cache durante 7 dias.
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
    try { writeFileSync(SPEC_CACHE, text, "utf8"); } catch { /* pasta só de leitura */ }
  } catch (err) {
    if (!cached) throw new Error(`Não consegui descarregar a especificação OpenAPI de ${SPEC_URL}: ${err.message}`);
    spec = JSON.parse(readFileSync(SPEC_CACHE, "utf8")); // cache antiga é melhor que nada
  }
  return spec;
}

// ---------- cliente HTTP ----------
function normalizePath(path) {
  let p = path.trim();
  if (/^https?:\/\//i.test(p)) throw new Error("Indica só o caminho (ex.: /api/servapps), não um URL completo.");
  if (!p.startsWith("/")) p = "/" + p;
  if (!p.startsWith("/cosmos/")) p = "/cosmos" + p;
  return p;
}

async function cosmos(method, path, { query, body, timeoutMs = 60_000 } = {}) {
  if (!BASE_URL) throw new Error("COSMOS_URL não está definido.");
  if (!TOKEN) throw new Error("COSMOS_TOKEN não está definido.");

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
    throw new Error(`Não consegui ligar a ${url.origin}: ${cause}`);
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
      res.status === 401 ? " (token inválido ou expirado)" :
      res.status === 403 ? " (o token não tem permissão para esta ação)" : "";
    throw new Error(`Cosmos respondeu ${res.status}${hint}: ${String(msg).slice(0, 2000)}`);
  }
  return data;
}

// Respostas normais do Cosmos vêm como { status: "OK", data: ... }
const unwrap = (r) => (r && typeof r === "object" && "data" in r ? r.data : r);

function ok(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length > MAX_TEXT) {
    text = text.slice(0, MAX_TEXT) + `\n\n[… resposta cortada: ${text.length} caracteres no total]`;
  }
  return { content: [{ type: "text", text }] };
}

function fail(err) {
  return { content: [{ type: "text", text: `Erro: ${err.message}` }], isError: true };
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

// ---------- servidor ----------
const server = new McpServer({ name: "cosmos-cloud", version: "1.0.0" });

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DANGER = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

server.registerTool(
  "cosmos_status",
  {
    title: "Estado do servidor",
    description: "Estado geral do servidor Cosmos: versão, HTTPS, base de dados, Docker, avisos e atualizações disponíveis.",
    annotations: READ,
  },
  run(async () => unwrap(await cosmos("GET", "/api/status")))
);

server.registerTool(
  "cosmos_list_servapps",
  {
    title: "Listar ServApps",
    description: "Lista os contentores (ServApps) com nome, imagem, estado e portas. Usa 'filter' para procurar por nome ou imagem e 'raw' para receber o objeto Docker completo.",
    inputSchema: {
      filter: z.string().optional().describe("Texto a procurar no nome ou na imagem"),
      raw: z.boolean().optional().describe("Devolver os dados completos em vez do resumo"),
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
    title: "Detalhes de um ServApp",
    description: "Devolve a inspeção completa de um contentor (configuração, variáveis, volumes, redes, labels, estado).",
    inputSchema: { name: z.string().describe("Nome ou ID do contentor") },
    annotations: READ,
  },
  run(async ({ name }) => unwrap(await cosmos("GET", `/api/servapps/${enc(name)}/`)))
);

server.registerTool(
  "cosmos_get_logs",
  {
    title: "Logs de um ServApp",
    description: "Lê os logs de um contentor. Pode filtrar por texto ou mostrar só erros.",
    inputSchema: {
      name: z.string().describe("Nome ou ID do contentor"),
      limit: z.number().int().min(50).max(5000).optional().describe("Número de linhas (mínimo 50, por omissão 150)"),
      search: z.string().optional().describe("Só linhas que contenham este texto"),
      errorOnly: z.boolean().optional().describe("Só linhas de erro"),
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
    title: "Gerir um ServApp",
    description:
      "Executa uma ação num contentor: start, stop, restart, pause, unpause, recreate, update (puxa a imagem nova e recria), kill ou remove. 'remove' apaga o contentor; os volumes nomeados ficam.",
    inputSchema: {
      name: z.string().describe("Nome ou ID do contentor"),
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
    title: "Exportar ServApp como compose",
    description: "Exporta a configuração de um contentor no formato compose JSON do Cosmos (útil para copiar ou alterar e voltar a criar).",
    inputSchema: { name: z.string().describe("Nome ou ID do contentor") },
    annotations: READ,
  },
  run(async ({ name }) => unwrap(await cosmos("GET", `/api/servapps/${enc(name)}/export`)))
);

server.registerTool(
  "cosmos_create_service",
  {
    title: "Criar serviço (compose)",
    description:
      "Cria contentores, redes e volumes a partir de um compose no formato JSON do Cosmos: { services: {...}, networks: {...}, volumes: {...} }. Se algo falhar, o Cosmos desfaz as alterações. Devolve o registo da criação.",
    inputSchema: {
      compose: z.record(z.any()).describe("Objeto compose com 'services' e, se preciso, 'networks' e 'volumes'"),
    },
    annotations: WRITE,
  },
  run(async ({ compose }) => {
    const r = await cosmos("POST", "/api/docker-service", { body: compose, timeoutMs: 15 * 60_000 });
    const log = typeof r === "string" ? r : JSON.stringify(r, null, 2);
    const failed = /\[OPERATION FAILED\]|\[ERROR\]/.test(log);
    const tail = log.trim().split("\n").slice(-60).join("\n");
    if (failed) throw new Error(`A criação falhou e foi revertida:\n${tail}`);
    return tail;
  })
);

server.registerTool(
  "cosmos_list_routes",
  {
    title: "Listar rotas (URLs)",
    description: "Lista as rotas do reverse proxy do Cosmos (domínio, destino, autenticação, modo).",
    inputSchema: { filter: z.string().optional().describe("Texto a procurar no nome, host ou destino") },
    annotations: READ,
  },
  run(async ({ filter }) => {
    let routes = unwrap(await cosmos("GET", "/api/routes")) || [];
    if (filter && Array.isArray(routes)) {
      const f = filter.toLowerCase();
      routes = routes.filter((r) => JSON.stringify([r.name, r.host, r.target]).toLowerCase().includes(f));
    }
    return routes;
  })
);

const routeSchema = z
  .object({
    name: z.string(),
    target: z.string().describe("Destino, ex.: http://TvVoo:5000"),
    mode: z.string().optional().describe("SERVAPP, PROXY, STATIC, SPA ou REDIRECT"),
    host: z.string().optional().describe("Domínio, ex.: tvvoo.exemplo.pt"),
    useHost: z.boolean().optional(),
    pathPrefix: z.string().optional(),
    usePathPrefix: z.boolean().optional(),
    authEnabled: z.boolean().optional(),
  })
  .passthrough();

server.registerTool(
  "cosmos_create_route",
  {
    title: "Criar rota (URL)",
    description:
      "Cria uma rota no reverse proxy. Para um ServApp: mode 'SERVAPP', target 'http://<contentor>:<porta>', host com o domínio e useHost true. Aceita qualquer campo de utils.ProxyRouteConfig.",
    inputSchema: { route: routeSchema },
    annotations: WRITE,
  },
  run(async ({ route }) => unwrap(await cosmos("POST", "/api/routes", { body: route })) ?? "Rota criada.")
);

server.registerTool(
  "cosmos_update_route",
  {
    title: "Alterar rota (URL)",
    description: "Substitui a configuração de uma rota existente. Lê-a primeiro com cosmos_list_routes e envia o objeto completo alterado.",
    inputSchema: {
      name: z.string().describe("Nome atual da rota"),
      route: routeSchema,
    },
    annotations: DANGER,
  },
  run(async ({ name, route }) => unwrap(await cosmos("PUT", `/api/routes/${encodeURIComponent(name)}`, { body: route })) ?? "Rota alterada.")
);

server.registerTool(
  "cosmos_delete_route",
  {
    title: "Apagar rota (URL)",
    description: "Apaga uma rota do reverse proxy.",
    inputSchema: { name: z.string().describe("Nome da rota") },
    annotations: DANGER,
  },
  run(async ({ name }) => unwrap(await cosmos("DELETE", `/api/routes/${encodeURIComponent(name)}`)) ?? "Rota apagada.")
);

server.registerTool(
  "cosmos_find_endpoints",
  {
    title: "Procurar endpoints da API",
    description:
      "Pesquisa a especificação OpenAPI do Cosmos (cerca de 200 endpoints: backups, utilizadores, volumes, redes, cron, alertas, configuração, Constellation, etc.). Devolve método, caminho, resumo e parâmetros. Usa antes de cosmos_api_request.",
    inputSchema: {
      query: z.string().describe("Palavras a procurar no caminho, resumo, descrição ou etiqueta (ex.: 'backup', 'volume', 'users')"),
      details: z.boolean().optional().describe("Incluir esquema do corpo do pedido"),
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
          params: (op.parameters || []).map((p) => `${p.name} (${p.in}${p.required ? ", obrigatório" : ""})`),
        };
        if (op.description && op.description !== op.summary) item.description = op.description;
        if (details && op.requestBody) {
          const ref = op.requestBody.content?.["application/json"]?.schema?.$ref;
          item.body = ref ? { schema: ref.split("/").pop(), definition: s.components.schemas[ref.split("/").pop()] } : op.requestBody;
        }
        out.push(item);
      }
    }
    return out.length ? out.slice(0, 60) : "Nenhum endpoint encontrado. Tenta outras palavras.";
  })
);

server.registerTool(
  "cosmos_api_request",
  {
    title: "Pedido livre à API do Cosmos",
    description:
      "Faz qualquer pedido à API do Cosmos. 'path' é relativo, ex.: /api/volumes ou /api/backups (o prefixo /cosmos é acrescentado). Usa cosmos_find_endpoints para descobrir caminhos e corpos.",
    inputSchema: {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string(),
      query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      body: z.any().optional().describe("Corpo JSON do pedido"),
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
console.error(`[cosmos-mcp] Pronto. Cosmos: ${BASE_URL || "(COSMOS_URL em falta)"}`);
