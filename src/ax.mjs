import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  DiaAbortedError,
  DiaAccessibilityError,
  DiaBridgeError,
  DiaInputNotFoundError,
  DiaNotRunningError,
  DiaPlatformError,
  DiaTimeoutError,
} from "./errors.mjs"

export const DIA_BUNDLE_ID = "company.thebrowser.dia"

export function isAccessibilityErrorText(text) {
  if (!text) return false
  return /ACCESSIBILITY_DENIED|-1719|-25211|not allowed assistive access|assistive access/i.test(
    text,
  )
}

export function runOsascript(script, { signal, timeoutMs = 15000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DiaAbortedError(signal.reason))
      return
    }

    const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    })

    let stdout = ""
    let stderr = ""
    let settled = false
    let killTimer = null

    const terminate = () => {
      if (child.killed) return
      try {
        child.kill("SIGTERM")
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
      }, 500)
      killTimer.unref?.()
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener("abort", onAbort)
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      terminate()
      reject(new DiaAbortedError(signal.reason))
    }

    const timer =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            settled = true
            cleanup()
            terminate()
            reject(new DiaTimeoutError(timeoutMs, "communicating with Dia via Accessibility"))
          }, timeoutMs)
        : null

    signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })

    child.on("error", (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new DiaBridgeError("OSASCRIPT_SPAWN_FAILED", `Failed to run osascript: ${err.message}`, { cause: err }))
    })

    child.on("close", (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })

    child.stdin.end(script, "utf8")
  })
}

const CHECK_ENV_JXA = `
ObjC.import("Cocoa");
ObjC.import("ApplicationServices");
ObjC.import("Foundation");

function run() {
  var env = $.NSProcessInfo.processInfo.environment;
  var bundleId = ObjC.unwrap(env.objectForKey("DIA_BRIDGE_BUNDLE_ID")) || "company.thebrowser.dia";
  var apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId);
  var running = apps && apps.count > 0;
  var trusted = Boolean($.AXIsProcessTrusted());
  return JSON.stringify({ running: running, trusted: trusted, bundleId: bundleId });
}
run();
`

