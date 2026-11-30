import { checkDiaEnvironment, DIA_BUNDLE_ID, submitPromptViaAX } from "./ax.mjs"
import {
  DiaAbortedError,
  DiaPlatformError,
  DiaTimeoutError,
  DiaValidationError,
} from "./errors.mjs"
import { DiaMutex } from "./mutex.mjs"
import { captureSnapshot, getDefaultContextsDir, pollForNewAnswer } from "./store.mjs"
import {
  checkDiaEnvironmentWindows,
  DIA_PROCESS_NAME,
  submitPromptViaUIA,
} from "./win-uia.mjs"

export const DEFAULT_TIMEOUT_MS = 50000
export const MIN_TIMEOUT_MS = 1000
export const MAX_TIMEOUT_MS = 300000

export function normalizeTimeoutMs(value, fallback = DEFAULT_TIMEOUT_MS) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new DiaValidationError(`timeoutMs must be a finite number; got ${typeof value}.`)
  }
  const rounded = Math.floor(value)
  if (rounded < MIN_TIMEOUT_MS) {
    throw new DiaValidationError(`timeoutMs must be at least ${MIN_TIMEOUT_MS}ms.`)
  }
  return Math.min(rounded, MAX_TIMEOUT_MS)
}

function getPlatformBackend(platform) {
  if (platform === "darwin") {
    return {
      checkEnv: checkDiaEnvironment,
      submitPrompt: submitPromptViaAX,
      submitStage: "submitting prompt via Accessibility",
    }
  }
  if (platform === "win32") {
    return {
      checkEnv: checkDiaEnvironmentWindows,
      submitPrompt: submitPromptViaUIA,
      submitStage: "submitting prompt via Windows UI Automation",
    }
  }
  return {
    checkEnv: async ({ platform: p = platform } = {}) => {
      throw new DiaPlatformError(p)
    },
    submitPrompt: async () => {
      throw new DiaPlatformError(platform)
    },
    submitStage: "submitting prompt",
  }
}

export function createDiaBridge(config = {}) {
  const platform = config.platform ?? process.platform
  const backend = getPlatformBackend(platform)
  const mutex = config.mutex ?? new DiaMutex({ lockFilePath: config.lockFilePath })
  const bundleId = config.bundleId ?? DIA_BUNDLE_ID
  const processName = config.processName ?? DIA_PROCESS_NAME
  const defaultTimeoutMs = normalizeTimeoutMs(config.defaultTimeoutMs, DEFAULT_TIMEOUT_MS)
  const pollIntervalMs = config.pollIntervalMs ?? 350
  const settleMs = config.settleMs ?? 400
  const workFallbackSettleMs = config.workFallbackSettleMs ?? 2000

  const deps = {
    checkEnv: config.deps?.checkEnv ?? backend.checkEnv,
    captureSnapshot: config.deps?.captureSnapshot ?? captureSnapshot,
    submitPrompt: config.deps?.submitPrompt ?? backend.submitPrompt,
    pollForNewAnswer: config.deps?.pollForNewAnswer ?? pollForNewAnswer,
    getContextsDir:
      config.deps?.getContextsDir ??
      (() => config.contextsDir ?? getDefaultContextsDir({ platform })),
  }

  async function ask(prompt, options = {}) {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new DiaValidationError("prompt must be a non-empty string.")
    }

    const signal = options.signal
    if (signal?.aborted) {
      throw new DiaAbortedError(signal.reason)
    }

    const timeoutMs = normalizeTimeoutMs(options.timeoutMs, defaultTimeoutMs)
    const deadlineMs = Date.now() + timeoutMs

    const remainingMs = (stage) => {
      if (signal?.aborted) {
        throw new DiaAbortedError(signal.reason)
      }
      const rem = deadlineMs - Date.now()
      if (rem <= 0) {
        throw new DiaTimeoutError(timeoutMs, stage)
      }
      return rem
    }

    const release = await mutex.acquire({ signal, deadlineMs })
    try {
      await deps.checkEnv({
        signal,
        timeoutMs: Math.min(10000, remainingMs("checking Dia environment")),
        bundleId,
        processName,
        platform,
      })

      const contextsDir = deps.getContextsDir()
      const snapshot = await deps.captureSnapshot(contextsDir)

      await deps.submitPrompt(prompt, {
        signal,
        timeoutMs: Math.min(15000, remainingMs(backend.submitStage)),
        bundleId,
        processName,
      })

      const result = await deps.pollForNewAnswer(contextsDir, snapshot, {
        signal,
        deadlineMs,
        timeoutMs,
        pollIntervalMs,
        settleMs,
        workFallbackSettleMs,
      })

      return result.answer
    } finally {
      await release()
    }
  }

  return {
    ask,
    mutex,
  }
}
