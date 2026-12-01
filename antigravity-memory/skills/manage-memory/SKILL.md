---
name: manage-memory
description: 管理与检索 Antigravity 长期记忆（开发习惯、架构偏好、说话风格、AGENTS.md 建议与 RP 剧情档案）和犯错记忆（踩坑复盘与 RAG 避坑唤醒）。当用户要求记住某个习惯、沉淀踩坑教训、查询历史避坑经验、生成 AGENTS.md 改进建议或管理 RP 剧情记忆时使用。
---

# Antigravity 长期与犯错记忆库使用指南

本插件以 `~/.gemini/memory/` 下的 Markdown（YAML Frontmatter）作为可读真相源，配合 SQLite FTS5 + BM25 + 中英文 2-gram + 报错指纹加权（及可选 Embedding API）实现毫秒级本地 RAG 检索与生命周期自动唤醒，并通过 Antigravity 原生 Sidecar 右侧栏面板（`+ > 记忆库` 或 `[记忆库](sidecar://antigravity-memory/memory_panel/)`）提供可视化管理。

## 可用 MCP 工具

1. `mem_search`：混合检索记忆。遇到陌生报错或开始新模块前，可传入 `query` 和 `error_hint` 主动检索历史犯错记忆与用户习惯。
2. `mem_add`：沉淀新记忆。
   - `kind: "long_term"`：记录工作流习惯（`workflow`）、架构偏好（`architecture`）、沟通风格（`style`）。
   - `kind: "mistake"`：记录 Agent 犯错或用户纠偏（`bug` / `decision`），务必填写 `error_signature`（报错关键字/异常名/命令特征）与 `severity`（`low` / `medium` / `high`），以便后续报错时精准唤醒。
   - `kind: "rp"`：记录 RP 世界观（`world`）、角色状态（`character`）、事件节点（`event`），需指定 `rp_profile`。
3. `mem_update`：更新记忆正文、追加复盘记录（`append_content`）、置顶（`pinned: true`）或将 `candidate` 转正为 `active`。
4. `mem_delete`：归档（默认移至 `.archive/`）或彻底删除无效记忆。
5. `mem_list`：查看记忆清单、待确认队列与分类统计。
6. `mem_suggest_agents`：汇总高置信度长期记忆与高频犯错避坑条款，生成 `AGENTS.md` 改进建议草稿（只读输出，供用户手动决定是否合并）。
7. `mem_rp_profile`：列出、创建、激活、关闭 RP 档案，或导出剧情时间线。
8. `mem_open_panel`：打开记忆库可视化面板。

## 沉淀高质量记忆的原则

- **宁精勿滥**：不记录一次性调试日志或临时文件路径；只沉淀可复用的习惯、架构约束、可防复发的踩坑教训和关键 RP 节点。
- **先查重再合并**：`mem_add` 会返回 `similar_existing` 相似提醒；若已有同类记忆，优先用 `mem_update`（`append_content`）迭代补充，而不是制造重复条目。
- **善用待确认队列**：当只是从对话中侧面观察到用户习惯、尚未 100% 确定时，写入 `status: "candidate"`，用户可在侧边栏「待确认」Tab 一键转正或忽略。
