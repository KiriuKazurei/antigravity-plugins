# Antigravity 长期与犯错记忆库 (`antigravity-memory`)

面向 Antigravity 的**零补丁原生 Sidecar** 双类持久化记忆插件（`sidecar-mcp`）：

- **长期记忆（Long-Term Memory）**：记录用户的开发工作流偏好（如门禁审查、分 Phase 推进、先主干后测试）、架构习惯与沟通风格；支持一键生成 `AGENTS.md` 改进建议草稿，也支持通过独立 `RP 档案` 作为角色扮演与剧情事件记忆库。
- **犯错记忆（Mistake Memory）**：沉淀开发过程中 Agent 犯错或用户纠偏后的根因与避坑规则，结合 `PostToolUse` 报错捕获与 `PreInvocation` 本地混合 RAG（SQLite FTS5 + BM25 + 中英文 2-gram + 报错指纹加权，预留可选 Embedding API），在后续开发中自动关联唤醒，避免重复踩坑。
- **原生右侧栏面板（Sidecar `AUX_PANE`）**：通过 Antigravity 官方 `sidecar_sdk` 原生注册到右侧栏 `+ > 记忆库`（或点击对话胶囊 `[记忆库](sidecar://antigravity-memory/memory_panel/)`），零 `app.asar` 补丁、支持原生拖拽与多标签页零重叠，内部复用 `memory_core.py --daemon` 与 60 秒空闲自动休眠。

## 数据目录

默认存储在 `~/.gemini/memory/`（可通过环境变量 `AGY_MEMORY_HOME` 自定义）：
- `long_term/*.md`：长期习惯记忆
- `mistakes/*.md`：犯错避坑记忆
- `rp/<profile_id>/*.md`：各 RP 档案剧情记忆
- `.index/memory.db`：SQLite + FTS5 检索引擎索引（可随时重建）
