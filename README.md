# dia-bridge

[![M8ven Score](https://m8ven.ai/badge/mcp/dabinbinah/dia-bridge)](https://m8ven.ai/mcp/dabinbinah/dia-bridge?s=readme)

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
