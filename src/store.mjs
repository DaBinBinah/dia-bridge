import fsSync from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DiaAbortedError, DiaTimeoutError } from "./errors.mjs"
import { artifactPaths, collectArtifacts, matchesQuery } from "./artifacts.mjs"

export function getDefaultContextsDir({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  readdirSync = fsSync.readdirSync,
  existsSync = fsSync.existsSync,
} = {}) {
  if (env.DIA_CONTEXTS_DIR) {
    return env.DIA_CONTEXTS_DIR
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local")
    const packagesDir = path.join(localAppData, "Packages")
    try {
      const entries = readdirSync(packagesDir, { withFileTypes: true })
      const matches = entries
        .filter((entry) => entry.isDirectory() && /^TheBrowserCompany\.Dia_/i.test(entry.name))
        .map((entry) =>
          path.join(
            packagesDir,
            entry.name,
            "LocalCache",
            "Local",
            "Dia",
            "User Data",
            "Default",
            "AgentServer",
            "contexts",
          ),
        )
      if (matches.length > 0) {
        const existing = matches.find((candidate) => existsSync(candidate))
        return existing ?? matches[0]
      }
    } catch {
      // Packages directory missing or unreadable; fall through to standard LocalAppData path
    }
    return path.join(localAppData, "Dia", "User Data", "Default", "AgentServer", "contexts")
  }
  return path.join(
    homedir,
    "Library",
    "Application Support",
    "Dia",
    "User Data",
    "Default",
    "AgentServer",
    "contexts",
  )
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DiaAbortedError(signal.reason))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DiaAbortedError(signal.reason))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function scanWorkDir(workDir, baseDir = workDir, depth = 0, out = new Map()) {
  if (depth > 3) return out
  let entries
  try {
    entries = await fs.readdir(workDir, { withFileTypes: true })
  } catch {
    return out
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    const fullPath = path.join(workDir, entry.name)
    if (entry.isDirectory()) {
      await scanWorkDir(fullPath, baseDir, depth + 1, out)
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(fullPath)
        const rel = path.relative(baseDir, fullPath)
        out.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, fullPath })
      } catch {
        // ignore transient files
      }
    }
  }
  return out
}

/**
 * Captures the exact pre-submit state of all AgentServer contexts so polling
 * can strictly separate newly produced answers from historical data.
 */
export async function captureSnapshot(contextsDir) {
  const capturedAt = Date.now()
  const contexts = new Map()

  let entries
  try {
    entries = await fs.readdir(contextsDir, { withFileTypes: true })
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { contexts, capturedAt }
    }
    throw err
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const contextId = entry.name
    const contextDir = path.join(contextsDir, contextId)
    const feedbackPath = path.join(contextDir, "logs", "feedback.jsonl")
    const workDir = path.join(contextDir, "work")

    let feedback = { exists: false, size: 0, mtimeMs: 0 }
    try {
      const stat = await fs.stat(feedbackPath)
      feedback = { exists: true, size: stat.size, mtimeMs: stat.mtimeMs }
    } catch {
      // feedback.jsonl does not exist yet for this context
    }

    const workFiles = await scanWorkDir(workDir)
    contexts.set(contextId, { feedback, workFiles })
  }

  return { contexts, capturedAt }
}

function extractTextFromContent(value) {
  if (typeof value === "string") {
    return value.trim()
  }
  if (Array.isArray(value)) {
    const parts = []
    for (const block of value) {
      if (typeof block === "string") {
        if (block.trim()) parts.push(block)
        continue
      }
      if (!block || typeof block !== "object") continue
      // Skip thinking/reasoning blocks; collect only user-facing text blocks.
      if (block.type === "thinking" || block.type === "redacted_thinking") {
        continue
      }
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text)
      } else if (typeof block.text === "string" && !block.type) {
        parts.push(block.text)
      } else if (typeof block.content === "string" && block.type === "output_text") {
        parts.push(block.content)
      }
    }
    return parts.join("").trim()
  }
  if (value && typeof value === "object") {
    if (typeof value.text === "string") return value.text.trim()
    if (value.content !== undefined) return extractTextFromContent(value.content)
  }
  return ""
}

/**
 * Extracts assistant reply text from a single parsed feedback.jsonl record.
 * Intentionally ignores credential/token fields and thinking blocks.
 */
