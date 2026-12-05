import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { _internal } from "../index.mjs"

const { createDiaBridge, winUia, store, errors } = _internal

async function makeTempDir(prefix = "dia-bridge-win-test-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

test("Windows UIA environment check: non-win32, Dia not running, PowerShell failure, parse failure, and success", async () => {
  await assert.rejects(
    () => winUia.checkDiaEnvironmentWindows({ platform: "linux" }),
    (err) =>
      err instanceof errors.DiaPlatformError &&
      err.code === "UNSUPPORTED_PLATFORM" &&
      err.message.includes("macOS") &&
      err.message.includes("Windows"),
  )

  await assert.rejects(
    () =>
      winUia.checkDiaEnvironmentWindows({
        platform: "win32",
        execPowerShell: async () => ({
          code: 0,
          stdout: JSON.stringify({ running: false, processName: "Dia", pids: [] }),
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaNotRunningError && err.code === "DIA_NOT_RUNNING",
  )

  await assert.rejects(
    () =>
      winUia.checkDiaEnvironmentWindows({
        platform: "win32",
        execPowerShell: async () => ({
          code: 1,
          stdout: "",
          stderr: "PowerShell execution failed",
        }),
      }),
    (err) => err instanceof errors.DiaBridgeError && err.code === "ENV_CHECK_FAILED",
  )

  await assert.rejects(
    () =>
      winUia.checkDiaEnvironmentWindows({
        platform: "win32",
        execPowerShell: async () => ({
          code: 0,
          stdout: "not-json",
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaBridgeError && err.code === "ENV_CHECK_PARSE_FAILED",
  )

  const ok = await winUia.checkDiaEnvironmentWindows({
    platform: "win32",
    execPowerShell: async () => ({
      code: 0,
      stdout: JSON.stringify({ running: true, processName: "Dia", pids: [4242] }),
      stderr: "",
    }),
  })
  assert.equal(ok.running, true)
  assert.deepEqual(ok.pids, [4242])
})

test("Windows UIA submitPromptViaUIA: error mapping and temp prompt file lifecycle", async () => {
  let capturedPromptFile = null
  let capturedPromptContent = null

  const res = await winUia.submitPromptViaUIA('你好 Dia {"ok":true}', {
    execPowerShell: async (_script, { env }) => {
      capturedPromptFile = env.DIA_BRIDGE_PROMPT_FILE
      capturedPromptContent = await fs.readFile(capturedPromptFile, "utf8")
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          method: "uia_invoke_button",
          pid: 1234,
          length: capturedPromptContent.length,
          readbackMatched: true,
        }),
        stderr: "",
      }
    },
  })

  assert.equal(res.ok, true)
  assert.equal(res.method, "uia_invoke_button")
  assert.equal(capturedPromptContent, '你好 Dia {"ok":true}')
  await assert.rejects(() => fs.stat(capturedPromptFile), { code: "ENOENT" })

  // DIA_NOT_RUNNING
  await assert.rejects(
    () =>
      winUia.submitPromptViaUIA("hello", {
        execPowerShell: async () => ({
          code: 0,
          stdout: JSON.stringify({ ok: false, error: "DIA_NOT_RUNNING" }),
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaNotRunningError && err.code === "DIA_NOT_RUNNING",
  )

  // INPUT_NOT_FOUND
  await assert.rejects(
    () =>
      winUia.submitPromptViaUIA("hello", {
        execPowerShell: async () => ({
          code: 0,
          stdout: JSON.stringify({
            ok: false,
            error: "INPUT_NOT_FOUND",
            detail: "No writable Edit/Document control",
          }),
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaInputNotFoundError && err.code === "INPUT_NOT_FOUND",
  )

  // Non-zero exit code still cleans up temp file
  let failedPromptFile = null
  await assert.rejects(
    () =>
      winUia.submitPromptViaUIA("hello", {
        execPowerShell: async (_script, { env }) => {
          failedPromptFile = env.DIA_BRIDGE_PROMPT_FILE
          return { code: 1, stdout: "", stderr: "boom" }
        },
      }),
    (err) => err instanceof errors.DiaBridgeError && err.code === "UIA_SUBMIT_FAILED",
  )
  await assert.rejects(() => fs.stat(failedPromptFile), { code: "ENOENT" })
})

test("Platform dispatch in createDiaBridge: unsupported platform throws DiaPlatformError mentioning macOS and Windows", async () => {
  const dir = await makeTempDir()
  try {
    const bridge = createDiaBridge({
      platform: "linux",
      contextsDir: dir,
      lockFilePath: path.join(dir, "dispatch.lock"),
    })

    await assert.rejects(
      () => bridge.ask("hello"),
      (err) =>
        err instanceof errors.DiaPlatformError &&
        err.code === "UNSUPPORTED_PLATFORM" &&
        err.message.includes("macOS") &&
        err.message.includes("Windows"),
    )
    assert.equal(bridge.mutex.isLocked, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test(
  "Platform dispatch in createDiaBridge: win32 dispatches to Windows UIA backend",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await makeTempDir()
    try {
      const bridge = createDiaBridge({
        platform: "win32",
        processName: "DiaNonExistentDispatchTest",
        contextsDir: dir,
        lockFilePath: path.join(dir, "win32-dispatch.lock"),
      })

      await assert.rejects(
        () => bridge.ask("hello", { timeoutMs: 10000 }),
        (err) =>
          err instanceof errors.DiaNotRunningError &&
          err.code === "DIA_NOT_RUNNING" &&
          err.message.includes("DiaNonExistentDispatchTest"),
      )
      assert.equal(bridge.mutex.isLocked, false)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  },
)

test("getDefaultContextsDir: env override, macOS default, Windows MSIX Packages scan, and Windows fallback", async () => {
  // 1. DIA_CONTEXTS_DIR override wins on every platform
  assert.equal(
    store.getDefaultContextsDir({
      platform: "win32",
      env: { DIA_CONTEXTS_DIR: "D:\\custom\\contexts" },
    }),
    "D:\\custom\\contexts",
  )

  // 2. macOS default unchanged
  const macDir = store.getDefaultContextsDir({
    platform: "darwin",
    env: {},
    homedir: "/Users/tester",
  })
  assert.equal(
    macDir,
    path.join(
      "/Users/tester",
      "Library",
      "Application Support",
      "Dia",
      "User Data",
      "Default",
      "AgentServer",
      "contexts",
    ),
  )

  // 3. Windows MSIX Packages scan finds TheBrowserCompany.Dia_*
  const fakeLocalAppData = await makeTempDir("dia-localappdata-")
  try {
    const msixContexts = path.join(
      fakeLocalAppData,
      "Packages",
      "TheBrowserCompany.Dia_abc123xyz",
      "LocalCache",
      "Local",
      "Dia",
      "User Data",
      "Default",
      "AgentServer",
      "contexts",
    )
    await fs.mkdir(msixContexts, { recursive: true })

    const discovered = store.getDefaultContextsDir({
      platform: "win32",
      env: { LOCALAPPDATA: fakeLocalAppData },
    })
    assert.equal(discovered, msixContexts)
  } finally {
    await fs.rm(fakeLocalAppData, { recursive: true, force: true })
  }

  // 4. Windows fallback when Packages has no TheBrowserCompany.Dia_* directory
  const emptyLocalAppData = await makeTempDir("dia-localappdata-fallback-")
  try {
    await fs.mkdir(path.join(emptyLocalAppData, "Packages", "OtherVendor.App_999"), {
      recursive: true,
    })

    const fallback = store.getDefaultContextsDir({
      platform: "win32",
      env: { LOCALAPPDATA: emptyLocalAppData },
    })
    assert.equal(
      fallback,
      path.join(emptyLocalAppData, "Dia", "User Data", "Default", "AgentServer", "contexts"),
    )
  } finally {
    await fs.rm(emptyLocalAppData, { recursive: true, force: true })
  }
})

test(
  "Live Windows PowerShell abort and timeout terminate child process cleanly",
  { skip: process.platform !== "win32" },
  async () => {
    // 1. Timeout kills long-running PowerShell
    await assert.rejects(
      () => winUia.runPowerShell("Start-Sleep -Seconds 30", { timeoutMs: 400 }),
      (err) => err instanceof errors.DiaTimeoutError && err.code === "TIMEOUT",
    )

    // 2. AbortSignal kills long-running PowerShell
    const ac = new AbortController()
    setTimeout(() => ac.abort("test abort"), 300)
    await assert.rejects(
      () => winUia.runPowerShell("Start-Sleep -Seconds 30", { timeoutMs: 10000, signal: ac.signal }),
      (err) => err instanceof errors.DiaAbortedError && err.code === "ABORTED",
    )
  },
)

test(
  "Live Windows UIA end-to-end: ValuePattern.SetValue preserves Unicode/Chinese/JSON verbatim and submits via InvokePattern",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await makeTempDir("dia-live-uia-")
    const readyFile = path.join(dir, "ready.txt")
    const submittedFile = path.join(dir, "submitted.txt")

    const winFormsScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Dia Bridge UIA Test Window'
$form.Width = 520
$form.Height = 200
$form.StartPosition = 'CenterScreen'

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'ChatInput'
$tb.AccessibleName = 'Ask Dia anything'
$tb.Width = 360
$tb.Left = 20
$tb.Top = 20

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'SendButton'
$btn.Text = 'Send'
$btn.Width = 90
$btn.Height = 36
$btn.Left = 400
$btn.Top = 20
$btn.Add_Click({
  [System.IO.File]::WriteAllText($env:DIA_TEST_SUBMITTED_FILE, $tb.Text, [System.Text.UTF8Encoding]::new($false))
  $tb.Text = ''
})

$form.Controls.Add($tb)
$form.Controls.Add($btn)
$form.Add_Shown({
  [System.IO.File]::WriteAllText($env:DIA_TEST_READY_FILE, "$PID", [System.Text.UTF8Encoding]::new($false))
})
[System.Windows.Forms.Application]::Run($form)
`

    const host = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          DIA_TEST_READY_FILE: readyFile,
          DIA_TEST_SUBMITTED_FILE: submittedFile,
        },
      },
    )
    host.stdin.end(`${winFormsScript}\n`, "utf8")

    try {
      // Wait for WinForms window to be shown
      let hostPid = null
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        try {
          const text = (await fs.readFile(readyFile, "utf8")).trim()
          if (text) {
            hostPid = Number(text)
            break
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(Number.isInteger(hostPid) && hostPid > 0, "WinForms test window failed to start")

      // Real checkDiaEnvironmentWindows should throw DiaNotRunningError for a non-existent process name
      await assert.rejects(
        () =>
          winUia.checkDiaEnvironmentWindows({
            processName: "DiaNonExistentProcessNameForTest",
            timeoutMs: 10000,
          }),
        (err) => err instanceof errors.DiaNotRunningError && err.code === "DIA_NOT_RUNNING",
      )

      const prompt = '你好 Dia {"ok":true}'
      const res = await winUia.submitPromptViaUIA(prompt, {
        targetPid: hostPid,
        timeoutMs: 15000,
      })

      assert.equal(res.ok, true)
      assert.equal(res.pid, hostPid)
      assert.equal(res.method, "uia_invoke_button")
      assert.equal(res.readbackMatched, true)

      const captured = await fs.readFile(submittedFile, "utf8")
      assert.equal(captured, prompt)
    } finally {
      try {
        host.kill()
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 150))
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
)

test(
  "Live Windows UIA end-to-end: Enter fallback submits when no Send button is present",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await makeTempDir("dia-live-uia-enter-")
    const readyFile = path.join(dir, "ready.txt")
    const submittedFile = path.join(dir, "submitted.txt")

    const winFormsScript = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Dia Bridge UIA Enter Fallback Test'
$form.Width = 420
$form.Height = 160
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'ChatInput'
$tb.Width = 360
$tb.Left = 20
$tb.Top = 20
$tb.Add_KeyDown({
  param($sender, $e)
  if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Return) {
    $e.SuppressKeyPress = $true
    [System.IO.File]::WriteAllText($env:DIA_TEST_SUBMITTED_FILE, $tb.Text, [System.Text.UTF8Encoding]::new($false))
    $tb.Text = ''
  }
})

$form.Controls.Add($tb)
$form.Add_Shown({
  $form.Activate()
  [System.IO.File]::WriteAllText($env:DIA_TEST_READY_FILE, "$PID", [System.Text.UTF8Encoding]::new($false))
})
[System.Windows.Forms.Application]::Run($form)
`

    const host = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          DIA_TEST_READY_FILE: readyFile,
          DIA_TEST_SUBMITTED_FILE: submittedFile,
        },
      },
    )
    host.stdin.end(`${winFormsScript}\n`, "utf8")

    try {
      let hostPid = null
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        try {
          const text = (await fs.readFile(readyFile, "utf8")).trim()
          if (text) {
            hostPid = Number(text)
            break
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(Number.isInteger(hostPid) && hostPid > 0, "WinForms test window failed to start")

      const prompt = '你好 Dia {"ok":true}'
      const res = await winUia.submitPromptViaUIA(prompt, {
        targetPid: hostPid,
        timeoutMs: 15000,
      })

      assert.equal(res.ok, true)
      assert.equal(res.pid, hostPid)
      assert.equal(res.method, "sendkeys_enter")
      assert.equal(res.readbackMatched, true)

      const captured = await fs.readFile(submittedFile, "utf8")
      assert.equal(captured, prompt)
    } finally {
      try {
        host.kill()
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 150))
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
)

test("Windows UIA submitPromptViaUIA: maps VALUE_WRITE_MISMATCH and FOCUS_FAILED errors", async () => {
  await assert.rejects(
    () =>
      winUia.submitPromptViaUIA("hello", {
        execPowerShell: async () => ({
          code: 0,
          stdout: JSON.stringify({
            ok: false,
            error: "VALUE_WRITE_MISMATCH",
            detail: "mismatch",
          }),
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaBridgeError && err.code === "VALUE_WRITE_MISMATCH",
  )

  await assert.rejects(
    () =>
      winUia.submitPromptViaUIA("hello", {
        execPowerShell: async () => ({
          code: 0,
          stdout: JSON.stringify({
            ok: false,
            error: "FOCUS_FAILED",
            detail: "focus not verified",
          }),
          stderr: "",
        }),
      }),
    (err) => err instanceof errors.DiaBridgeError && err.code === "FOCUS_FAILED",
  )
})

test(
  "Live Windows UIA: slow-clearing input after Invoke submits once without duplicate Enter",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await makeTempDir("dia-live-uia-slow-")
    const readyFile = path.join(dir, "ready.txt")
    const logFile = path.join(dir, "events.log")

    const winFormsScript = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Dia Bridge UIA Slow Clear Test'
$form.Width = 520
$form.Height = 200
$form.StartPosition = 'CenterScreen'

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'ChatInput'
$tb.AccessibleName = 'Ask Dia anything'
$tb.Width = 360
$tb.Left = 20
$tb.Top = 20
$tb.Add_KeyDown({
  param($sender, $e)
  if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Return) {
    $e.SuppressKeyPress = $true
    [System.IO.File]::AppendAllText($env:DIA_TEST_LOG_FILE, "enter:" + $tb.Text + "\`n", [System.Text.UTF8Encoding]::new($false))
  }
})

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'SendButton'
$btn.Text = 'Send'
$btn.Width = 90
$btn.Height = 36
$btn.Left = 400
$btn.Top = 20
$btn.Add_Click({
  [System.IO.File]::AppendAllText($env:DIA_TEST_LOG_FILE, "button:" + $tb.Text + "\`n", [System.Text.UTF8Encoding]::new($false))
})

$form.Controls.Add($tb)
$form.Controls.Add($btn)
$form.Add_Shown({
  [System.IO.File]::WriteAllText($env:DIA_TEST_READY_FILE, "$PID", [System.Text.UTF8Encoding]::new($false))
})
[System.Windows.Forms.Application]::Run($form)
`

    const host = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          DIA_TEST_READY_FILE: readyFile,
          DIA_TEST_LOG_FILE: logFile,
        },
      },
    )
    host.stdin.end(`${winFormsScript}\n`, "utf8")

    try {
      let hostPid = null
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        try {
          const text = (await fs.readFile(readyFile, "utf8")).trim()
          if (text) {
            hostPid = Number(text)
            break
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(Number.isInteger(hostPid) && hostPid > 0)

      const prompt = '你好 Dia {"ok":true}'
      const res = await winUia.submitPromptViaUIA(prompt, {
        targetPid: hostPid,
        timeoutMs: 15000,
      })
      assert.equal(res.ok, true)
      assert.equal(res.method, "uia_invoke_button")
      assert.equal(res.readbackMatched, true)

      await new Promise((r) => setTimeout(r, 350))
      const events = (await fs.readFile(logFile, "utf8")).trim().split(/\r?\n/)
      assert.deepEqual(events, [`button:${prompt}`])
    } finally {
      try {
        host.kill()
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
)

test(
  "Live Windows UIA: rejects write mismatch without clicking Send",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await makeTempDir("dia-live-uia-mismatch-")
    const readyFile = path.join(dir, "ready.txt")
    const submittedFile = path.join(dir, "submitted.txt")

    const winFormsScript = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Dia Bridge UIA Reject Write Test'
$form.Width = 520
$form.Height = 200
$form.StartPosition = 'CenterScreen'

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'ChatInput'
$tb.AccessibleName = 'Ask Dia anything'
$tb.MaxLength = 4
$tb.Width = 360
$tb.Left = 20
$tb.Top = 20
$tb.Add_TextChanged({
  if ($tb.Text.Length -gt 4) { $tb.Text = $tb.Text.Substring(0, 4) }
})

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'SendButton'
$btn.Text = 'Send'
$btn.Width = 90
$btn.Height = 36
$btn.Left = 400
$btn.Top = 20
$btn.Add_Click({
  [System.IO.File]::WriteAllText($env:DIA_TEST_SUBMITTED_FILE, $tb.Text, [System.Text.UTF8Encoding]::new($false))
})

$form.Controls.Add($tb)
$form.Controls.Add($btn)
$form.Add_Shown({
  [System.IO.File]::WriteAllText($env:DIA_TEST_READY_FILE, "$PID", [System.Text.UTF8Encoding]::new($false))
})
[System.Windows.Forms.Application]::Run($form)
`

    const host = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          DIA_TEST_READY_FILE: readyFile,
          DIA_TEST_SUBMITTED_FILE: submittedFile,
        },
      },
    )
    host.stdin.end(`${winFormsScript}\n`, "utf8")

    try {
      let hostPid = null
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        try {
          const text = (await fs.readFile(readyFile, "utf8")).trim()
          if (text) {
            hostPid = Number(text)
            break
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(Number.isInteger(hostPid) && hostPid > 0)

      await assert.rejects(
        () =>
          winUia.submitPromptViaUIA("this prompt is longer than four chars", {
            targetPid: hostPid,
            timeoutMs: 15000,
          }),
        (err) => err instanceof errors.DiaBridgeError && err.code === "VALUE_WRITE_MISMATCH",
      )

      await assert.rejects(() => fs.stat(submittedFile), { code: "ENOENT" })
    } finally {
      try {
        host.kill()
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
)

test(
  "Live Windows UIA: never writes into decoy browser address bar",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await makeTempDir("dia-live-uia-decoy-")
    const readyFile = path.join(dir, "ready.txt")
    const changedFile = path.join(dir, "addr-changed.txt")

    const winFormsScript = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Dia Bridge UIA Decoy Address Bar Test'
$form.Width = 520
$form.Height = 200
$form.StartPosition = 'CenterScreen'

$addr = New-Object System.Windows.Forms.TextBox
$addr.Name = 'OmniboxView'
$addr.AccessibleName = 'Address and search bar'
$addr.Text = 'https://example.com'
$addr.Width = 360
$addr.Left = 20
$addr.Top = 20
$addr.Add_TextChanged({
  [System.IO.File]::WriteAllText($env:DIA_TEST_CHANGED_FILE, $addr.Text, [System.Text.UTF8Encoding]::new($false))
})

$form.Controls.Add($addr)
$form.Add_Shown({
  [System.IO.File]::WriteAllText($env:DIA_TEST_READY_FILE, "$PID", [System.Text.UTF8Encoding]::new($false))
})
[System.Windows.Forms.Application]::Run($form)
`

    const host = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          DIA_TEST_READY_FILE: readyFile,
          DIA_TEST_CHANGED_FILE: changedFile,
        },
      },
    )
    host.stdin.end(`${winFormsScript}\n`, "utf8")

    try {
      let hostPid = null
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        try {
          const text = (await fs.readFile(readyFile, "utf8")).trim()
          if (text) {
            hostPid = Number(text)
            break
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(Number.isInteger(hostPid) && hostPid > 0)

      await assert.rejects(
        () =>
          winUia.submitPromptViaUIA("do not write into address bar", {
            targetPid: hostPid,
            timeoutMs: 15000,
          }),
        (err) => err instanceof errors.DiaInputNotFoundError && err.code === "INPUT_NOT_FOUND",
      )

      await assert.rejects(() => fs.stat(changedFile), { code: "ENOENT" })
    } finally {
      try {
        host.kill()
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  },
)
