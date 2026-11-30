import { spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  DiaAbortedError,
  DiaBridgeError,
  DiaInputNotFoundError,
  DiaNotRunningError,
  DiaPlatformError,
  DiaTimeoutError,
} from "./errors.mjs"

export const DIA_PROCESS_NAME = "Dia"

export function runPowerShell(script, { signal, timeoutMs = 15000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DiaAbortedError(signal.reason))
      return
    }

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, ...env },
      },
    )

    let stdout = ""
    let stderr = ""
    let settled = false
    let killTimer = null

    const terminate = () => {
      if (child.killed || child.exitCode !== null) return
      try {
        child.kill("SIGTERM")
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        if (child.exitCode !== null) return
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
            reject(
              new DiaTimeoutError(timeoutMs, "communicating with Dia via Windows UI Automation"),
            )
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
      reject(
        new DiaBridgeError(
          "POWERSHELL_SPAWN_FAILED",
          `Failed to run powershell.exe: ${err.message}`,
          { cause: err },
        ),
      )
    })

    child.on("close", (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })

    child.stdin.end(`${script}\n`, "utf8")
  })
}

function parseJsonOutput(stdout) {
  if (!stdout) throw new Error("Empty output")
  try {
    return JSON.parse(stdout)
  } catch {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(lines[i])
      } catch {
        // try previous line
      }
    }
    throw new Error("No valid JSON found in output")
  }
}

