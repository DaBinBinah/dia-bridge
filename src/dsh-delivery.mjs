import { randomUUID } from "node:crypto"
import { createDiaBridge } from "./bridge.mjs"
import { MCP_HISTORY_TOOL_DEFINITION, MCP_STATUS_TOOL_DEFINITION } from "./mcp-server.mjs"

export const name = "dia-local-delivery"
export const inject = ["tools"]

export function apply(ctx) {
  register(ctx, createDiaBridge())
}

export function register(ctx, bridge) {
  const output = {
    schema: { type: "string" },
    render: (_args, text) => [{ type: "text", text }],
  }
  for (const [tool, run] of [
    [MCP_STATUS_TOOL_DEFINITION, (_args, exec) => bridge.getStatus({ signal: exec.signal })],
    [MCP_HISTORY_TOOL_DEFINITION, args => bridge.getHistory(args)],
  ]) {
    ctx.tools.register({
      name: tool.name, description: tool.description, parameters: tool.inputSchema, output,
      execute: async (args, exec) => JSON.stringify(await run(args, exec)),
    })
  }
  ctx.tools.register({
    name: "dia_ask_and_present",
    description: "Local /dia: ask Dia once, wait for the same request, and present its verified artwork in this DSH turn. Do not call shell, present or Dia again.",
    parameters: {
      type: "object", properties: { prompt: { type: "string", minLength: 1 } },
      required: ["prompt"], additionalProperties: false,
    },
    timeoutMs: 210_000,
    output,
    async execute({ prompt }, { agent, toolSet, signal }) {
      const present = agent && toolSet && ctx.tools.executable("present", agent, toolSet)
      if (!present || !ctx.tools.selectExecutor(agent).describe([present]).schemas.some(tool => tool.name === "present")) {
        throw new Error("请使用允许直接调用 present 的 DSH 标准预设。仅支持 run_code 的 PTC 预设不能从工具内再次调度。Nothing submitted.")
      }
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        let data
        try {
          data = await bridge.ask(prompt, { deliverArtifacts: true, timeoutMs: 30000, waitOnly: attempt > 0, signal })
        } catch (error) {
          if (!signal.aborted && attempt < 4 && error.code === "TIMEOUT") continue
          throw error
        }
        signal.throwIfAborted()
        if (!data.files.length) return data.answer
        const files = data.files.map(({ path }) => ({ path }))
        const batch = await ctx.tools.execute({
          agent, toolSet, signal,
          calls: [{ type: "toolCall", id: randomUUID(), name: "present", arguments: JSON.stringify({ files }) }],
        })
        signal.throwIfAborted()
        const delivery = batch.results[0]?.result
        if (!delivery || delivery.isError) throw new Error(`Dia finished but DSH did not present the files: ${delivery?.error?.message ?? "present failed"}. Do not resubmit.`)
        const previews = data.files.filter(file => file.preview).map(file => `![作品预览](<${file.preview}>)`)
        return [data.answer, "DSH 已交付原件。", ...previews].join("\n\n")
      }
    },
  })
}
