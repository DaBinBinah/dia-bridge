import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import * as pluginModule from "../index.mjs"
import { DiaBridgePlugin, _internal } from "../index.mjs"

const { createDiaBridge, DiaMutex, ax, store, errors } = _internal

async function makeTempDir(prefix = "dia-bridge-test-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

test("Magpie plugin export contract: single exported plugin function and valid tool schema", async () => {
  const exportedFunctions = Object.entries(pluginModule).filter(
    ([, val]) => typeof val === "function",
  )
  assert.deepEqual(
    exportedFunctions.map(([name]) => name),
    ["DiaBridgePlugin"],
    "Entry file must only export the plugin function (no helper functions)",
  )

  const exportedServerObjects = Object.entries(pluginModule).filter(
    ([, val]) => val && typeof val === "object" && "server" in val,
  )
  assert.equal(exportedServerObjects.length, 0)

  const hooks = await DiaBridgePlugin({})
  assert.ok(hooks.tool)
  assert.ok(hooks.tool.dia_ask)
  assert.ok(hooks.tool.dia_status)
  assert.ok(hooks.tool.dia_get_chat_history)
  assert.equal(typeof hooks.tool.dia_ask.description, "string")
  assert.equal(typeof hooks.tool.dia_ask.execute, "function")
  assert.equal(hooks.tool.dia_ask.args.type, "object")
  assert.deepEqual(hooks.tool.dia_ask.args.required, ["prompt"])
  assert.equal(hooks.tool.dia_ask.args.properties.prompt.type, "string")
})

test("Environment checks: non-macOS, Dia not running, Accessibility denied", async () => {
  await assert.rejects(
    () => ax.checkDiaEnvironment({ platform: "linux" }),
    (err) => err instanceof errors.DiaPlatformError && err.code === "UNSUPPORTED_PLATFORM",
  )

  await assert.rejects(
    () =>
      ax.checkDiaEnvironment({
        platform: "darwin",
        execOsascript: async () => ({
          code: 0,
          stdout: JSON.stringify({ running: false, trusted: true }),
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaNotRunningError && err.code === "DIA_NOT_RUNNING",
  )

  await assert.rejects(
    () =>
      ax.checkDiaEnvironment({
        platform: "darwin",
        execOsascript: async () => ({
          code: 0,
          stdout: JSON.stringify({ running: true, trusted: false }),
          stderr: "",
        }),
      }),
    (err) =>
      err instanceof errors.DiaAccessibilityError &&
      err.code === "ACCESSIBILITY_DENIED" &&
      err.message.includes("Privacy & Security -> Accessibility"),
  )

  await assert.rejects(
    () =>
      ax.checkDiaEnvironment({
        platform: "darwin",
        execOsascript: async () => ({
          code: 1,
          stdout: "",
          stderr: "execution error: osascript is not allowed assistive access. (-25211)",
        }),
      }),
    (err) => err instanceof errors.DiaAccessibilityError && err.code === "ACCESSIBILITY_DENIED",
  )
})

test("extractAnswerFromFeedbackEntry handles multiple schemas and skips thinking blocks", () => {
  assert.equal(
    store.extractAnswerFromFeedbackEntry({ response: "BRIDGE_OK_12345" }),
    "BRIDGE_OK_12345",
  )

  assert.equal(
    store.extractAnswerFromFeedbackEntry({
      query: "say BRIDGE_OK",
      turns: [{ timestamp: "2026-11-30T11:25:00Z", text: "BRIDGE_OK", duration_ms: 1200 }],
      summary: { turns: 1 },
    }),
    "BRIDGE_OK",
  )

  assert.equal(
    store.extractAnswerFromFeedbackEntry({
      assistant_response: [
        { type: "thinking", thinking: "secret chain of thought" },
        { type: "text", text: "Hello " },
        { type: "text", text: "世界" },
      ],
    }),
    "Hello 世界",
  )

  assert.equal(
    store.extractAnswerFromFeedbackEntry({
      messages: [
        { role: "user", content: "say hi" },
        { role: "assistant", content: "old reply" },
        { role: "user", content: "say ok" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "pondering" },
            { type: "text", text: "OK" },
          ],
        },
      ],
    }),
    "OK",
  )

  assert.equal(
    store.extractAnswerFromFeedbackEntry({ role: "user", content: "only user text" }),
    null,
  )
})

test("Snapshot diffing ignores historical feedback.jsonl entries and reads only newly appended answer", async () => {
  const dir = await makeTempDir()
  try {
    const ctxDir = path.join(dir, "ctx-existing", "logs")
    await fs.mkdir(ctxDir, { recursive: true })
    const feedbackPath = path.join(ctxDir, "feedback.jsonl")
    await fs.writeFile(
      feedbackPath,
      JSON.stringify({ response: "HISTORICAL_OLD_ANSWER" }) + "\n",
      "utf8",
    )

    const snapshot = await store.captureSnapshot(dir)

    // Append partial line first, then complete line after 80ms
    setTimeout(async () => {
      await fs.appendFile(feedbackPath, '{"response":"NEW_', "utf8")
    }, 40)
    setTimeout(async () => {
      await fs.appendFile(feedbackPath, 'BRIDGE_OK_12345"}\n', "utf8")
    }, 100)

    const res = await store.pollForNewAnswer(dir, snapshot, {
      timeoutMs: 3000,
      pollIntervalMs: 30,
      settleMs: 60,
    })

    assert.equal(res.answer, "NEW_BRIDGE_OK_12345")
    assert.equal(res.contextId, "ctx-existing")
    assert.equal(res.source, "feedback.jsonl")
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Snapshot diffing detects a brand-new context UUID directory", async () => {
  const dir = await makeTempDir()
  try {
    const snapshot = await store.captureSnapshot(dir)

    setTimeout(async () => {
      const logsDir = path.join(dir, "ctx-brand-new", "logs")
      await fs.mkdir(logsDir, { recursive: true })
      await fs.writeFile(
        path.join(logsDir, "feedback.jsonl"),
        JSON.stringify({ answer: "来自新上下文的回答" }) + "\n",
        "utf8",
      )
    }, 60)

    const res = await store.pollForNewAnswer(dir, snapshot, {
      timeoutMs: 3000,
      pollIntervalMs: 30,
      settleMs: 50,
    })

    assert.equal(res.answer, "来自新上下文的回答")
    assert.equal(res.contextId, "ctx-brand-new")
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Falls back to newly written work/ file when feedback.jsonl has no new entry", async () => {
  const dir = await makeTempDir()
  try {
    const oldWork = path.join(dir, "ctx-1", "work")
    await fs.mkdir(oldWork, { recursive: true })
    await fs.writeFile(path.join(oldWork, "old.md"), "OLD_WORK_FILE", "utf8")

    const snapshot = await store.captureSnapshot(dir)

    setTimeout(async () => {
      await fs.writeFile(path.join(oldWork, "reply.md"), "NEW_WORK_ANSWER", "utf8")
    }, 50)

    const res = await store.pollForNewAnswer(dir, snapshot, {
      timeoutMs: 3000,
      pollIntervalMs: 30,
      settleMs: 40,
      workFallbackSettleMs: 100,
    })

    assert.equal(res.answer, "NEW_WORK_ANSWER")
    assert.equal(res.source, "work/reply.md")
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Single-request mutex serializes concurrent calls and supports aborting queued waiters", async () => {
  const dir = await makeTempDir()
  const lockFile = path.join(dir, "test.lock")
  try {
    const events = []
    let activeCount = 0
    let maxActive = 0

    const bridge = createDiaBridge({
      contextsDir: dir,
      lockFilePath: lockFile,
      pollIntervalMs: 20,
      settleMs: 30,
      deps: {
        checkEnv: async () => ({ running: true, trusted: true }),
        submitPrompt: async (prompt) => {
          activeCount += 1
          maxActive = Math.max(maxActive, activeCount)
          events.push(`start:${prompt}`)
          await new Promise((r) => setTimeout(r, 120))
          const ctxDir = path.join(dir, `ctx-${Date.now()}-${Math.random()}`, "logs")
          await fs.mkdir(ctxDir, { recursive: true })
          await fs.writeFile(
            path.join(ctxDir, "feedback.jsonl"),
            JSON.stringify({ response: `reply:${prompt}` }) + "\n",
            "utf8",
          )
          events.push(`submitted:${prompt}`)
          activeCount -= 1
          return { ok: true }
        },
      },
    })

    const abortController = new AbortController()

    const p1 = bridge.ask("first")
    const p2 = bridge.ask("aborted-second", { signal: abortController.signal })
    const p3 = bridge.ask("third")

    // Abort p2 while it is queued behind p1
    setTimeout(() => abortController.abort("user cancelled"), 30)

    const [r1, r2Result, r3] = await Promise.all([
      p1,
      p2.then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      ),
      p3,
    ])

    assert.equal(r1, "reply:first")
    assert.equal(r2Result.ok, false)
    assert.ok(r2Result.e instanceof errors.DiaAbortedError)
    assert.equal(r3, "reply:third")
    assert.equal(maxActive, 1, "Concurrent calls must never overlap")
    assert.deepEqual(events, ["start:first", "submitted:first", "start:third", "submitted:third"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Cross-process stale PID lockfile is recovered automatically", async () => {
  const dir = await makeTempDir()
  const lockFile = path.join(dir, "stale.lock")
  try {
    // Write a lockfile owned by a non-existent PID
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, acquiredAt: Date.now() }),
      "utf8",
    )

    const mutex = new DiaMutex({ lockFilePath: lockFile, filePollMs: 20 })
    const release = await mutex.acquire({ deadlineMs: Date.now() + 2000 })
    assert.equal(mutex.isLocked, true)
    await release()
    assert.equal(mutex.isLocked, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Timeout and AbortSignal release mutex cleanly", async () => {
  const dir = await makeTempDir()
  const lockFile = path.join(dir, "timeout.lock")
  try {
    const bridge = createDiaBridge({
      contextsDir: dir,
      lockFilePath: lockFile,
      pollIntervalMs: 20,
      settleMs: 30,
      deps: {
        checkEnv: async () => ({ running: true, trusted: true }),
        submitPrompt: async () => ({ ok: true }),
      },
    })

    // 1. Timeout when no answer arrives
    await assert.rejects(
      () => bridge.ask("never answers", { timeoutMs: 1000 }),
      (err) => err instanceof errors.DiaTimeoutError && err.code === "TIMEOUT",
    )
    assert.equal(bridge.mutex.isLocked, false)

    // 2. Abort mid-poll
    const ac = new AbortController()
    setTimeout(() => ac.abort("magpie 55s timeout"), 80)
    await assert.rejects(
      () => bridge.ask("will abort", { timeoutMs: 5000, signal: ac.signal }),
      (err) => err instanceof errors.DiaAbortedError && err.code === "ABORTED",
    )
    assert.equal(bridge.mutex.isLocked, false)

    // 3. Invalid prompt rejected before locking
    await assert.rejects(
      () => bridge.ask("   "),
      (err) => err instanceof errors.DiaValidationError && err.code === "INVALID_ARGUMENT",
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("Retrying identical prompt after timeout resumes polling without duplicate submit", async () => {
  const dir = await makeTempDir()
  const lockFile = path.join(dir, "dedup.lock")
  try {
    let submitCount = 0
    const bridge = createDiaBridge({
      contextsDir: dir,
      lockFilePath: lockFile,
      pollIntervalMs: 20,
      settleMs: 30,
      dedupWindowMs: 30000,
      deps: {
        checkEnv: async () => ({ running: true, trusted: true }),
        submitPrompt: async () => {
          submitCount += 1
          return { ok: true, method: "cg_return" }
        },
      },
    })

    // First call submits and times out before Dia writes the answer
    await assert.rejects(
      () => bridge.ask("draw a pelican on a bike", { timeoutMs: 1000 }),
      (err) => err instanceof errors.DiaTimeoutError && err.code === "TIMEOUT",
    )
    assert.equal(submitCount, 1)

    // Dia finishes writing the answer shortly after
    setTimeout(async () => {
      const ctxDir = path.join(dir, "ctx-pelican", "logs")
      await fs.mkdir(ctxDir, { recursive: true })
      await fs.writeFile(
        path.join(ctxDir, "feedback.jsonl"),
        JSON.stringify({ response: "<svg>pelican</svg>" }) + "\n",
        "utf8",
      )
    }, 60)

    // Second call with the same prompt must NOT call submitPrompt again
    const answer = await bridge.ask("  draw a pelican on a bike  ", { timeoutMs: 3000 })
    assert.equal(answer, "<svg>pelican</svg>")
    assert.equal(submitCount, 1, "Retry of identical prompt after timeout must not re-submit")

    // Once completed, a subsequent intentional repeat submits normally
    setTimeout(async () => {
      const ctxDir = path.join(dir, "ctx-pelican", "logs")
      await fs.appendFile(
        path.join(ctxDir, "feedback.jsonl"),
        JSON.stringify({ response: "<svg>pelican-v2</svg>" }) + "\n",
        "utf8",
      )
    }, 60)
    const answer2 = await bridge.ask("draw a pelican on a bike", { timeoutMs: 3000 })
    assert.equal(answer2, "<svg>pelican-v2</svg>")
    assert.equal(submitCount, 2)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
