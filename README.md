# dia-bridge

[![M8ven Score](https://m8ven.ai/badge/mcp/dabinbinah-dia-bridge-gxnj6d?v=882badd7f2fdf117a097976e3caf194)](https://m8ven.ai/mcp/dabinbinah-dia-bridge-gxnj6d?s=readme)

> **先说清楚**：这是一套基于 **MCP** 的桥接方案，不是纯网络协议反代。因为目前 Dia 只有 macOS 和 Windows 桌面端（没有 Linux 版），所以跑 Dia 的机器必须是桌面系统——**当前版本已支持 macOS 与 Windows**，Linux 电脑可以把服务跑在 Mac 或 Windows 宿主机上，再通过 SSH 隧道或 Tailscale 远程连过来用。

## 3 步快速上手

1. **安装插件**：在 Magpie 发现页搜 `dia-bridge` 点安装，或运行 `magpie plugin add dia-bridge`（也可直接打开 `magpie://plugin?name=dia-bridge`）。
2. **开 Dia + 授权**：保持 Dia 浏览器打开（放后台即可，不要最小化）；macOS 在 **系统设置 → 隐私与安全性 → 辅助功能** 中勾选 **Magpie**（Windows 无需额外授权）。
3. **直接在 Agent 里用**：在已接入 Magpie 的 Claude Code / Codex / OpenCode 对话中直接说：
   - 「用 `dia-bridge_dia_status` 检查一下 Dia 状态」→ 返回 `ok: true` 即就绪
   - 「用 `dia-bridge_dia_ask` 问 Dia：……」（等待约 15～30 秒拿回完整回答）
   - 「用 `dia-bridge_dia_get_chat_history` 看最近回答」（直读本地日志，秒返回）

### 可选：一键装 `/dia` 快捷指令（不用每次打长句子）

想直接在对话里输入 `/dia 你的问题`、`/dia status`、`/dia history`，把本仓库自带的 [`skills/dia/SKILL.md`](skills/dia/SKILL.md) 复制到你的客户端技能目录即可：

```bash
# DeepSeek Harness (DSH)
mkdir -p ~/.dsh/skills/dia && curl -fsSL https://raw.githubusercontent.com/DaBinBinah/dia-bridge/v0.2.9/skills/dia/SKILL.md -o ~/.dsh/skills/dia/SKILL.md

# Claude Code / Codex / OpenCode（如使用 ~/.claude/skills 或 ~/.agents/skills）
mkdir -p ~/.claude/skills/dia && curl -fsSL https://raw.githubusercontent.com/DaBinBinah/dia-bridge/v0.2.9/skills/dia/SKILL.md -o ~/.claude/skills/dia/SKILL.md
```

Windows PowerShell（DSH）：

```powershell
$skill = Join-Path $HOME '.dsh\skills\dia'
New-Item -ItemType Directory -Force -Path $skill | Out-Null
Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/DaBinBinah/dia-bridge/v0.2.9/skills/dia/SKILL.md' -OutFile (Join-Path $skill 'SKILL.md')
```

**在同一台电脑的 DSH 里收作品**：更新插件和上面的 `/dia` 技能后，直接输入 `/dia 画一只骑车的鹈鹕`。技能会把本轮生成的 HTML、图片或 PDF 交给 DSH 的 `present` 工具；图片直接内嵌，HTML 保留可打开的原件。对于带内嵌 SVG 的 HTML 插画，若本机有 Chrome 或 Edge，还会生成静态 PNG 预览。没有浏览器、不支持快照或渲染超时，仍会附原件，不自动执行页面脚本。预览缓存在 `~/.cache/dia-bridge/previews`，可以删除。源文件要保留；客户端权限须允许打开本机文件。远程 MCP 没有共享文件系统时不支持此本地交付模式。

**本机 DSH 确定性交付（Cordis profile）**：将本地 Dia 的 MCP 注册项**替换**为下面的插件项，不要同时保留两个提交入口。`name` 使用当前安装的绝对路径（Windows 可用 `C:/...`）。重载 profile 后 `/dia` 只需调用一次 `dia_ask_and_present`：它使用与 MCP 相同的本地桥接器，超时只续等，并在返回前通过当前会话的工具执行器调用原生 `present`。它不扫描目录，不解析回答里的路径，也不会绕过宿主权限。缺少 `present` 时会在提交前报错。

```yaml
- insert:
    - id: dia-local-delivery
      name: "/absolute/path/to/dia-bridge/src/dsh-delivery.mjs"
```

桌面选择**标准 (Standard)** preset。仅接受 `run_code` 的 PTC 执行器不允许插件直接调度 `present`，本适配器在提交前即停止；需要 PTC 的客户端请保留 MCP 接入。默认 headless 没有 `present`，可在同一 `insert` 下增添 `id: dia-native-present`、`name: '@deepseek-ai/dsh-tool-present'`。其他 MCP 客户端和远程使用者不加载此本机适配器。

A Magpie (`kind: "tools"`) / OpenCode plugin that exposes the locally running **Dia** browser AI assistant (macOS `company.thebrowser.dia` / Windows `Dia`) to Claude Code, Codex, OpenCode, and other MCP-capable agents via a single `dia_ask(prompt)` tool.

> **Terms of Service & Account Risk Warning / 风险提示**
>
> This plugin drives the Dia desktop application outside its official interactive workflow via macOS Accessibility or Windows UI Automation. Automated or programmatic use of Dia may violate The Browser Company's Terms of Service and carries a risk of rate-limiting, feature restriction, or account suspension. Use it solely with your own local Dia installation and at your own risk.
>
> 本插件通过 macOS 辅助功能或 Windows UI Automation 在官方交互界面之外调用 Dia，可能违反 Dia / The Browser Company 的服务条款，存在触发风控或账号被封禁的风险。请仅在个人本地环境谨慎使用，风险自负。

## Why Native UI Automation (macOS AX / Windows UIA)?

- Dia's AI backend (`https://ai-service.diabrowser.engineering/claude/messages`) requires proprietary **BCNY** application-layer encryption (plaintext Anthropic JSON returns HTTP `400`). BCNY has not been reverse-engineered.
- Dia's local `agent-server` IPC socket enforces a single-client lock (`409 Already connected`, held by Dia itself) and delegates all BCNY-encrypted LLM requests back to Dia.
- Dia's AI panel is native desktop UI rather than a standard web page (`chrome://assistant/...` is an empty `Placeholder WebUI`), so CDP / browser extensions cannot access it.
- Native OS UI Automation — macOS Accessibility (`AXValue` direct write) and Windows UI Automation (`.NET UIAutomationClient` `ValuePattern.SetValue` direct write) — is therefore the only non-invasive path that works without disabling SIP, re-signing `Dia.app`, or simulating keystrokes.

## How It Works

1. **Single-request mutex (`src/mutex.mjs`)**: Serializes all calls in-process and across processes via a PID-aware lockfile, honoring `AbortSignal` and timeouts while queued.
2. **Environment verification (`src/ax.mjs` / `src/win-uia.mjs`)**:
   - **macOS (`darwin`)**: Checks Dia process (`company.thebrowser.dia`) and Accessibility trust (`AXIsProcessTrusted()`).
   - **Windows (`win32`)**: Checks that the `Dia` process is running via PowerShell (`powershell.exe -NoProfile -NonInteractive -STA`).
3. **Pre-submit disk snapshot (`src/store.mjs`)**: Records byte offsets of every existing `logs/feedback.jsonl` and file states under `work/` so historical answers are never mistaken for new ones:
   - **macOS**: `~/Library/Application Support/Dia/User Data/Default/AgentServer/contexts/<uuid>/`
   - **Windows**: `%LOCALAPPDATA%\Packages\TheBrowserCompany.Dia_*\LocalCache\Local\Dia\User Data\Default\AgentServer\contexts\<uuid>\` (falls back to `%LOCALAPPDATA%\Dia\User Data\Default\AgentServer\contexts\<uuid>\`)
4. **Direct value write (`src/ax.mjs` / `src/win-uia.mjs`)**:
   - **macOS**: Locates Dia's writable `AXTextArea` and writes the prompt directly to `AXValue`.
   - **Windows**: Locates Dia's writable `ControlType.Edit` or `ControlType.Document` supporting `ValuePattern` (`IsReadOnly == false`) via `.NET UIAutomationClient`, writes the prompt directly via `ValuePattern.SetValue` (never simulating typing keystrokes, preserving Chinese/Unicode/JSON verbatim), verifies readback, focuses, and submits via `InvokePattern` on a Send/Submit button (with Enter fallback).
5. **Answer polling (`src/store.mjs`)**: Reads only newly appended bytes in `logs/feedback.jsonl` (skipping `thinking` blocks) and falls back to newly written text files in `work/`, returning the full answer once stable.

## Requirements

- **Node.js >= 18** (or Bun), zero runtime npm dependencies
- **Dia browser** running with at least one open window showing the AI chat input box
- **macOS (`darwin`)**:
  - **macOS Accessibility permission** granted to the host process running Magpie:
    1. Open **System Settings -> Privacy & Security -> Accessibility**（系统设置 -> 隐私与安全性 -> 辅助功能）
    2. Add and enable **Magpie** (or the terminal / runtime hosting `magpie`)
    3. Restart Magpie (or toggle `dia-bridge` off and back on)
- **Windows (`win32`)**:
  - Windows PowerShell (`powershell.exe`, built into Windows 10/11 and Windows Server) with `.NET UIAutomationClient` / `UIAutomationTypes` (built into Windows `.NET Framework`)
  - No extra Accessibility permission toggle is required, provided `dia-bridge` runs at the same integrity level (non-elevated) as Dia

## Installation in Magpie

```bash
magpie plugin add ./dia-bridge
```

Magpie exposes plugin tools on its built-in MCP server at `/mcp/magpie/tools` (named `dia-bridge_dia_ask`) and in the Library MCP router as `dia-bridge__dia_ask`.

Example for Claude Code:

```bash
claude mcp add --transport http magpie-tools http://127.0.0.1:3425/mcp/magpie/tools
```

## Standalone MCP Server (for Linux / Remote Clients or Direct Use)

`dia-bridge` also ships a zero-dependency standalone MCP server (`bin/dia-bridge-mcp.mjs`) that works without Magpie and defaults to a **120s** timeout (avoiding Magpie's 55s tool call cap).

### 1. Streamable HTTP Mode (macOS / Windows host → Linux / remote agents)

Start on the Mac or Windows machine running Dia:

```bash
# Localhost only (recommended with SSH tunnel)
node bin/dia-bridge-mcp.mjs --http --host 127.0.0.1 --port 3847

# Or bind to Tailscale/LAN with a Bearer token (macOS / bash)
DIA_MCP_TOKEN="your-secret-token" node bin/dia-bridge-mcp.mjs --http --host 0.0.0.0 --port 3847
```

On Windows PowerShell:

```powershell
$env:DIA_MCP_TOKEN="your-secret-token"
node bin/dia-bridge-mcp.mjs --http --host 0.0.0.0 --port 3847
```

From a Linux machine (via SSH port forward):

```bash
ssh -N -L 3847:127.0.0.1:3847 <your-mac-or-windows-host>
claude mcp add --transport http dia-bridge http://127.0.0.1:3847/mcp
```

Or with Bearer auth over Tailscale/LAN:

```bash
claude mcp add --transport http dia-bridge http://<host-ip>:3847/mcp \
  --header "Authorization: Bearer your-secret-token"
```

Health check: `GET http://127.0.0.1:3847/health` returns `{ ok, service, version, busy, queueLength }`.

### 2. Stdio Mode (direct local MCP on macOS / Windows)

```bash
claude mcp add dia-bridge -- node /path/to/dia-bridge/bin/dia-bridge-mcp.mjs --stdio
```

**Windows 上直接接 DSH，无需克隆仓库**：用普通用户打开 PowerShell，安装包并取得两个实际路径：

```powershell
npm.cmd install --global dia-bridge@0.2.9
$node = (Get-Command node.exe).Source
$entry = Join-Path (npm.cmd root --global) 'dia-bridge\bin\dia-bridge-mcp.mjs'
Get-Item $node, $entry | Select-Object -ExpandProperty FullName
```

在 DSH 的 MCP 配置中选 `stdio`，命令填第一行路径；参数分两项填：第二行路径、`--stdio`（有空格的路径也是单独一项，不加外层引号）。如果已经通过 Magpie 接入同一组工具，不要再重复添加。安装上面的 `/dia` 技能，打开已登录的 Dia 聊天输入框，再重启 DSH。先用 `/dia status` 自检，然后在新会话发 `/dia 画一张海报`。

## Tool Reference

### `dia_ask`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `string` | Yes | Prompt sent to Dia's AI assistant. |
| `timeoutMs` | `number` | No | Timeout in ms (default `50000` in Magpie / `120000` standalone, range `1000`–`300000`). |
| `deliverArtifacts` | `boolean` | No | Return verified files from this turn. Opt in only on a shared filesystem. |
| `waitOnly` | `boolean` | No | Wait for a pending identical prompt without submitting it again. |

Returns the full reply as a string by default. With `deliverArtifacts: true`, returns `{ answer, files: [{ path, preview? }] }`; `files` is empty for text-only replies. Standalone MCP includes the object as `structuredContent` and as JSON in its text block. Only use the top-level `files` for delivery, never paths supplied by `answer`.

### `dia_status` (read-only)

No parameters. Returns JSON diagnostics: platform, Dia process/permission status, mutex `busy`/`queueLength`, and whether `AgentServer/contexts` exists on disk.

### `dia_get_chat_history` (read-only)

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `limit` | `number` | No | Number of recent replies to read from local `feedback.jsonl` (default `5`, max `50`). |

Returns: JSON list of recent `{ contextId, updatedAt, answer }` entries without invoking UI automation.

### Environment Variables

- `DIA_CONTEXTS_DIR`: Override the default Dia `AgentServer/contexts` directory (useful for non-default Dia profiles or custom Windows install locations).
- `DIA_LOG_LEVEL`: Structured diagnostic log level written to `stderr` (`debug` | `info` | `warn` | `error` | `silent`, default `warn`).

## 联系与反馈 / Contact

有问题、Bug 或建议欢迎联系我的 X (Twitter)：[@yedabinbinah](https://x.com/yedabinbinah)

## License

MIT
