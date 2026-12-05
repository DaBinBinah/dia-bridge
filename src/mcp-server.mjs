import crypto from "node:crypto"
import http from "node:http"
import { createRequire } from "node:module"
import readline from "node:readline"
import { deliveryOptions } from "./artifacts.mjs"
import { createDiaBridge, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./bridge.mjs"

export const MCP_PROTOCOL_VERSION = "2025-03-26"
export const STANDALONE_DEFAULT_TIMEOUT_MS = 120000
const { version } = createRequire(import.meta.url)("../package.json")

export const MCP_TOOL_DEFINITION = {
  name: "dia_ask",
  description:
    "Send a prompt to the Dia browser AI assistant via macOS Accessibility (AXValue) or Windows UI Automation (ValuePattern) and return its full reply from disk. Serial execution (one request at a time), macOS or Windows host required, typical latency 15-60s.",
  inputSchema: {
    type: "object",
    properties: {
      ...deliveryOptions,
      prompt: {
        type: "string",
        description: "The prompt to send to the Dia browser AI assistant.",
        minLength: 1,
      },
      timeoutMs: {
        type: "number",
        description: `Optional timeout in milliseconds (default ${STANDALONE_DEFAULT_TIMEOUT_MS}, range ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}).`,
        minimum: MIN_TIMEOUT_MS,
        maximum: MAX_TIMEOUT_MS,
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
}

export const MCP_STATUS_TOOL_DEFINITION = {
  name: "dia_status",
  description:
    "Read-only diagnostic check for Dia browser running state, macOS Accessibility / Windows UIA readiness, mutex busy state, and AgentServer contexts directory.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}

export const MCP_HISTORY_TOOL_DEFINITION = {
  name: "dia_get_chat_history",
  description:
    "Read recent Dia AI assistant replies directly from local AgentServer/contexts/*/logs/feedback.jsonl on disk (read-only, instant, no UI automation).",
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "number",
        description: "Maximum number of recent Dia answers to return (default 5, max 50).",
        minimum: 1,
        maximum: 50,
      },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}

export const MCP_TOOLS = [
  MCP_TOOL_DEFINITION,
  MCP_STATUS_TOOL_DEFINITION,
  MCP_HISTORY_TOOL_DEFINITION,
]

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result }
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message }
  if (data !== undefined) err.data = data
  return { jsonrpc: "2.0", id: id ?? null, error: err }
}

function verifyBearerToken(authHeader, expectedToken) {
  if (!expectedToken) return true
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return false
  }
  const provided = Buffer.from(authHeader.slice("Bearer ".length), "utf8")
  const expected = Buffer.from(expectedToken, "utf8")
  if (provided.length !== expected.length) return false
  return crypto.timingSafeEqual(provided, expected)
}

/**
 * Core MCP JSON-RPC 2.0 dispatcher shared by Streamable HTTP and stdio transports.
 */
export function createMcpDispatcher(options = {}) {
  const bridge =
    options.bridge ??
    createDiaBridge({
      contextsDir: options.contextsDir,
      defaultTimeoutMs: options.defaultTimeoutMs ?? STANDALONE_DEFAULT_TIMEOUT_MS,
      pollIntervalMs: options.pollIntervalMs,
      settleMs: options.settleMs,
      workFallbackSettleMs: options.workFallbackSettleMs,
      lockFilePath: options.lockFilePath,
    })

  const serverInfo = {
    name: options.name ?? "dia-bridge",
    version: options.version ?? version,
  }

  const inflight = new Map()

  async function handleMessage(msg, { signal } = {}) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return jsonRpcError(msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request")
    }

    const isNotification = msg.id === undefined || msg.id === null

    if (msg.method === "notifications/initialized") {
      return null
    }

    if (msg.method === "notifications/cancelled") {
      const targetId = msg.params?.requestId
      if (targetId !== undefined && inflight.has(targetId)) {
        inflight.get(targetId).abort(msg.params?.reason || "cancelled by MCP client")
      }
      return null
    }

    if (msg.method === "initialize") {
      const requestedVersion = msg.params?.protocolVersion
      const protocolVersion =
        typeof requestedVersion === "string" && requestedVersion.length > 0
          ? requestedVersion
          : MCP_PROTOCOL_VERSION
      return jsonRpcResult(msg.id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo,
      })
    }

    if (msg.method === "ping") {
      return jsonRpcResult(msg.id, {})
    }

    if (msg.method === "tools/list") {
      return jsonRpcResult(msg.id, {
        tools: MCP_TOOLS,
      })
    }

    if (msg.method === "tools/call") {
      const name = msg.params?.name
      const args = msg.params?.arguments ?? {}

      if (name !== "dia_ask" && name !== "dia_status" && name !== "dia_get_chat_history") {
        return jsonRpcError(msg.id, -32602, `Unknown tool: ${String(name)}`)
      }

      const controller = new AbortController()
      const onExternalAbort = () => controller.abort(signal?.reason || "client disconnected")
      if (signal) {
        if (signal.aborted) {
          controller.abort(signal.reason)
        } else {
          signal.addEventListener("abort", onExternalAbort, { once: true })
        }
      }

      if (!isNotification) {
        inflight.set(msg.id, controller)
      }

      try {
        let text
        if (name === "dia_ask") {
          const reply = await bridge.ask(args?.prompt, {
            timeoutMs: args?.timeoutMs,
            deliverArtifacts: args?.deliverArtifacts === true,
            waitOnly: args?.waitOnly === true,
            signal: controller.signal,
          })
          if (typeof reply !== "string") {
            return jsonRpcResult(msg.id, {
              structuredContent: reply,
              content: [{ type: "text", text: JSON.stringify(reply) }],
              isError: false,
            })
          }
          text = reply
        } else if (name === "dia_status") {
          const status = await bridge.getStatus({ signal: controller.signal })
          text = JSON.stringify(status, null, 2)
        } else {
          const history = await bridge.getHistory({ limit: args?.limit })
          text = JSON.stringify(history, null, 2)
        }
        return jsonRpcResult(msg.id, {
          content: [{ type: "text", text }],
          isError: false,
        })
      } catch (err) {
        const errorText = err instanceof Error ? err.message : String(err)
        return jsonRpcResult(msg.id, {
          content: [{ type: "text", text: errorText }],
          isError: true,
        })
      } finally {
        if (!isNotification) {
          inflight.delete(msg.id)
        }
        signal?.removeEventListener("abort", onExternalAbort)
      }
    }

    if (isNotification) {
      return null
    }

    return jsonRpcError(msg.id, -32601, `Method not found: ${msg.method}`)
  }

  return {
    bridge,
    handleMessage,
    getStatus() {
      return {
        ok: true,
        service: serverInfo.name,
        version: serverInfo.version,
        busy: bridge.mutex.isLocked,
        queueLength: bridge.mutex.queueLength,
      }
    },
  }
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    let total = 0
    const chunks = []
    req.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8")
        resolve(JSON.parse(raw))
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }))
      }
    })
    req.on("error", reject)
  })
}