const CHECK_ENV_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$processName = if ($env:DIA_BRIDGE_PROCESS_NAME) { $env:DIA_BRIDGE_PROCESS_NAME } else { 'Dia' }
$procs = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
$pids = @($procs | ForEach-Object { $_.Id })
$result = @{
  running = ($procs.Count -gt 0)
  processName = $processName
  pids = $pids
}
Write-Output ($result | ConvertTo-Json -Compress)
`

const SUBMIT_PROMPT_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

  function Emit-Json($obj) {
    Write-Output ($obj | ConvertTo-Json -Compress)
  }

  function Get-WritableInput($win) {
    $editCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit
    )
    $docCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Document
    )
    $typeCond = [System.Windows.Automation.OrCondition]::new(
      [System.Windows.Automation.Condition[]]@($editCond, $docCond)
    )
    $enabledCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::IsEnabledProperty,
      $true
    )
    $cond = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.Condition[]]@($typeCond, $enabledCond)
    )

    $found = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    if (-not $found -or $found.Count -eq 0) {
      return $null
    }

    $candidates = @()
    for ($i = 0; $i -lt $found.Count; $i++) {
      $el = $found.Item($i)
      try {
        $patternObj = $null
        if (-not $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$patternObj)) {
          continue
        }
        $vp = [System.Windows.Automation.ValuePattern]$patternObj
        if ($vp.Current.IsReadOnly) {
          continue
        }
        $name = ""
        $autoId = ""
        $helpText = ""
        $className = ""
        $isOffscreen = $false
        $ctrlType = $el.Current.ControlType
        try { $name = [string]$el.Current.Name } catch {}
        try { $autoId = [string]$el.Current.AutomationId } catch {}
        try { $helpText = [string]$el.Current.HelpText } catch {}
        try { $className = [string]$el.Current.ClassName } catch {}
        try { $isOffscreen = [bool]$el.Current.IsOffscreen } catch {}

        if ($isOffscreen) {
          continue
        }

        $label = "$name $autoId $helpText $className"
        if ($label -match '(address|url|omnibox|location\\s*bar|search\\s*bar|\\u5730\\u5740|\\u7f51\\u5740)') {
          continue
        }

        $score = 100
        if ($ctrlType -eq [System.Windows.Automation.ControlType]::Document) { $score += 10 }
        if ($label -match '(chat|ask|prompt|message|assistant|dia)') { $score += 30 }

        $candidates += [PSCustomObject]@{
          Element = $el
          Pattern = $vp
          Score = $score
          Index = $i
        }
      } catch {}
    }

    if ($candidates.Count -eq 0) {
      return $null
    }

    $best = $candidates | Sort-Object -Property @{ Expression = 'Score'; Descending = $true }, @{ Expression = 'Index'; Ascending = $true } | Select-Object -First 1
    return $best
  }

  function Find-SendButton($inputEl, $win) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $rootEl = [System.Windows.Automation.AutomationElement]::RootElement
    $roots = @()
    try {
      $p1 = $walker.GetParent($inputEl)
      if ($p1 -and -not [System.Windows.Automation.Automation]::Compare($p1, $win) -and -not [System.Windows.Automation.Automation]::Compare($p1, $rootEl)) {
        $roots += $p1
        try {
          $p2 = $walker.GetParent($p1)
          if ($p2 -and -not [System.Windows.Automation.Automation]::Compare($p2, $win) -and -not [System.Windows.Automation.Automation]::Compare($p2, $rootEl)) {
            $roots += $p2
          }
        } catch {}
      }
    } catch {}
    $roots += $win

    $btnTypeCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button
    )
    $btnEnabledCond = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::IsEnabledProperty,
      $true
    )
    $btnCond = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.Condition[]]@($btnTypeCond, $btnEnabledCond)
    )

    $labelPattern = '(send|submit|ask|arrow\\.up|\\u53d1\\u9001|\\u63d0\\u4ea4)'
    foreach ($root in $roots) {
      try {
        $buttons = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
        if (-not $buttons) { continue }
        for ($i = 0; $i -lt $buttons.Count; $i++) {
          $btn = $buttons.Item($i)
          try {
            $label = "$([string]$btn.Current.Name) $([string]$btn.Current.HelpText) $([string]$btn.Current.AutomationId)"
            if ($label -match $labelPattern) {
              $invObj = $null
              if ($btn.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invObj)) {
                return [PSCustomObject]@{
                  Element = $btn
                  Pattern = [System.Windows.Automation.InvokePattern]$invObj
                }
              }
            }
          } catch {}
        }
      } catch {}
    }
    return $null
  }

  function Test-InputFocused($inputEl) {
    try {
      if ($inputEl.Current.HasKeyboardFocus) {
        return $true
      }
    } catch {}
    try {
      $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
      if ($focused -and [System.Windows.Automation.Automation]::Compare($focused, $inputEl)) {
        return $true
      }
    } catch {}
    return $false
  }

  function Send-EnterKey($inputEl) {
    try {
      $inputEl.SetFocus()
      Start-Sleep -Milliseconds 60
      if (-not (Test-InputFocused $inputEl)) {
        return $false
      }
      [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
      return $true
    } catch {
      return $false
    }
  }

  $processName = if ($env:DIA_BRIDGE_PROCESS_NAME) { $env:DIA_BRIDGE_PROCESS_NAME } else { 'Dia' }
  $promptPath = $env:DIA_BRIDGE_PROMPT_FILE
  $targetPidRaw = $env:DIA_BRIDGE_TARGET_PID

  if (-not $promptPath -or -not (Test-Path -LiteralPath $promptPath)) {
    Emit-Json @{ ok = $false; error = 'PROMPT_READ_FAILED'; detail = 'Prompt file missing' }
    exit 0
  }

  $promptText = [System.IO.File]::ReadAllText($promptPath, [System.Text.UTF8Encoding]::new($false))

  $procs = @()
  if ($targetPidRaw) {
    $parsedPid = [int]$targetPidRaw
    $procs = @(Get-Process -Id $parsedPid -ErrorAction SilentlyContinue)
  } else {
    $procs = @(Get-Process -Name $processName -ErrorAction SilentlyContinue)
  }

  if ($procs.Count -eq 0) {
    Emit-Json @{ ok = $false; error = 'DIA_NOT_RUNNING' }
    exit 0
  }

  # Prioritize processes that own a main window handle
  $orderedProcs = @($procs | Sort-Object -Property @{ Expression = { $_.MainWindowHandle -ne [IntPtr]::Zero }; Descending = $true })
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $windows = @()
  $seenHandles = @{}

  foreach ($p in $orderedProcs) {
    try {
      $pidCond = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
        [int]$p.Id
      )
      $foundWins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
      if ($foundWins) {
        for ($i = 0; $i -lt $foundWins.Count; $i++) {
          $w = $foundWins.Item($i)
          $hwnd = 0
          try { $hwnd = [int]$w.Current.NativeWindowHandle } catch {}
          if ($hwnd -ne 0 -and $seenHandles.ContainsKey($hwnd)) { continue }
          if ($hwnd -ne 0) { $seenHandles[$hwnd] = $true }
          $windows += [PSCustomObject]@{ Window = $w; Pid = $p.Id }
        }
      }
    } catch {}
  }

  if ($windows.Count -eq 0) {
    Emit-Json @{ ok = $false; error = 'INPUT_NOT_FOUND'; detail = 'Dia has no open windows' }
    exit 0
  }

  $target = $null
  $targetWin = $null
  $targetPid = $orderedProcs[0].Id
  foreach ($entry in $windows) {
    $foundInput = Get-WritableInput $entry.Window
    if ($foundInput) {
      $target = $foundInput
      $targetWin = $entry.Window
      $targetPid = $entry.Pid
      break
    }
  }

  if (-not $target) {
    Emit-Json @{ ok = $false; error = 'INPUT_NOT_FOUND'; detail = 'No writable Edit/Document control supporting ValuePattern found in Dia windows' }
    exit 0
  }

  $inputEl = $target.Element
  $valPattern = $target.Pattern

  # Write directly via ValuePattern.SetValue (never simulate typing keystrokes) to preserve Unicode/Chinese/JSON verbatim.
  $valPattern.SetValue($promptText)
  Start-Sleep -Milliseconds 50

  $readback = ''
  try { $readback = [string]$valPattern.Current.Value } catch {}
  $normPrompt = $promptText -replace "\`r\`n", "\`n"
  $normReadback = $readback -replace "\`r\`n", "\`n"

  if (-not [string]::Equals($normReadback, $normPrompt, [StringComparison]::Ordinal)) {
    try { $inputEl.SetFocus() } catch {}
    Start-Sleep -Milliseconds 50
    $valPattern.SetValue($promptText)
    Start-Sleep -Milliseconds 50
    try { $readback = [string]$valPattern.Current.Value } catch {}
    $normReadback = $readback -replace "\`r\`n", "\`n"
  }

  if (-not [string]::Equals($normReadback, $normPrompt, [StringComparison]::Ordinal)) {
    Emit-Json @{
      ok = $false
      error = 'VALUE_WRITE_MISMATCH'
      detail = "Target input value did not match prompt after ValuePattern.SetValue (expected $($normPrompt.Length) chars, got $($normReadback.Length) chars)"
    }
    exit 0
  }

  $submitMethod = $null
  $sendBtn = Find-SendButton $inputEl $targetWin
  if ($sendBtn) {
    try {
      $sendBtn.Pattern.Invoke()
      $submitMethod = 'uia_invoke_button'
    } catch {
      Emit-Json @{ ok = $false; error = 'SUBMIT_UNCONFIRMED'; detail = 'Could not confirm Send. Check Dia before retrying.' }
      exit 0
    }
  }

  if (-not $submitMethod) {
    if (Send-EnterKey $inputEl) {
      $submitMethod = 'sendkeys_enter'
    } else {
      Emit-Json @{
        ok = $false
        error = 'FOCUS_FAILED'
        detail = 'Target input did not receive keyboard focus before sending Enter'
      }
      exit 0
    }
  }

  Emit-Json @{
    ok = $true
    method = $submitMethod
    pid = $targetPid
    length = $promptText.Length
    readbackMatched = $true
  }
`