export function extractAnswerFromFeedbackEntry(entry) {
  if (!entry || typeof entry !== "object") return null

  const directKeys = [
    "assistant_response",
    "assistantResponse",
    "final_response",
    "finalResponse",
    "response",
    "answer",
    "completion",
    "output",
    "reply",
    "assistant_message",
    "assistantMessage",
  ]

  for (const key of directKeys) {
    if (entry[key] !== undefined && entry[key] !== null) {
      const text = extractTextFromContent(entry[key])
      if (text) return text
    }
  }

  const listKeys = ["messages", "turns", "conversation", "events"]
  for (const key of listKeys) {
    const list = entry[key]
    if (!Array.isArray(list)) continue
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i]
      if (!item || typeof item !== "object") continue
      const role = String(item.role || item.author || item.sender || item.type || "").toLowerCase()
      const isAssistantTurn =
        role === "assistant" ||
        role === "model" ||
        role === "ai" ||
        role === "final" ||
        (!role && key === "turns")
      if (isAssistantTurn) {
        const text =
          extractTextFromContent(item.content) ||
          extractTextFromContent(item.text) ||
          extractTextFromContent(item.message)
        if (text) return text
      }
    }
  }

  // Fallback for flat assistant message records
  const entryRole = String(entry.role || entry.author || entry.type || "").toLowerCase()
  if (entryRole !== "user" && entryRole !== "human" && entryRole !== "system") {
    const text =
      extractTextFromContent(entry.message) ||
      extractTextFromContent(entry.content) ||
      extractTextFromContent(entry.text)
    if (text) return text
  }

  return null
}

async function readDeltaBytes(filePath, offset, currentSize) {
  const start = offset <= currentSize ? offset : 0
  const length = currentSize - start
  if (length <= 0) return ""
  const handle = await fs.open(filePath, "r")
  try {
    const buf = Buffer.allocUnsafe(length)
    let totalRead = 0
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, start + totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
    }
    return buf.subarray(0, totalRead).toString("utf8")
  } finally {
    await handle.close()
  }
}

export function parseJsonlDelta(deltaText) {
  if (!deltaText) return []
  const lines = deltaText.split(/\r?\n/)
  const parsed = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      parsed.push(JSON.parse(line))
    } catch {
      // Ignore partial/incomplete trailing JSON line while still being written
    }
  }
  return parsed
}

const TEXT_WORK_EXTENSIONS = new Set(["", ".md", ".txt", ".json", ".csv", ".yaml", ".yml"])

function isEligibleWorkFile(relPath) {
  const base = path.basename(relPath)
  if (base.startsWith(".") || base.endsWith(".tmp") || base.endsWith(".part") || base.endsWith(".swp")) {
    return false
  }
  const ext = path.extname(base).toLowerCase()
  return TEXT_WORK_EXTENSIONS.has(ext)
}

/**
 * Polls AgentServer/contexts/<uuid>/ for a newly produced answer after submission.
 * Prefers newly appended feedback.jsonl records; falls back to newly written work/ files.
 */