/**
 * Starts a Streamable HTTP MCP server (default POST /mcp, GET /health).
 */
export async function startHttpMcpServer(options = {}) {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 3847
  const endpoint = options.endpoint ?? "/mcp"
  const token = options.token ?? ""
  const dispatcher = options.dispatcher ?? createMcpDispatcher(options)

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(dispatcher.getStatus()))
      return
    }

    if (url.pathname !== endpoint) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify({ error: "Not found", expectedEndpoint: endpoint }))
      return
    }

    if (!verifyBearerToken(req.headers.authorization, token)) {
      res.writeHead(401, {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": 'Bearer realm="dia-bridge-mcp"',
      })
      res.end(JSON.stringify({ error: "Unauthorized" }))
      return
    }

    if (req.method === "DELETE") {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method !== "POST") {
      res.writeHead(405, {
        "content-type": "application/json; charset=utf-8",
        allow: "POST, DELETE",
      })
      res.end(JSON.stringify({ error: "Method not allowed; use POST for MCP JSON-RPC" }))
      return
    }

    let payload
    try {
      payload = await readJsonBody(req)
    } catch (err) {
      const status = err?.statusCode || 400
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(jsonRpcError(null, -32700, err.message || "Parse error")))
      return
    }

    const reqAbort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) {
        reqAbort.abort("HTTP client disconnected")
      }
    }
    res.on("close", onClose)

    try {
      if (Array.isArray(payload)) {
        const responses = []
        for (const item of payload) {
          const out = await dispatcher.handleMessage(item, { signal: reqAbort.signal })
          if (out !== null) responses.push(out)
        }
        if (responses.length === 0) {
          res.writeHead(202)
          res.end()
        } else {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
          res.end(JSON.stringify(responses))
        }
        return
      }

      const response = await dispatcher.handleMessage(payload, { signal: reqAbort.signal })
      if (response === null) {
        res.writeHead(202)
        res.end()
        return
      }
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify(response))
      }
    } finally {
      res.off("close", onClose)
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address()
  const actualPort = typeof address === "object" && address ? address.port : port

  return {
    server,
    dispatcher,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}${endpoint}`,
    healthUrl: `http://${host}:${actualPort}/health`,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

/**
 * Starts a stdio MCP server (newline-delimited JSON-RPC on stdin/stdout).
 */
export function startStdioMcpServer(options = {}) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const dispatcher = options.dispatcher ?? createMcpDispatcher(options)

  const rl = readline.createInterface({ input, crlfDelay: Infinity })

  const writeLine = (obj) => {
    if (!output.destroyed && output.writable) {
      output.write(JSON.stringify(obj) + "\n")
    }
  }

  rl.on("line", (rawLine) => {
    const line = rawLine.trim()
    if (!line) return
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      writeLine(jsonRpcError(null, -32700, "Parse error"))
      return
    }

    dispatcher
      .handleMessage(parsed)
      .then((res) => {
        if (res !== null) writeLine(res)
      })
      .catch((err) => {
        writeLine(jsonRpcError(parsed?.id ?? null, -32603, err?.message || "Internal error"))
      })
  })

  return {
    dispatcher,
    close() {
      rl.close()
    },
  }
}
