import { createDiaBridge, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./src/bridge.mjs"
import * as ax from "./src/ax.mjs"
import { deliveryOptions } from "./src/artifacts.mjs"
import * as errors from "./src/errors.mjs"
import * as mcp from "./src/mcp-server.mjs"
import { DiaMutex } from "./src/mutex.mjs"
import * as store from "./src/store.mjs"
import * as winUia from "./src/win-uia.mjs"

export const DIA_ASK_SCHEMA = {
  type: "object",
  properties: {
    ...deliveryOptions,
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

export const DIA_STATUS_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
}

export const DIA_HISTORY_SCHEMA = {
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
            deliverArtifacts: args?.deliverArtifacts === true,
            waitOnly: args?.waitOnly === true,
            signal: ctx?.abort,
          })
        },
      },
      dia_status: {
        description:
          "Read-only diagnostic check for Dia browser running state, macOS Accessibility / Windows UIA readiness, mutex busy state, and AgentServer contexts directory.",
        args: DIA_STATUS_SCHEMA,
        async execute(_args, ctx) {
          return await bridge.getStatus({ signal: ctx?.abort })
        },
      },
      dia_get_chat_history: {
        description:
          "Read recent Dia AI assistant replies directly from local AgentServer/contexts/*/logs/feedback.jsonl on disk (read-only, instant, no UI automation).",
        args: DIA_HISTORY_SCHEMA,
        async execute(args) {
          return await bridge.getHistory({ limit: args?.limit })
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
  DIA_STATUS_SCHEMA,
  DIA_HISTORY_SCHEMA,
}