export async function checkDiaEnvironmentWindows({
  signal,
  timeoutMs = 10000,
  processName = DIA_PROCESS_NAME,
  platform = process.platform,
  execPowerShell = runPowerShell,
} = {}) {
  if (platform !== "win32") {
    throw new DiaPlatformError(platform)
  }

  const res = await execPowerShell(CHECK_ENV_PS, {
    signal,
    timeoutMs,
    env: { DIA_BRIDGE_PROCESS_NAME: processName },
  })

  if (res.code !== 0) {
    throw new DiaBridgeError(
      "ENV_CHECK_FAILED",
      `Failed to inspect Dia process state on Windows: ${res.stderr || `powershell.exe exited with code ${res.code}`}`,
    )
  }

  let parsed
  try {
    parsed = parseJsonOutput(res.stdout)
  } catch (err) {
    throw new DiaBridgeError(
      "ENV_CHECK_PARSE_FAILED",
      `Unexpected response from Windows Dia environment check: ${res.stdout}`,
      { cause: err },
    )
  }

  if (!parsed.running) {
    throw new DiaNotRunningError(processName)
  }

  return parsed
}

export async function submitPromptViaUIA(
  prompt,
  {
    signal,
    timeoutMs = 15000,
    processName = DIA_PROCESS_NAME,
    targetPid = null,
    execPowerShell = runPowerShell,
  } = {},
) {
  const promptFile = path.join(
    os.tmpdir(),
    `dia-bridge-prompt-${process.pid}-${crypto.randomBytes(8).toString("hex")}.txt`,
  )

  await fs.writeFile(promptFile, prompt, { encoding: "utf8", mode: 0o600 })

  try {
    const env = {
      DIA_BRIDGE_PROCESS_NAME: processName,
      DIA_BRIDGE_PROMPT_FILE: promptFile,
    }
    if (targetPid !== null && targetPid !== undefined) {
      env.DIA_BRIDGE_TARGET_PID = String(targetPid)
    }

    const res = await execPowerShell(SUBMIT_PROMPT_PS, {
      signal,
      timeoutMs,
      env,
    })

    if (res.code !== 0) {
      throw new DiaBridgeError(
        "UIA_SUBMIT_FAILED",
        `Failed to submit prompt to Dia via Windows UI Automation: ${res.stderr || `powershell.exe exited with code ${res.code}`}`,
      )
    }

    let parsed
    try {
      parsed = parseJsonOutput(res.stdout)
    } catch (err) {
      throw new DiaBridgeError(
        "UIA_SUBMIT_PARSE_FAILED",
        `Unexpected response from Windows UIA submit script: ${res.stdout}`,
        { cause: err },
      )
    }

    if (!parsed.ok) {
      if (parsed.error === "DIA_NOT_RUNNING") {
        throw new DiaNotRunningError(processName)
      }
      if (parsed.error === "INPUT_NOT_FOUND") {
        throw new DiaInputNotFoundError(parsed.detail)
      }
      throw new DiaBridgeError(
        parsed.error || "UIA_SUBMIT_FAILED",
        `Dia Windows UIA submission failed (${parsed.error || "unknown"})${parsed.detail ? `: ${parsed.detail}` : ""}`,
      )
    }

    return parsed
  } finally {
    await fs.unlink(promptFile).catch(() => {})
  }
}
