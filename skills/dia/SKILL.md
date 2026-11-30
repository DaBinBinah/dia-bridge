---
name: dia
description: 直接调用本地 Dia 浏览器内置 AI（dia_ask）回答用户问题。输入 /dia <问题> 即可一键提问 Dia，也可查历史回复（dia_get_chat_history）或自检状态（dia_status）。
---

# /dia — 向 Dia 浏览器 AI 提问

当用户使用 `/dia <问题>` 或要求向 Dia 提问时，按以下步骤执行：

1. 直接调用 `dia_ask`（若带命名空间则为 `dia-bridge_dia_ask`），把用户 `/dia` 后面的完整问题作为 `prompt` 原样传入，不要擅自改写或截断用户问题。
2. 等待工具返回后，直接把 Dia 的回复清晰呈现给用户（无需额外啰嗦说明，也不要自行编造回答）。
3. 如果用户只输入了 `/dia status` 或询问连接状态，调用 `dia_status`。
4. 如果用户输入了 `/dia history` 或想看最近回答，调用 `dia_get_chat_history`。
5. 若调用报权限或未运行错误，先调用一次 `dia_status` 并将具体原因与修复提示简洁告诉用户。
6. 若 `dia_ask` 返回超时（TIMEOUT），说明 Dia 可能仍在生成长回答或交互式内容，不要反复重复提问；直接告知用户 Dia 仍在生成中，或稍等片刻后调用 `dia_get_chat_history` 读取结果。