const SUBMIT_PROMPT_JXA = `
ObjC.import("Cocoa");
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
ObjC.import("Foundation");

function unwrapStr(v) {
  if (v === null || v === undefined) return "";
  try { return String(v); } catch (e) { return ""; }
}

function getAttr(el, name) {
  try {
    return el.attributes.byName(name);
  } catch (e) {
    return null;
  }
}

function isWritableTextArea(el) {
  try {
    if (el.role() !== "AXTextArea") return false;
    var valAttr = getAttr(el, "AXValue");
    if (!valAttr || !valAttr.settable()) return false;
    try {
      if (el.enabled() === false) return false;
    } catch (e) {}
    return true;
  } catch (e) {
    return false;
  }
}

function inspectWindowTextAreas(win) {
  var queue = [{ el: win, depth: 0 }];
  var visited = 0;
  var maxNodes = 1500;
  var maxDepth = 18;
  var writable = null;
  var readOnlyBubbles = 0;

  while (queue.length > 0 && visited < maxNodes) {
    var item = queue.shift();
    visited += 1;
    var el = item.el;
    try {
      if (el.role() === "AXTextArea") {
        if (!writable && isWritableTextArea(el)) {
          writable = el;
        } else {
          var val = unwrapStr(el.value ? el.value() : "");
          if (val.trim().length > 0) {
            readOnlyBubbles += 1;
          }
        }
      }
    } catch (e) {}
    if (item.depth >= maxDepth) continue;
    var children = [];
    try {
      children = el.uiElements();
    } catch (e) {
      children = [];
    }
    for (var i = 0; i < children.length; i++) {
      queue.push({ el: children[i], depth: item.depth + 1 });
    }
  }
  return { textArea: writable, bubbles: readOnlyBubbles };
}

function findSendButton(textArea, win) {
  var roots = [];
  try {
    var p1 = textArea.attributes.byName("AXParent").value();
    if (p1) {
      roots.push(p1);
      try {
        var p2 = p1.attributes.byName("AXParent").value();
        if (p2) roots.push(p2);
      } catch (e) {}
    }
  } catch (e) {}
  roots.push(win);

  var pattern = /(send|submit|ask|arrow\\.up|发送|提交)/i;
  for (var r = 0; r < roots.length; r++) {
    var queue = [{ el: roots[r], depth: 0 }];
    var visited = 0;
    while (queue.length > 0 && visited < 400) {
      var item = queue.shift();
      visited += 1;
      var el = item.el;
      try {
        if (el.role() === "AXButton" && el.enabled() !== false) {
          var label = [
            unwrapStr(el.title ? el.title() : ""),
            unwrapStr(el.description ? el.description() : ""),
            unwrapStr(el.help ? el.help() : ""),
          ].join(" ");
          if (pattern.test(label)) {
            return el;
          }
        }
      } catch (e) {}
      if (item.depth >= 6) continue;
      var children = [];
      try {
        children = el.uiElements();
      } catch (e) {
        children = [];
      }
      for (var i = 0; i < children.length; i++) {
        queue.push({ el: children[i], depth: item.depth + 1 });
      }
    }
  }
  return null;
}

function postKeyCodeToPid(pid, keyCode) {
  try {
    var keyDown = $.CGEventCreateKeyboardEvent($(), keyCode, true);
    var keyUp = $.CGEventCreateKeyboardEvent($(), keyCode, false);
    if (!keyDown || !keyUp) return false;
    $.CGEventPostToPid(pid, keyDown);
    delay(0.05);
    $.CGEventPostToPid(pid, keyUp);
    return true;
  } catch (e) {
    return false;
  }
}

function postReturnKeyToPid(pid) {
  return postKeyCodeToPid(pid, 36);
}

function focusTextArea(textArea) {
  try {
    textArea.focused = true;
    delay(0.08);
    if (textArea.focused && textArea.focused() === true) {
      return true;
    }
  } catch (e) {}
  try {
    textArea.actions.byName("AXPress").perform();
    delay(0.12);
    textArea.focused = true;
    delay(0.05);
    return true;
  } catch (e) {
    return false;
  }
}

function run() {
  var env = $.NSProcessInfo.processInfo.environment;
  var bundleId = ObjC.unwrap(env.objectForKey("DIA_BRIDGE_BUNDLE_ID")) || "company.thebrowser.dia";
  var promptPath = ObjC.unwrap(env.objectForKey("DIA_BRIDGE_PROMPT_FILE"));

  if (!$.AXIsProcessTrusted()) {
    return JSON.stringify({ ok: false, error: "ACCESSIBILITY_DENIED" });
  }

  var apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId);
  if (!apps || apps.count === 0) {
    return JSON.stringify({ ok: false, error: "DIA_NOT_RUNNING" });
  }
  var pid = apps.objectAtIndex(0).processIdentifier;

  var nsPrompt = $.NSString.stringWithContentsOfFileEncodingError(
    promptPath,
    $.NSUTF8StringEncoding,
    null
  );
  if (!nsPrompt) {
    return JSON.stringify({ ok: false, error: "PROMPT_READ_FAILED" });
  }
  var promptText = ObjC.unwrap(nsPrompt);

  var se = Application("System Events");
  var procs = se.applicationProcesses.whose({ bundleIdentifier: bundleId });
  if (!procs || procs.length === 0) {
    return JSON.stringify({ ok: false, error: "DIA_NOT_RUNNING" });
  }
  var proc = procs[0];
  // Enable AXManualAccessibility for Chromium-based Dia so lazy AX trees materialize.
  try {
    proc.attributes.byName("AXManualAccessibility").value = true;
    delay(0.15);
  } catch (e) {}

  var windows = [];
  try {
    windows = proc.windows();
  } catch (e) {
    return JSON.stringify({ ok: false, error: "WINDOW_ACCESS_FAILED", detail: String(e) });
  }
  if (!windows || windows.length === 0) {
    return JSON.stringify({ ok: false, error: "INPUT_NOT_FOUND", detail: "Dia has no open windows" });
  }

  var textArea = null;
  var targetWindow = null;
  var bubbles = 0;
  for (var w = 0; w < windows.length; w++) {
    var inspected = inspectWindowTextAreas(windows[w]);
    if (inspected.textArea) {
      textArea = inspected.textArea;
      bubbles = inspected.bubbles;
      targetWindow = windows[w];
      break;
    }
  }
  if (!textArea) {
    return JSON.stringify({ ok: false, error: "INPUT_NOT_FOUND", detail: "No writable AXTextArea found in Dia windows" });
  }

  // Write directly via AXValue (never simulate typing keystrokes) to preserve Chinese/Unicode/JSON verbatim.
  var valAttr = getAttr(textArea, "AXValue");
  valAttr.value = promptText;
  delay(0.05);

  var readback = "";
  try { readback = unwrapStr(textArea.value()); } catch (e) {}
  if (readback !== promptText) {
    focusTextArea(textArea);
    valAttr.value = promptText;
    delay(0.05);
  }

  focusTextArea(textArea);

  var submitMethod = "cg_return";
  var sendBtn = findSendButton(textArea, targetWindow);
  if (sendBtn) {
    try {
      sendBtn.actions.byName("AXPress").perform();
      submitMethod = "ax_send_button";
    } catch (e) {
      if (bubbles < 2) {
        postKeyCodeToPid(pid, 125); // Down -> select Chat row in unified bar
        delay(0.2);
        postReturnKeyToPid(pid);
        submitMethod = "cg_down_return";
      } else {
        postReturnKeyToPid(pid);
        submitMethod = "cg_return";
      }
    }
  } else if (bubbles < 2) {
    // Fresh unified bar: Down selects the Chat row, then Return submits to chat.
    postKeyCodeToPid(pid, 125);
    delay(0.2);
    postReturnKeyToPid(pid);
    submitMethod = "cg_down_return";
  } else {
    postReturnKeyToPid(pid);
  }

  delay(0.18);
  var remaining = "";
  try { remaining = unwrapStr(textArea.value()); } catch (e) {}
  if (remaining === promptText) {
    // Fallback: if AXPress didn't submit, try Return key; if Return didn't submit, try Send button.
    if (submitMethod === "ax_send_button") {
      postReturnKeyToPid(pid);
      submitMethod = "ax_send_button+cg_return";
    } else if (sendBtn) {
      try {
        sendBtn.actions.byName("AXPress").perform();
        submitMethod = submitMethod + "+ax_send_button";
      } catch (e) {}
    }
  }

  return JSON.stringify({
    ok: true,
    method: submitMethod,
    bubbles: bubbles,
    pid: pid,
    length: promptText.length,
  });
}
run();
`

