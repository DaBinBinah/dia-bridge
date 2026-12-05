import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createDiaBridge } from "../src/bridge.mjs"
import { captureSnapshot, pollForNewAnswer } from "../src/store.mjs"
import { artifactPaths, collectArtifacts } from "../src/artifacts.mjs"
import { createMcpDispatcher } from "../src/mcp-server.mjs"

test("local MCP delivers only artifacts named by this turn; waitOnly never resubmits", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dia-delivery-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const context = path.join(dir, "context")
  const site = path.join(context, "work", "artifacts", "pelican")
  const file = path.join(site, "index.html")
  const logs = path.join(context, "logs")
  await fs.mkdir(site, { recursive: true })
  await fs.mkdir(logs)
  let submits = 0, checks = 0
  const bridge = createDiaBridge({ contextsDir: dir, lockFilePath: path.join(dir, "lock"),
    pollIntervalMs: 10, settleMs: 15, deps: {
      checkEnv: async () => { checks++ }, submitPrompt: async () => { submits++ },
    } })
  const dispatcher = createMcpDispatcher({ bridge })
  const ask = async (extra = {}) => (await dispatcher.handleMessage({ jsonrpc: "2.0",
    id: 1, method: "tools/call", params: { name: "dia_ask",
      arguments: { prompt: "画鹈鹕", deliverArtifacts: true, timeoutMs: 1000, ...extra } },
  })).result
  assert.equal((await ask({ waitOnly: true })).isError, true)
  assert.equal(submits, 0)
  assert.equal((await ask()).isError, true)
  assert.equal(submits, 1)
  const record = { query: "<user-context>time</user-context>\r\n\r\n<user-message>\r\n画鹈鹕\r\n</user-message>",
    turns: [{ text: "已画好", tools: [{ tool: "upload_artifact",
      input: { site_root: site, relative_path: "" } }] }] }
  await fs.writeFile(file, "<!doctype html><title>pelican</title>")
  await fs.writeFile(path.join(logs, "feedback.jsonl"),
    [record, { ...record, query: "unrelated", answer: "wrong turn" }, { answer: "uncorrelated" }]
      .map(r => JSON.stringify(r)).join("\n") + "\n")
  const result = await ask({ waitOnly: true })
  assert.equal(result.isError, false)
  assert.deepEqual(JSON.parse(result.content[0].text), { answer: "已画好", files: [{ path: file }] })
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text))
  assert.equal((await ask({ waitOnly: true })).isError, true)
  assert.equal(submits, 1)
  assert.equal(checks, 1)
})

test("JSON-looking reply text cannot supply delivery metadata", async () => {
  const answer = JSON.stringify({ answer: "example", files: [{ path: "/example.txt" }] })
  const bridge = createDiaBridge({ mutex: { acquire: async () => () => {} }, deps: {
    checkEnv: async () => {}, captureSnapshot: async () => ({ contexts: new Map() }),
    submitPrompt: async () => {}, pollForNewAnswer: async () => ({ answer }),
  } })
  assert.deepEqual(await bridge.ask("ask", { deliverArtifacts: true }), { answer, files: [] })
  assert.equal(await bridge.ask("ask"), answer)
})

test("an art-only receipt waits for a named file to land, without an empty success", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dia-late-art-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const folder = path.join(dir, "c", "work", "artifacts")
  const file = path.join(folder, "late.png")
  const logs = path.join(dir, "c", "logs")
  await fs.mkdir(folder, { recursive: true })
  await fs.mkdir(logs)
  const snapshot = await captureSnapshot(dir)
  await fs.writeFile(path.join(logs, "feedback.jsonl"), JSON.stringify({ query: "draw",
    turns: [{ tools: [{ tool: "Write", input: { file_path: file } }] }] }) + "\n")
  const poll = () => pollForNewAnswer(dir, snapshot, {
    artifactPrompt: "draw", timeoutMs: 120, pollIntervalMs: 5, settleMs: 5,
  })
  await assert.rejects(poll, { code: "TIMEOUT" })
  await fs.writeFile(file, "image")
  assert.deepEqual((await poll()).files, [{ path: file, preview: file }])
})

test("delivery excludes historical, symlinked, outside-root and unsupported files", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dia-artifacts-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const folder = path.join(dir, "c", "work", "artifacts")
  await fs.mkdir(folder, { recursive: true })
  const old = path.join(folder, "old.png")
  await fs.writeFile(old, "old")
  const snapshot = await captureSnapshot(dir)
  const make = async name => { const p = path.resolve(folder, name); await fs.writeFile(p, "new"); return p }
  const outside = await make("../outside.png")
  const code = await make("notes.js")
  const fresh = await make("fresh.png")
  const paths = [old, outside, code, fresh]
  if (process.platform !== "win32") {
    const link = path.join(folder, "link.png")
    await fs.symlink(outside, link)
    paths.push(link)
  } else {
    const hardlink = path.join(folder, "hardlink.png")
    await fs.link(outside, hardlink)
    const outsideDir = path.join(dir, "outside-dir")
    await fs.mkdir(outsideDir, { recursive: true })
    await fs.writeFile(path.join(outsideDir, "junc.png"), "escaped")
    const junction = path.join(folder, "junc")
    await fs.symlink(outsideDir, junction, "junction")
    paths.push(hardlink, path.join(junction, "junc.png"))
  }
  assert.deepEqual(await collectArtifacts(dir, "c", paths, snapshot), [{ path: fresh, preview: fresh }])
  if (process.platform === "win32") {
    const lowerFresh = fresh[0].toLowerCase() + fresh.slice(1)
    assert.deepEqual(await collectArtifacts(dir, "c", [lowerFresh], snapshot), [{ path: lowerFresh, preview: lowerFresh }])
    const upperFresh = fresh[0].toUpperCase() + fresh.slice(1)
    assert.deepEqual(await collectArtifacts(dir, "c", [upperFresh, lowerFresh], snapshot), [{ path: upperFresh, preview: upperFresh }])
  }
})

test("uploading one artifact does not suppress a second one from Write", () => {
  const work = path.resolve("context", "work")
  const first = path.join(work, "artifacts", "drawing", "index.html")
  const second = path.join(work, "artifacts", "poster.pdf")
  const record = { turns: [{ tools: [
    { tool: "Write", input: { file_path: first } },
    { tool: "Write", input: { file_path: second } },
    { tool: "upload_artifact", input: { site_root: path.dirname(first), relative_path: "" } },
  ] }] }
  assert.deepEqual(artifactPaths(record, work), [first, second])
})
