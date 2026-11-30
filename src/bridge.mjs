import { checkDiaEnvironment, DIA_BUNDLE_ID, submitPromptViaAX } from "./ax.mjs"
import { DiaAbortedError, DiaTimeoutError, DiaValidationError } from "./errors.mjs"
import { DiaMutex } from "./mutex.mjs"
import { captureSnapshot, getDefaultContextsDir, pollForNewAnswer } from "./store.mjs"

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

export function createDiaBridge(config = {}) {
  const mutex = config.mutex ?? new DiaMutex({ lockFilePath: config.lockFilePath })
  const bundleId = config.bundleId ?? DIA_BUNDLE_ID
  const defaultTimeoutMs = normalizeTimeoutMs(config.defaultTimeoutMs, DEFAULT_TIMEOUT_MS)
  const pollIntervalMs = config.pollIntervalMs ?? 350
  const settleMs = config.settleMs ?? 400
  const workFallbackSettleMs = config.workFallbackSettleMs ?? 2000

  const deps = {
    checkEnv: config.deps?.checkEnv ?? checkDiaEnvironment,
    captureSnapshot: config.deps?.captureSnapshot ?? captureSnapshot,
    submitPrompt: config.deps?.submitPrompt ?? submitPromptViaAX,
    pollForNewAnswer: config.deps?.pollForNewAnswer ?? pollForNewAnswer,
    getContextsDir: config.deps?.getContextsDir ?? (() => config.contextsDir ?? getDefaultContextsDir()),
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
        platform: config.platform ?? process.platform,
      })

      const contextsDir = deps.getContextsDir()
      const snapshot = await deps.captureSnapshot(contextsDir)

      await deps.submitPrompt(prompt, {
        signal,
        timeoutMs: Math.min(15000, remainingMs("submitting prompt via Accessibility")),
        bundleId,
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
