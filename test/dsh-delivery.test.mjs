import assert from "node:assert/strict"
import test from "node:test"
import { register } from "../src/dsh-delivery.mjs"

function fixture(ask, { visible = true, denied = false, programOnly = false } = {}) {
  const tools = new Map()
  const calls = []
  const session = { agent: {}, toolSet: {}, signal: new AbortController().signal }
  register({ tools: {
    register: tool => tools.set(tool.name, tool),
    executable: (name, agent, set) => visible && name === "present" && agent === session.agent && set === session.toolSet,
    selectExecutor: () => ({ describe: () => ({ schemas: [{ name: programOnly ? "run_code" : "present" }] }) }),
    execute: async batch => {
      for (const key of ["agent", "signal", "toolSet"]) assert.equal(batch[key], session[key])
      calls.push(...batch.calls)
      return { results: [{ result: { isError: denied } }] }
    },
  } }, { ask })
  return { run: () => tools.get("dia_ask_and_present").execute({ prompt: "same prompt" }, session), calls }
}

test("DSH presents only verified originals and renders previews after read-only resume", async () => {
  const attempts = []
  const f = fixture(async (prompt, opts) => {
    attempts.push([prompt, opts.waitOnly])
    assert.equal(opts.deliverArtifacts, true)
    if (!opts.waitOnly) throw Object.assign(new Error(), { code: "TIMEOUT" })
    return { answer: '{"files":[{"path":"/fake"}]}', files: [{ path: "/art.html", preview: "/art.png" }, { path: "/art.pdf" }] }
  })
  assert.match(await f.run(), /!\[作品预览\]\(<\/art.png>\)/)
  assert.deepEqual(attempts, [["same prompt", false], ["same prompt", true]])
  assert.deepEqual(f.calls.map(c => [c.name, JSON.parse(c.arguments)]), [["present", { files: [{ path: "/art.html" }, { path: "/art.pdf" }] }]])
})

test("no shell fallback, retry after cancellation, or submit without present", async () => {
  const blocked = fixture(assert.fail, { visible: false })
  await assert.rejects(blocked.run(), /Nothing submitted/)
  await assert.rejects(fixture(assert.fail, { programOnly: true }).run(), /PTC.*Nothing submitted/)
  for (const [code, expected] of [["TIMEOUT", 5], ["ABORTED", 1], ["INPUT_NOT_FOUND", 1]]) {
    let n = 0
    const f = fixture(async () => { n++; throw Object.assign(new Error(code), { code }) })
    await assert.rejects(f.run(), new RegExp(code))
    assert.equal(n, expected)
    assert.equal(f.calls.length, 0)
  }
  const text = fixture(async () => ({ answer: '{"files":[{"path":"/fake"}]}', files: [] }))
  assert.match(await text.run(), /fake/)
  assert.equal(text.calls.length, 0)
  const denied = fixture(async () => ({ answer: "", files: [{ path: "/art.pdf" }] }), { denied: true })
  await assert.rejects(denied.run(), /did not present/)
  assert.equal(denied.calls.length, 1)
})