export async function pollForNewAnswer(
  contextsDir,
  snapshot,
  {
    signal,
    deadlineMs,
    timeoutMs = 50000,
    pollIntervalMs = 350,
    settleMs = 400,
    workFallbackSettleMs = 2000,
    artifactPrompt,
  } = {},
) {
  const effectiveDeadline =
    typeof deadlineMs === "number" ? deadlineMs : Date.now() + timeoutMs

  let feedbackCandidate = null
  let workCandidate = null

  while (true) {
    if (signal?.aborted) {
      throw new DiaAbortedError(signal.reason)
    }

    const now = Date.now()
    if (now >= effectiveDeadline) {
      throw new DiaTimeoutError(timeoutMs, "waiting for Dia answer on disk")
    }

    let dirEntries = []
    try {
      dirEntries = await fs.readdir(contextsDir, { withFileTypes: true })
    } catch (err) {
      if (err?.code !== "ENOENT") throw err
    }

    let latestFeedback = null
    let latestWork = null

    for (const entry of dirEntries) {
      if (!entry.isDirectory()) continue
      const contextId = entry.name
      const prev = snapshot.contexts.get(contextId)
      const contextDir = path.join(contextsDir, contextId)

      // 1. Check logs/feedback.jsonl delta
      const feedbackPath = path.join(contextDir, "logs", "feedback.jsonl")
      try {
        const stat = await fs.stat(feedbackPath)
        const prevSize = prev?.feedback?.exists ? prev.feedback.size : 0
        const hasNewBytes = !prev || !prev.feedback.exists || stat.size !== prevSize

        if (hasNewBytes && stat.size > 0) {
          const delta = await readDeltaBytes(feedbackPath, prevSize, stat.size)
          const records = parseJsonlDelta(delta)
          for (let i = records.length - 1; i >= 0; i--) {
            const record = records[i]
            const matched = artifactPrompt !== undefined && matchesQuery(record.query, artifactPrompt)
            if (artifactPrompt !== undefined && typeof record.query === "string" && !matched) continue
            const answer = extractAnswerFromFeedbackEntry(record)
            const paths = matched ? artifactPaths(record, path.join(contextDir, "work")) : []
            if (answer || paths.length) {
              if (!latestFeedback || stat.mtimeMs >= latestFeedback.mtimeMs) {
                latestFeedback = {
                  contextId,
                  size: stat.size,
                  mtimeMs: stat.mtimeMs,
                  answer: answer ?? "",
                  paths,
                  source: "feedback.jsonl",
                }
              }
              break
            }
          }
        }
      } catch {
        // feedback.jsonl not created yet
      }

      // 2. Check work/ directory for newly created/modified text outputs (fallback)
      if (!latestFeedback && artifactPrompt === undefined) {
        const workDir = path.join(contextDir, "work")
        const currentWork = await scanWorkDir(workDir)
        for (const [rel, info] of currentWork.entries()) {
          if (!isEligibleWorkFile(rel) || info.size === 0) continue
          const prevFile = prev?.workFiles?.get(rel)
          const isNewOrUpdated =
            !prevFile ||
            info.size !== prevFile.size ||
            info.mtimeMs > prevFile.mtimeMs + 1

          if (isNewOrUpdated && info.mtimeMs >= snapshot.capturedAt - 1000) {
            if (!latestWork || info.mtimeMs >= latestWork.mtimeMs) {
              latestWork = {
                contextId,
                rel,
                fullPath: info.fullPath,
                size: info.size,
                mtimeMs: info.mtimeMs,
                source: "work",
              }
            }
          }
        }
      }
    }

    if (latestFeedback) {
      if (
        feedbackCandidate &&
        feedbackCandidate.contextId === latestFeedback.contextId &&
        feedbackCandidate.size === latestFeedback.size &&
        feedbackCandidate.answer === latestFeedback.answer
      ) {
        if (now - feedbackCandidate.stableSince >= settleMs) {
          const files = latestFeedback.paths.length
            ? await collectArtifacts(contextsDir, latestFeedback.contextId, latestFeedback.paths, snapshot)
            : []
          if (latestFeedback.answer || files.length) {
            return {
              answer: latestFeedback.answer,
              ...(files.length ? { files } : {}),
              contextId: latestFeedback.contextId,
              source: latestFeedback.source,
            }
          }
        }
      } else {
        feedbackCandidate = { ...latestFeedback, stableSince: now }
      }
    } else if (latestWork) {
      if (
        workCandidate &&
        workCandidate.fullPath === latestWork.fullPath &&
        workCandidate.size === latestWork.size &&
        workCandidate.mtimeMs === latestWork.mtimeMs
      ) {
        if (now - workCandidate.stableSince >= workFallbackSettleMs) {
          const content = (await fs.readFile(latestWork.fullPath, "utf8")).trim()
          if (content) {
            return {
              answer: content,
              contextId: latestWork.contextId,
              source: `work/${latestWork.rel}`,
            }
          }
        }
      } else {
        workCandidate = { ...latestWork, stableSince: now }
      }
    }

    const remaining = effectiveDeadline - Date.now()
    if (remaining <= 0) {
      throw new DiaTimeoutError(timeoutMs, "waiting for Dia answer on disk")
    }
    await sleep(Math.min(pollIntervalMs, remaining), signal)
  }
}

/**
 * Reads the most recent assistant answers persisted under AgentServer/contexts/<uuid>/logs/feedback.jsonl.
 * Strictly read-only; never reads credentials or tokens.
 */
export async function readRecentChatHistory(contextsDir, { limit = 5 } = {}) {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 5)))
  let dirEntries
  try {
    dirEntries = await fs.readdir(contextsDir, { withFileTypes: true })
  } catch (err) {
    if (err?.code === "ENOENT") return []
    throw err
  }

  const candidates = []
  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue
    const contextId = entry.name
    const feedbackPath = path.join(contextsDir, contextId, "logs", "feedback.jsonl")
    try {
      const stat = await fs.stat(feedbackPath)
      if (stat.size > 0) {
        candidates.push({ contextId, feedbackPath, mtimeMs: stat.mtimeMs })
      }
    } catch {
      // skip contexts without feedback.jsonl
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const results = []
  for (const item of candidates) {
    if (results.length >= safeLimit) break
    try {
      const raw = await fs.readFile(item.feedbackPath, "utf8")
      const records = parseJsonlDelta(raw)
      for (let i = records.length - 1; i >= 0 && results.length < safeLimit; i--) {
        const answer = extractAnswerFromFeedbackEntry(records[i])
        if (answer) {
          results.push({
            contextId: item.contextId,
            updatedAt: new Date(item.mtimeMs).toISOString(),
            answer,
          })
        }
      }
    } catch {
      // skip unreadable files
    }
  }

  return results
}
