import { createDiaBridge, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./src/bridge.mjs"
import * as ax from "./src/ax.mjs"
import * as errors from "./src/errors.mjs"
import * as mcp from "./src/mcp-server.mjs"
import { DiaMutex } from "./src/mutex.mjs"
import * as store from "./src/store.mjs"
import * as winUia from "./src/win-uia.mjs"

export const DIA_ASK_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "The prompt to send to the locally running Dia browser AI assistant.",
      minLength: 1,
    },
    timeoutMs: {
      type: "number",
      description: `Optional timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}; Magpie enforces a 55s tool call limit).`,
      minimum: MIN_TIMEOUT_MS,
      maximum: MAX_TIMEOUT_MS,
    },
  },
  required: ["prompt"],
  additionalProperties: false,
}

/**
 * Magpie / OpenCode tools plugin entrypoint.
 * Note: Magpie invokes every exported function in the entry module as a plugin,
 * so helper internals live on `_internal` rather than top-level exported functions.
 */
export const DiaBridgePlugin = async (_input, options = {}) => {
  const bridge = createDiaBridge({
    contextsDir: options?.contextsDir,
    defaultTimeoutMs: options?.timeoutMs,
    pollIntervalMs: options?.pollIntervalMs,
    settleMs: options?.settleMs,
    workFallbackSettleMs: options?.workFallbackSettleMs,
    lockFilePath: options?.lockFilePath,
  })

  return {
    tool: {
      dia_ask: {
        description:
          "Send a prompt to the locally running Dia browser AI assistant (macOS Accessibility AXValue or Windows UI Automation ValuePattern) and return its full reply from disk. Serial execution (one request at a time), macOS & Windows desktop, typical latency 15-50s.",
        args: DIA_ASK_SCHEMA,
        async execute(args, ctx) {
          const prompt = args?.prompt
          const timeoutMs = args?.timeoutMs
          return await bridge.ask(prompt, {
            timeoutMs,
            signal: ctx?.abort,
          })
        },
      },
    },
  }
}

export const _internal = {
  createDiaBridge,
  DiaMutex,
  ax,
  winUia,
  store,
  errors,
  mcp,
  DIA_ASK_SCHEMA,
}
