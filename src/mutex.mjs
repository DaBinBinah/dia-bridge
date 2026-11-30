import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DiaAbortedError, DiaTimeoutError } from "./errors.mjs"

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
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

/**
 * Serializes access to Dia across both concurrent calls in the same process
 * and separate processes via a PID-aware lockfile.
 */
export class DiaMutex {
  constructor(options = {}) {
    this.lockFilePath =
      options.lockFilePath === undefined
        ? path.join(os.tmpdir(), "dia-bridge.lock")
        : options.lockFilePath
    this.staleLockMs = options.staleLockMs ?? 5 * 60 * 1000
    this.filePollMs = options.filePollMs ?? 150
    this._locked = false
    this._queue = []
  }

  get isLocked() {
    return this._locked
  }

  get queueLength() {
    return this._queue.length
  }

  async acquire({ signal, deadlineMs } = {}) {
    await this._acquireInProcess({ signal, deadlineMs })
    try {
      if (this.lockFilePath) {
        await this._acquireLockFile({ signal, deadlineMs })
      }
    } catch (err) {
      this._releaseInProcess()
      throw err
    }

    let released = false
    return async () => {
      if (released) return
      released = true
      try {
        if (this.lockFilePath) {
          await this._releaseLockFile()
        }
      } finally {
        this._releaseInProcess()
      }
    }
  }

  _acquireInProcess({ signal, deadlineMs } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new DiaAbortedError(signal.reason))
    }
    if (!this._locked) {
      this._locked = true
      return Promise.resolve()
    }

    return new Promise((resolve, reject) => {
      const entry = {
        resolve: () => {
          cleanup()
          resolve()
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      }

      let timer = null
      const onAbort = () => {
        removeEntry()
        entry.reject(new DiaAbortedError(signal.reason))
      }

      const removeEntry = () => {
        const idx = this._queue.indexOf(entry)
        if (idx !== -1) this._queue.splice(idx, 1)
      }

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener("abort", onAbort)
      }

      if (typeof deadlineMs === "number") {
        const remaining = deadlineMs - Date.now()
        if (remaining <= 0) {
          reject(new DiaTimeoutError(0, "waiting for Dia mutex lock"))
          return
        }
        timer = setTimeout(() => {
          removeEntry()
          entry.reject(new DiaTimeoutError(remaining, "waiting for Dia mutex lock"))
        }, remaining)
      }

      signal?.addEventListener("abort", onAbort, { once: true })
      this._queue.push(entry)
    })
  }

  _releaseInProcess() {
    const next = this._queue.shift()
    if (next) {
      next.resolve()
    } else {
      this._locked = false
    }
  }

  async _acquireLockFile({ signal, deadlineMs } = {}) {
    const payload = JSON.stringify({
      pid: process.pid,
      acquiredAt: Date.now(),
    })

    while (true) {
      if (signal?.aborted) {
        throw new DiaAbortedError(signal.reason)
      }
      if (typeof deadlineMs === "number" && Date.now() >= deadlineMs) {
        throw new DiaTimeoutError(0, "waiting for cross-process Dia lock")
      }

      try {
        const handle = await fs.open(this.lockFilePath, "wx", 0o600)
        try {
          await handle.writeFile(payload, "utf8")
        } finally {
          await handle.close()
        }
        return
      } catch (err) {
        if (err?.code !== "EEXIST") throw err

        const stale = await this._isLockFileStale()
        if (stale) {
          await fs.unlink(this.lockFilePath).catch(() => {})
          continue
        }

        const waitMs =
          typeof deadlineMs === "number"
            ? Math.min(this.filePollMs, Math.max(10, deadlineMs - Date.now()))
            : this.filePollMs
        await sleep(waitMs, signal)
      }
    }
  }

  async _isLockFileStale() {
    try {
      const stat = await fs.stat(this.lockFilePath)
      if (Date.now() - stat.mtimeMs > this.staleLockMs) {
        return true
      }
      const raw = await fs.readFile(this.lockFilePath, "utf8")
      const data = JSON.parse(raw)
      if (data && Number.isInteger(data.pid) && !isProcessAlive(data.pid)) {
        return true
      }
      return false
    } catch (err) {
      if (err?.code === "ENOENT") return true
      return false
    }
  }

  async _releaseLockFile() {
    try {
      const raw = await fs.readFile(this.lockFilePath, "utf8")
      const data = JSON.parse(raw)
      if (data?.pid === process.pid) {
        await fs.unlink(this.lockFilePath)
      }
    } catch {
      // Ignore if already removed or owned by another process
    }
  }
}