export async function checkDiaEnvironment({
  signal,
  timeoutMs = 10000,
  bundleId = DIA_BUNDLE_ID,
  platform = process.platform,
  execOsascript = runOsascript,
} = {}) {
  if (platform !== "darwin") {
    throw new DiaPlatformError(platform)
  }

  const res = await execOsascript(CHECK_ENV_JXA, {
    signal,
    timeoutMs,
    env: { DIA_BRIDGE_BUNDLE_ID: bundleId },
  })

  if (res.code !== 0) {
    if (isAccessibilityErrorText(res.stderr)) {
      throw new DiaAccessibilityError(res.stderr)
    }
    throw new DiaBridgeError(
      "ENV_CHECK_FAILED",
      `Failed to inspect Dia process state: ${res.stderr || `osascript exited with code ${res.code}`}`,
    )
  }

  let parsed
  try {
    parsed = JSON.parse(res.stdout)
  } catch (err) {
    throw new DiaBridgeError(
      "ENV_CHECK_PARSE_FAILED",
      `Unexpected response from Dia environment check: ${res.stdout}`,
      { cause: err },
    )
  }

  if (!parsed.running) {
    throw new DiaNotRunningError(bundleId)
  }
  if (!parsed.trusted) {
    throw new DiaAccessibilityError()
  }

  return parsed
}

export async function submitPromptViaAX(
  prompt,
  {
    signal,
    timeoutMs = 15000,
    bundleId = DIA_BUNDLE_ID,
    execOsascript = runOsascript,
  } = {},
) {
  const promptFile = path.join(
    os.tmpdir(),
    `dia-bridge-prompt-${process.pid}-${crypto.randomBytes(8).toString("hex")}.txt`,
  )

  await fs.writeFile(promptFile, prompt, { encoding: "utf8", mode: 0o600 })

  try {
    const res = await execOsascript(SUBMIT_PROMPT_JXA, {
      signal,
      timeoutMs,
      env: {
        DIA_BRIDGE_BUNDLE_ID: bundleId,
        DIA_BRIDGE_PROMPT_FILE: promptFile,
      },
    })

    if (res.code !== 0) {
      if (isAccessibilityErrorText(res.stderr)) {
        throw new DiaAccessibilityError(res.stderr)
      }
      throw new DiaBridgeError(
        "AX_SUBMIT_FAILED",
        `Failed to submit prompt to Dia via Accessibility: ${res.stderr || `osascript exited with code ${res.code}`}`,
      )
    }

    let parsed
    try {
      parsed = JSON.parse(res.stdout)
    } catch (err) {
      throw new DiaBridgeError(
        "AX_SUBMIT_PARSE_FAILED",
        `Unexpected response from AX submit script: ${res.stdout}`,
        { cause: err },
      )
    }

    if (!parsed.ok) {
      if (parsed.error === "ACCESSIBILITY_DENIED") {
        throw new DiaAccessibilityError(parsed.detail)
      }
      if (parsed.error === "DIA_NOT_RUNNING") {
        throw new DiaNotRunningError(bundleId)
      }
      if (parsed.error === "INPUT_NOT_FOUND") {
        throw new DiaInputNotFoundError(parsed.detail)
      }
      throw new DiaBridgeError(
        parsed.error || "AX_SUBMIT_FAILED",
        `Dia AX submission failed (${parsed.error || "unknown"})${parsed.detail ? `: ${parsed.detail}` : ""}`,
      )
    }

    return parsed
  } finally {
    await fs.unlink(promptFile).catch(() => {})
  }
}
