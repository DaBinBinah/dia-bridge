const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
}

export function getLogLevel(envLevel = process.env.DIA_LOG_LEVEL) {
  const key = String(envLevel || "warn").toLowerCase().trim()
  return LEVELS[key] ?? LEVELS.warn
}

export function createLogger(scope = "dia-bridge") {
  function emit(levelName, message, extra) {
    if (LEVELS[levelName] < getLogLevel()) return
    const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : ""
    process.stderr.write(`[${scope}] [${levelName}] ${message}${suffix}\n`)
  }

  return {
    debug: (msg, extra) => emit("debug", msg, extra),
    info: (msg, extra) => emit("info", msg, extra),
    warn: (msg, extra) => emit("warn", msg, extra),
    error: (msg, extra) => emit("error", msg, extra),
  }
}
