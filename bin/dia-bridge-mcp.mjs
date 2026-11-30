#!/usr/bin/env node
import {
  STANDALONE_DEFAULT_TIMEOUT_MS,
  startHttpMcpServer,
  startStdioMcpServer,
} from "../src/mcp-server.mjs"

function parseArgs(argv) {
  const opts = {
    mode: "http",
    host: process.env.DIA_MCP_HOST || "127.0.0.1",
    port: Number(process.env.DIA_MCP_PORT || 3847),
    token: process.env.DIA_MCP_TOKEN || "",
    timeoutMs: Number(process.env.DIA_TIMEOUT_MS || STANDALONE_DEFAULT_TIMEOUT_MS),
    contextsDir: process.env.DIA_CONTEXTS_DIR || undefined,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--stdio") {
      opts.mode = "stdio"
    } else if (arg === "--http") {
      opts.mode = "http"
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i]
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i])
    } else if (arg === "--token" && argv[i + 1]) {
      opts.token = argv[++i]
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      opts.timeoutMs = Number(argv[++i])
    } else if (arg === "--contexts-dir" && argv[i + 1]) {
      opts.contextsDir = argv[++i]
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid port: ${opts.port}`)
  }
  return opts
}

function printHelp() {
  console.error(
    [
      "Usage: dia-bridge-mcp [options]",
      "",
      "Options:",
      "  --http                 Run Streamable HTTP MCP server (default)",
      "  --stdio                Run stdio MCP server (for local MCP clients)",
      "  --host <addr>          Bind address for HTTP mode (default: 127.0.0.1, env: DIA_MCP_HOST)",
      "  --port <port>          Port for HTTP mode (default: 3847, env: DIA_MCP_PORT)",
      "  --token <secret>       Optional Bearer token for HTTP auth (env: DIA_MCP_TOKEN)",
      "  --timeout-ms <ms>      Default Dia request timeout (default: 120000, env: DIA_TIMEOUT_MS)",
      "  --contexts-dir <path>  Override Dia AgentServer/contexts dir (env: DIA_CONTEXTS_DIR)",
      "  -h, --help             Show this help",
    ].join("\n"),
  )
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[dia-bridge-mcp] ${err.message}`)
    printHelp()
    process.exit(1)
  }

  if (opts.help) {
    printHelp()
    process.exit(0)
  }

  if (opts.mode === "stdio") {
    startStdioMcpServer({
      defaultTimeoutMs: opts.timeoutMs,
      contextsDir: opts.contextsDir,
    })
    console.error("[dia-bridge-mcp] stdio MCP server ready")
    return
  }

  const isLoopback =
    opts.host === "127.0.0.1" || opts.host === "localhost" || opts.host === "::1"
  if (!isLoopback && !opts.token) {
    console.error(
      `[dia-bridge-mcp] WARNING: binding to non-loopback host (${opts.host}) without --token / DIA_MCP_TOKEN.`,
    )
  }

  const instance = await startHttpMcpServer({
    host: opts.host,
    port: opts.port,
    token: opts.token,
    defaultTimeoutMs: opts.timeoutMs,
    contextsDir: opts.contextsDir,
  })

  console.error(`[dia-bridge-mcp] Streamable HTTP MCP listening on ${instance.url}`)
  console.error(`[dia-bridge-mcp] Health check: ${instance.healthUrl}`)

  const shutdown = async () => {
    await instance.close().catch(() => {})
    process.exit(0)
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}

main().catch((err) => {
  console.error(`[dia-bridge-mcp] fatal: ${err.message}`)
  process.exit(1)
})
