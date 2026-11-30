---
name: dia
description: 直接调用本地 Dia 浏览器内置 AI（dia_ask）回答用户问题。输入 /dia <问题> 即可一键提问 Dia，也可查历史回复（dia_get_chat_history）或自检状态（dia_status）。
---

# /dia — 向 Dia 浏览器 AI 提问

当用户使用 `/dia <问题>` 或要求向 Dia 提问时，按以下步骤执行：

- `/dia status` 只调用 `dia_status`；`/dia history` 只调用 `dia_get_chat_history`。
- 提问时只提交一次 `dia_ask`（或 `dia-bridge_dia_ask`），把用户问题原样传给 `prompt`。本机 DSH 且工具支持 `deliverArtifacts` 时，传 `deliverArtifacts: true, timeoutMs: 30000`。远程 MCP 不使用宿主机文件路径；旧工具不传新参数。
- 普通文字直接回复。若工具返回 `{answer, files}`，**在本轮自动展示作品再结束**，无需用户另发指令。将 `files` 中的 `path` 作为原件调用 DSH `present({files:[{path,description}, …]})`；有 `preview` 时在最终回复中嵌入 `![作品预览](<完整 preview 路径>)`。没有预览也要交付原件。无 `present` 时用可点击的 Markdown 文件链接。只使用返回的文件字段；不要从回答正文猜路径、全盘搜索或自动执行作品。宿主机路径在当前客户端不可访问时如实说明。
- 若本机等待超时且工具支持 `waitOnly`，自动用**相同 prompt**、`deliverArtifacts: true, waitOnly: true, timeoutMs: 30000` 继续等，最多再等四次。用户取消、没有匹配的待处理请求或超过次数就停下并说明状态。不要重新提交、不要用历史记录冒充本轮作品。
- 若报权限或未运行错误，调用一次 `dia_status` 并说明修复方法。
