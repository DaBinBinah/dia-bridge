export class DiaBridgeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = this.constructor.name
    this.code = code
    if (options.hint) this.hint = options.hint
  }
}

export class DiaPlatformError extends DiaBridgeError {
  constructor(platform = process.platform) {
    super(
      "UNSUPPORTED_PLATFORM",
      `dia-bridge requires macOS (darwin) with Accessibility or Windows (win32) with UI Automation; current platform is "${platform}".`,
    )
  }
}

export class DiaNotRunningError extends DiaBridgeError {
  constructor(bundleId = "company.thebrowser.dia") {
    const hint =
      "Launch Dia and ensure at least one window with the AI chat panel is open, then retry."
    super(
      "DIA_NOT_RUNNING",
      `Dia browser (${bundleId}) is not running. ${hint}`,
      { hint },
    )
  }
}

export class DiaAccessibilityError extends DiaBridgeError {
  constructor(detail = "") {
    const guidance = [
      "macOS Accessibility permission is not granted for the process hosting dia-bridge.",
      "To enable it:",
      "1. Open System Settings -> Privacy & Security -> Accessibility (系统设置 -> 隐私与安全性 -> 辅助功能).",
      "2. Add and toggle ON the host app running Magpie/plugin (e.g., Magpie, Terminal, iTerm2, or bun/node).",
      "3. Restart Magpie (or toggle the dia-bridge plugin off and back on) and retry.",
    ].join("\n")
    const message = detail ? `${guidance}\nDetails: ${detail}` : guidance
    super("ACCESSIBILITY_DENIED", message, { hint: guidance })
  }
}

export class DiaInputNotFoundError extends DiaBridgeError {
  constructor(detail = "") {
    const hint =
      "Make sure a Dia browser window is open (not minimized) and its AI chat input box is visible."
    const message = detail
      ? `Could not locate Dia's writable chat input: ${detail}. ${hint}`
      : `Could not locate Dia's writable chat input. ${hint}`
    super("INPUT_NOT_FOUND", message, { hint })
  }
}

export class DiaTimeoutError extends DiaBridgeError {
  constructor(timeoutMs, stage = "waiting for Dia response") {
    super(
      "TIMEOUT",
      `dia_ask timed out after ${timeoutMs}ms while ${stage}. Dia may still be generating the reply — do not spam duplicate retries (use dia_get_chat_history after a short wait; retrying the exact same prompt within 3 minutes resumes waiting without re-submitting).`,
    )
    this.timeoutMs = timeoutMs
    this.stage = stage
  }
}

export class DiaAbortedError extends DiaBridgeError {
  constructor(reason) {
    const detail =
      reason instanceof Error
        ? reason.message
        : typeof reason === "string" && reason
          ? reason
          : "request cancelled"
    super("ABORTED", `dia_ask was cancelled: ${detail}`)
  }
}

export class DiaValidationError extends DiaBridgeError {
  constructor(message) {
    super("INVALID_ARGUMENT", message)
  }
}
