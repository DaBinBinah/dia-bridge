import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"

import { _internal } from "../index.mjs"

const { createDiaBridge, mcp } = _internal

async function makeTempDir(prefix = "dia-bridge-mcp-test-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

function createMockBridge(dir, { delayMs = 20, replyPrefix = "MCP_OK:" } = {}) {
  return createDiaBridge({
    contextsDir: dir,
    lockFilePath: path.join(dir, "mcp.lock"),
    pollIntervalMs: 20,
    settleMs: 30,
    deps: {
      checkEnv: async () => ({ running: true, trusted: true }),
      submitPrompt: async (prompt) => {
        setTimeout(async () => {
          const ctxDir = path.join(dir, `ctx-${Date.now()}-${Math.random()}`, "logs")
          await fs.mkdir(ctxDir, { recursive: true })
          await fs.writeFile(
            path.join(ctxDir, "feedback.jsonl"),
            JSON.stringify({ response: `${replyPrefix}${prompt}` }) + "\n",
            "utf8",
          )
        }, delayMs)
        return { ok: true }
      },
    },
  })
}

test("Streamable HTTP MCP server: initialize, tools/list, tools/call, health, and Bearer auth", async () => {
  const dir = await makeTempDir()
  const bridge = createMockBridge(dir)
  const server = await mcp.startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    token: "secret-token-123",
    bridge,
  })

  try {
    // 1. Health endpoint works without auth
    const healthRes = await fetch(server.healthUrl)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.ok, true)
    assert.equal(health.service, "dia-bridge")
    const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"))
    assert.equal(health.version, pkg.version)
    assert.equal(health.busy, false)

    // 2. Missing / wrong Bearer token returns 401
    const unauthRes = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
    assert.equal(unauthRes.status, 401)

    const authHeaders = {
      "content-type": "application/json",
      authorization: "Bearer secret-token-123",
    }

    // 3. initialize
    const initRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" } },
      }),
    })
    assert.equal(initRes.status, 200)
    const initBody = await initRes.json()
    assert.equal(initBody.result.serverInfo.name, "dia-bridge")
    assert.equal(initBody.result.serverInfo.version, pkg.version)
    assert.equal(initBody.result.protocolVersion, "2025-03-26")

    // 4. notifications/initialized -> 202
    const notifRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    })
    assert.equal(notifRes.status, 202)

    // 5. tools/list
    const listRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    })
    const listBody = await listRes.json()
    assert.deepEqual(
      listBody.result.tools.map((t) => t.name),
      ["dia_ask", "dia_status", "dia_get_chat_history"],
    )
    assert.equal(listBody.result.tools[1].annotations.readOnlyHint, true)
    assert.equal(listBody.result.tools[2].annotations.readOnlyHint, true)

    // 6. tools/call success
    const callRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "dia_ask", arguments: { prompt: "你好 Dia" } },
      }),
    })
    const callBody = await callRes.json()
    assert.equal(callBody.result.isError, false)
    assert.equal(callBody.result.content[0].text, "MCP_OK:你好 Dia")

    // 6b. dia_status and dia_get_chat_history
    const statusRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "dia_status", arguments: {} },
      }),
    })
    const statusBody = await statusRes.json()
    assert.equal(statusBody.result.isError, false)
    const parsedStatus = JSON.parse(statusBody.result.content[0].text)
    assert.equal(parsedStatus.ok, true)
    assert.equal(parsedStatus.busy, false)

    const histRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "dia_get_chat_history", arguments: { limit: 3 } },
      }),
    })
    const histBody = await histRes.json()
    assert.equal(histBody.result.isError, false)
    const parsedHist = JSON.parse(histBody.result.content[0].text)
    assert.equal(parsedHist.count, 1)
    assert.equal(parsedHist.items[0].answer, "MCP_OK:你好 Dia")

    // 7. tools/call validation error returned as isError: true
    const badArgRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "dia_ask", arguments: { prompt: "" } },
      }),
    })
    const badArgBody = await badArgRes.json()
    assert.equal(badArgBody.result.isError, true)
    assert.match(badArgBody.result.content[0].text, /non-empty string/i)

    // 8. Unknown tool returns JSON-RPC -32602 error
    const unknownRes = await fetch(server.url, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "nonexistent", arguments: {} },
      }),
    })
    const unknownBody = await unknownRes.json()
    assert.equal(unknownBody.error.code, -32602)
  } finally {
    await server.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Stdio MCP server handles tools/call and notifications/cancelled", async () => {
  const dir = await makeTempDir()
  const bridge = createDiaBridge({
    contextsDir: dir,
    lockFilePath: path.join(dir, "stdio.lock"),
    pollIntervalMs: 20,
    settleMs: 30,
    deps: {
      checkEnv: async () => ({ running: true, trusted: true }),
      submitPrompt: async () => ({ ok: true }),
    },
  })

  const input = new PassThrough()
  const output = new PassThrough()
  const lines = []
  output.setEncoding("utf8")
  output.on("data", (chunk) => {
    for (const line of chunk.split("\n")) {
      if (line.trim()) lines.push(JSON.parse(line))
    }
  })

  const stdioServer = mcp.startStdioMcpServer({ input, output, bridge })

  try {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }) + "\n")
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "dia_ask", arguments: { prompt: "slow query", timeoutMs: 5000 } },
      }) + "\n",
    )

    // Cancel request 11 while it is polling
    setTimeout(() => {
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 11, reason: "user hit escape" },
        }) + "\n",
      )
    }, 60)

    await new Promise((r) => setTimeout(r, 200))

    const pingResp = lines.find((m) => m.id === 10)
    assert.deepEqual(pingResp.result, {})

    const cancelResp = lines.find((m) => m.id === 11)
    assert.ok(cancelResp, "Cancelled call should return an MCP error response")
    assert.equal(cancelResp.result.isError, true)
    assert.match(cancelResp.result.content[0].text, /cancelled/i)
    assert.equal(bridge.mutex.isLocked, false)
  } finally {
    stdioServer.close()
    input.end()
    output.end()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
