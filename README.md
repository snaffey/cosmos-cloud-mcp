# cosmos-cloud-mcp

[![npm](https://img.shields.io/npm/v/cosmos-cloud-mcp)](https://www.npmjs.com/package/cosmos-cloud-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![cosmos-cloud-mcp MCP server](https://glama.ai/mcp/servers/snaffey/cosmos-cloud-mcp/badges/score.svg)](https://glama.ai/mcp/servers/snaffey/cosmos-cloud-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.snaffey%2Fcosmos--cloud--mcp-6E56CF)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.snaffey/cosmos-cloud-mcp)

An [MCP](https://modelcontextprotocol.io) server for [Cosmos Cloud](https://github.com/azukaar/Cosmos-Server) (Cosmos-Server). It lets Claude, or any other MCP client, look after your self-hosted server: list ServApps, read logs, restart or recreate containers, deploy compose stacks, manage reverse-proxy routes and call any endpoint of the Cosmos REST API.

It authenticates with a Cosmos **API token**, so your admin password is never involved and you can limit or revoke access at any time.

> 🇵🇹 [Português abaixo](#português)

## Features

| Tool | What it does |
|---|---|
| `cosmos_status` | Server status: version, HTTPS, Docker, warnings, available updates |
| `cosmos_list_servapps` | List containers (name, image, state, ports), with optional filter |
| `cosmos_get_servapp` | Full inspection of a container |
| `cosmos_get_logs` | Container logs, with text filter or errors only |
| `cosmos_manage_servapp` | `start`, `stop`, `restart`, `kill`, `remove`, `pause`, `unpause`, `recreate`, `update` |
| `cosmos_export_servapp` | Export a container as Cosmos compose JSON |
| `cosmos_create_service` | Create containers, networks and volumes from a Cosmos compose JSON |
| `cosmos_list_routes` | List reverse-proxy routes (URLs) |
| `cosmos_create_route` / `cosmos_update_route` / `cosmos_delete_route` | Manage routes |
| `cosmos_find_endpoints` | Search the Cosmos OpenAPI spec for endpoints and request bodies |
| `cosmos_api_request` | Raw request to any API endpoint (backups, users, volumes, cron, alerts, config…) |

Tools that delete or change configuration carry the MCP `destructiveHint`, so clients such as Claude ask for confirmation before running them.

## Try it on Glama

The server is listed on [Glama](https://glama.ai/mcp/servers/snaffey/cosmos-cloud-mcp). There you can:

- browse its tools and check its quality score
- test it online with the [MCP Inspector](https://glama.ai/mcp/inspector)

## Requirements

- Node.js 18 or newer
- A Cosmos-Server version with API tokens (**Settings → API Tokens**)

## Setup

There is nothing to install: MCP clients run the server with `npx cosmos-cloud-mcp`. You only need a token and a few lines of client configuration.

### 1. Create an API token in Cosmos

Open **Settings → API Tokens** and create a token. Pick permissions to match what you want the assistant to do:

| Use | Permissions |
|---|---|
| Read only | Admin Read, Resources Read, Configuration Read |
| Full control | Admin, Admin Read, Resources, Resources Read, Configuration, Configuration Read, Users, Users Read |

Add **Credentials Read** only if you want it to see environment variables that hold secrets. Copy the token (it starts with `cosmos_`); it is shown once.

### 2. Register the server

**Claude Code**

```bash
claude mcp add cosmos --scope user \
  -e COSMOS_URL=https://cosmos.example.com \
  -e COSMOS_TOKEN=cosmos_xxx \
  -- npx -y cosmos-cloud-mcp
```

**Claude Desktop and other clients** (`claude_desktop_config.json` or equivalent)

```json
{
  "mcpServers": {
    "cosmos": {
      "command": "npx",
      "args": ["-y", "cosmos-cloud-mcp"],
      "env": {
        "COSMOS_URL": "https://cosmos.example.com",
        "COSMOS_TOKEN": "cosmos_xxx"
      }
    }
  }
}
```

Restart the client, then try *"show me the status of my Cosmos server"* or *"why is my container unhealthy?"*.

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `COSMOS_URL` | yes | URL of your Cosmos panel, without `/cosmos` |
| `COSMOS_TOKEN` | yes | API token |
| `COSMOS_INSECURE_TLS` | no | `1` to accept self-signed certificates (local network only) |
| `COSMOS_OPENAPI_URL` | no | Where to download the Cosmos OpenAPI spec from (defaults to the official repository) |

## How it works

- Every request goes to `COSMOS_URL/cosmos/api/...` with `Authorization: Bearer <token>`.
- Container lists are summarised to keep responses small; pass `raw: true` for the full Docker objects.
- The OpenAPI spec used by `cosmos_find_endpoints` belongs to the Cosmos-Server project and is **not** bundled here. It is downloaded from the official repository on first use and cached locally for 7 days.
- Long operations (`update`, `recreate`, `cosmos_create_service`) wait up to 15 minutes and return the tail of the Cosmos log. If Cosmos rolls back a failed creation, the tool returns an error with that log.

## Security

- The token gives whoever holds it the permissions you granted. Most MCP clients store it in plain text in their config file.
- If a token leaks, revoke it in **Settings → API Tokens** and create a new one.
- Give the token only the permissions you need. Actions it is not allowed to perform return HTTP 403.

## Português

Servidor MCP para gerir um servidor [Cosmos Cloud](https://github.com/azukaar/Cosmos-Server) a partir do Claude ou de outro cliente MCP: ServApps, logs, rotas e toda a API REST, com um token de API.

1. No Cosmos, cria um token em **Settings → API Tokens** com as permissões que queres dar (ver a tabela acima).
2. Regista o servidor (não é preciso instalar nada, o `npx` trata disso):

```bash
claude mcp add cosmos --scope user -e COSMOS_URL=https://cosmos.exemplo.pt -e COSMOS_TOKEN=cosmos_xxx -- npx -y cosmos-cloud-mcp
```

As descrições das ferramentas estão em inglês, mas podes falar com o assistente em português.

## Running from source

```bash
git clone https://github.com/snaffey/cosmos-cloud-mcp.git
cd cosmos-cloud-mcp
npm install
```

Then use `node /path/to/cosmos-cloud-mcp/server.js` instead of `npx -y cosmos-cloud-mcp` in the client configuration.

## Disclaimer

This is an unofficial community project. It is not affiliated with or endorsed by Cosmos-Server or its author.

## License

[MIT](LICENSE)
