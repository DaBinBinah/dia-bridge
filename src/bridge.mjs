import fs from "node:fs/promises"
import { checkDiaEnvironment, DIA_BUNDLE_ID, submitPromptViaAX } from "./ax.mjs"
import {
  DiaAbortedError,
  DiaBridgeError,
  DiaPlatformError,
  DiaTimeoutError,
  DiaValidationError,
} from "./errors.mjs"
import { createLogger } from "./logger.mjs"
import { DiaMutex } from "./mutex.mjs"
import { htmlPreview } from "./preview.mjs"
import {
  captureSnapshot,
  getDefaultContextsDir,
  pollForNewAnswer,
  readRecentChatHistory,
} from "./store.mjs"
import {
  checkDiaEnvironmentWindows,
  DIA_PROCESS_NAME,
  submitPromptViaUIA,
} from "./win-uia.mjs"

export const DEFAULT_TIMEOUT_MS = 50000
export const MIN_TIMEOUT_MS = 1000
export const MAX_TIMEOUT_MS = 300000
export const DEFAULT_DEDUP_WINDOW_MS = 180000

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
  const dedupWindowMs =
    typeof config.dedupWindowMs === "number" && config.dedupWindowMs >= 0
      ? config.dedupWindowMs
      : DEFAULT_DEDUP_WINDOW_MS

  const deps = {
    checkEnv: config.deps?.checkEnv ?? backend.checkEnv,
    captureSnapshot: config.deps?.captureSnapshot ?? captureSnapshot,
    submitPrompt: config.deps?.submitPrompt ?? backend.submitPrompt,
    pollForNewAnswer: config.deps?.pollForNewAnswer ?? pollForNewAnswer,
    readRecentChatHistory: config.deps?.readRecentChatHistory ?? readRecentChatHistory,
    getContextsDir:
      config.deps?.getContextsDir ??
      (() => config.contextsDir ?? getDefaultContextsDir({ platform })),
  }
  const log = createLogger("dia-bridge")
  let pendingSubmission = null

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

    log.debug("acquiring mutex", { platform, timeoutMs })
    const release = await mutex.acquire({ signal, deadlineMs })
    try {
      const promptKey = prompt.trim()
      const contextsDir = deps.getContextsDir()
      const canReusePending =
        dedupWindowMs > 0 &&
        pendingSubmission !== null &&
        pendingSubmission.promptKey === promptKey &&
        pendingSubmission.contextsDir === contextsDir &&
        Date.now() - pendingSubmission.submittedAt < dedupWindowMs

      let snapshot
      if (options.waitOnly && !canReusePending) {
        throw new DiaBridgeError("NO_PENDING_REQUEST", "No matching pending Dia request. Nothing was submitted.")
      }
      if (canReusePending) {
        snapshot = pendingSubmission.snapshot
        log.debug("reusing pending submission after prior timeout/abort; skipping duplicate submit", {
          length: prompt.length,
        })
      } else {
        await deps.checkEnv({
          signal,
          timeoutMs: Math.min(10000, remainingMs("checking Dia environment")),
          bundleId,
          processName,
          platform,
        })
        snapshot = await deps.captureSnapshot(contextsDir)
        log.debug("captured snapshot", { contexts: snapshot.contexts.size })

        const submitRes = await deps.submitPrompt(prompt, {
          signal,
          timeoutMs: Math.min(25000, remainingMs(backend.submitStage)),
          bundleId,
          processName,
        })
        pendingSubmission = {
          promptKey,
          snapshot,
          contextsDir,
          submittedAt: Date.now(),
        }
        log.debug("submitted prompt", { method: submitRes?.method, length: prompt.length })
      }

      const result = await deps.pollForNewAnswer(contextsDir, snapshot, {
        signal,
        deadlineMs,
        timeoutMs,
        pollIntervalMs,
        settleMs,
        workFallbackSettleMs,
        artifactPrompt: options.deliverArtifacts ? prompt : undefined,
      })

      for (const file of result.files ?? []) {
        if (!file.preview) {
          try {
            const preview = await htmlPreview(file.path, { signal, deadlineMs })
            if (preview) file.preview = preview
          } catch {}
          if (signal?.aborted) throw new DiaAbortedError(signal.reason)
        }
      }
      pendingSubmission = null
      log.debug("received answer", { contextId: result.contextId, source: result.source })
      return options.deliverArtifacts
        ? { answer: result.answer, files: result.files ?? [] }
        : result.answer
    } finally {
      await release()
    }
  }

  async function getStatus({ signal, timeoutMs = 10000 } = {}) {
    const contextsDir = deps.getContextsDir()
    let contextsDirExists = false
    try {
      const stat = await fs.stat(contextsDir)
      contextsDirExists = stat.isDirectory()
    } catch {
      contextsDirExists = false
    }

    let envOk = false
    let envDetail = null
    let envError = null
    try {
      envDetail = await deps.checkEnv({
        signal,
        timeoutMs,
        bundleId,
        processName,
        platform,
      })
      envOk = true
    } catch (err) {
      envError = {
        code: err?.code || "ENV_CHECK_FAILED",
        message: err instanceof Error ? err.message : String(err),
      }
    }

    return {
      ok: envOk,
      platform,
      supported: platform === "darwin" || platform === "win32",
      busy: mutex.isLocked,
      queueLength: mutex.queueLength,
      contextsDir,
      contextsDirExists,
      environment: envDetail,
      error: envError,
    }
  }

  async function getHistory({ limit = 5 } = {}) {
    const contextsDir = deps.getContextsDir()
    const items = await deps.readRecentChatHistory(contextsDir, { limit })
    return {
      contextsDir,
      count: items.length,
      items,
    }
  }

  return {
    ask,
    getStatus,
    getHistory,
    mutex,
  }
}
