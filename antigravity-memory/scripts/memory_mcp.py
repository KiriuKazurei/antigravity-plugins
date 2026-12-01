"""
Antigravity 长期与犯错记忆库 MCP Server (stdio JSON-RPC 2.0)
零第三方依赖（纯 Python 标准库），复用 memory_core.py。
UI 面板已全面升级为 Antigravity 原生 Sidecar（sidecars/memory_panel/，sidecar://antigravity-memory/memory_panel/）。

提供工具：
- mem_open_panel     : 返回记忆库统计概览与原生 Sidecar 面板打开链接
- mem_search         : 混合 RAG 检索长期记忆、犯错记忆与 RP 剧情记忆
- mem_add            : 新增长期记忆、犯错记忆或 RP 记忆
- mem_update         : 更新已有记忆内容、状态、置顶或追加复盘
- mem_delete         : 归档或永久删除指定记忆
- mem_list           : 列出记忆清单与统计概览
- mem_suggest_agents : 汇总高置信度习惯与高频避坑规则，生成 AGENTS.md 改进建议草稿
- mem_rp_profile     : 管理 RP 记忆档案（列表、新建、切换激活、关闭、时间线）
"""

import json
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import memory_core  # noqa: E402

SUPPORTED_PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
SIDECAR_PANEL_URL = "sidecar://antigravity-memory/memory_panel/"

_STORE_SINGLETON = None


def _store():
    global _STORE_SINGLETON
    cfg = memory_core.load_config()
    root = memory_core.resolve_memory_root_path(cfg)
    if _STORE_SINGLETON is None or _STORE_SINGLETON.root != root:
        _STORE_SINGLETON = memory_core.MemoryStore(root=root, cfg=cfg)
    else:
        _STORE_SINGLETON.cfg = cfg
    return _STORE_SINGLETON


def tool_mem_open_panel(args):
    store = _store()
    cfg = memory_core.load_config()
    listed = store.list_memories(limit=50)
    rp = store.manage_rp_profile("list")
    return {
        "panelUrl": SIDECAR_PANEL_URL,
        "memoryRoot": store.root,
        "activeRpProfile": cfg.get("activeRpProfile") or "",
        "stats": listed["stats"],
        "rp": rp,
    }


def tool_mem_search(args):
    store = _store()
    cfg = memory_core.load_config()
    kind = args.get("kind") or "all"
    rp_profile = args.get("rp_profile")
    if rp_profile is None and kind != "rp":
        rp_profile = cfg.get("activeRpProfile") or ""
    items = store.search_memories(
        query=args.get("query") or "",
        kind=kind,
        workspace=args.get("workspace") or "",
        rp_profile=rp_profile,
        tags=args.get("tags"),
        include_candidates=bool(args.get("include_candidates", False)),
        top_k=int(args.get("top_k") or 5),
        min_score=float(args.get("min_score") if args.get("min_score") is not None else 0.2),
        error_hint=args.get("error_hint") or "",
        use_embedding=bool(args.get("use_embedding", True)),
    )
    if items:
        store.record_hits([m["id"] for m in items])
    return {"count": len(items), "items": items}


def tool_mem_add(args):
    store = _store()
    return store.add_memory(
        title=args.get("title") or "",
        content=args.get("content") or "",
        kind=args.get("kind") or "long_term",
        category=args.get("category"),
        scope=args.get("scope"),
        workspace=args.get("workspace") or "",
        rp_profile=args.get("rp_profile") or "",
        status=args.get("status") or "active",
        confidence=float(args.get("confidence") if args.get("confidence") is not None else 0.85),
        severity=args.get("severity") or "medium",
        pinned=bool(args.get("pinned", False)),
        tags=args.get("tags"),
        error_signature=args.get("error_signature") or "",
    )


def tool_mem_update(args):
    store = _store()
    rec = store.update_memory(
        mem_id=args.get("id") or "",
        title=args.get("title"),
        content=args.get("content"),
        append_content=args.get("append_content"),
        kind=args.get("kind"),
        category=args.get("category"),
        scope=args.get("scope"),
        workspace=args.get("workspace"),
        rp_profile=args.get("rp_profile"),
        status=args.get("status"),
        confidence=args.get("confidence"),
        severity=args.get("severity"),
        pinned=args.get("pinned"),
        tags=args.get("tags"),
        error_signature=args.get("error_signature"),
    )
    return {"memory": rec}


def tool_mem_delete(args):
    store = _store()
    return store.delete_memory(
        mem_id=args.get("id") or "",
        hard_delete=bool(args.get("hard_delete", False)),
    )


def tool_mem_list(args):
    store = _store()
    res = store.list_memories(
        kind=args.get("kind"),
        scope=args.get("scope"),
        workspace=args.get("workspace"),
        rp_profile=args.get("rp_profile"),
        status=args.get("status"),
        category=args.get("category"),
        tag=args.get("tag"),
        limit=int(args.get("limit") or 50),
    )
    cfg = memory_core.load_config()
    return {
        "memoryRoot": store.root,
        "activeRpProfile": cfg.get("activeRpProfile") or "",
        "stats": res["stats"],
        "items": res["items"],
    }


def tool_mem_suggest_agents(args):
    store = _store()
    return store.build_agents_md_suggestions(
        workspace=args.get("workspace") or "",
        existing_agents_path=args.get("existing_agents_path") or "",
    )


def tool_mem_rp_profile(args):
    store = _store()
    return store.manage_rp_profile(
        action=args.get("action") or "list",
        profile_id=args.get("profile_id") or "",
        name=args.get("name") or "",
        description=args.get("description") or "",
    )


TOOLS = [
    {
        "name": "mem_open_panel",
        "description": "获取记忆库统计概览与原生右侧栏 Sidecar 面板打开链接（sidecar://antigravity-memory/memory_panel/）。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "mem_search",
        "description": "使用混合 RAG（SQLite FTS5 + BM25 + 中英文切词 + 报错指纹 + 可选 Embedding）检索长期记忆、犯错避坑记忆或 RP 剧情记忆。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "检索关键词、自然语言问题或当前任务描述"},
                "kind": {"type": "string", "enum": ["all", "long_term", "mistake", "rp"], "default": "all"},
                "workspace": {"type": "string", "description": "当前工作区路径（可选）"},
                "rp_profile": {"type": "string", "description": "指定 RP 档案 ID（可选）"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "error_hint": {"type": "string", "description": "报错信息或异常堆栈片段，用于优先匹配犯错记忆"},
                "include_candidates": {"type": "boolean", "default": False},
                "top_k": {"type": "integer", "default": 5},
                "min_score": {"type": "number", "default": 0.2},
            },
            "required": ["query"],
        },
    },
    {
        "name": "mem_add",
        "description": "沉淀一条新记忆：支持长期习惯记忆（long_term）、犯错与纠偏记忆（mistake）以及 RP 事件/剧情记忆（rp）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "简明扼要的记忆标题"},
                "content": {"type": "string", "description": "记忆正文（犯错记忆建议包含现象、根因、正确方案与检查项）"},
                "kind": {"type": "string", "enum": ["long_term", "mistake", "rp"], "default": "long_term"},
                "category": {"type": "string", "description": "子分类，如 workflow/architecture/style/bug/decision/world/character/event"},
                "scope": {"type": "string", "enum": ["global", "workspace", "rp"]},
                "workspace": {"type": "string"},
                "rp_profile": {"type": "string"},
                "status": {"type": "string", "enum": ["active", "candidate"], "default": "active"},
                "confidence": {"type": "number", "default": 0.85},
                "severity": {"type": "string", "enum": ["low", "medium", "high"], "default": "medium"},
                "pinned": {"type": "boolean", "default": False},
                "tags": {"type": "array", "items": {"type": "string"}},
                "error_signature": {"type": "string", "description": "犯错记忆专用的报错指纹/异常关键词"},
            },
            "required": ["title", "content"],
        },
    },
    {
        "name": "mem_update",
        "description": "更新已有记忆的内容、类型、标签、置信度、置顶状态、将 candidate 转正为 active，或追加复盘内容。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "title": {"type": "string"},
                "content": {"type": "string"},
                "append_content": {"type": "string"},
                "kind": {"type": "string", "enum": ["long_term", "mistake", "rp"]},
                "category": {"type": "string"},
                "status": {"type": "string", "enum": ["active", "candidate", "archived"]},
                "confidence": {"type": "number"},
                "severity": {"type": "string", "enum": ["low", "medium", "high"]},
                "pinned": {"type": "boolean"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "error_signature": {"type": "string"},
            },
            "required": ["id"],
        },
    },
    {
        "name": "mem_delete",
        "description": "归档（默认移至 .archive/）或永久删除指定记忆。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "hard_delete": {"type": "boolean", "default": False},
            },
            "required": ["id"],
        },
    },
    {
        "name": "mem_list",
        "description": "按分类、状态、工作区或 RP 档案列出记忆清单与统计概览。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["all", "long_term", "mistake", "rp"]},
                "status": {"type": "string", "enum": ["all", "active", "candidate", "archived"]},
                "category": {"type": "string"},
                "workspace": {"type": "string"},
                "rp_profile": {"type": "string"},
                "tag": {"type": "string"},
                "limit": {"type": "integer", "default": 50},
            },
        },
    },
    {
        "name": "mem_suggest_agents",
        "description": "基于长期习惯记忆与高频犯错规则，生成结构化的 AGENTS.md 改进建议草稿（只读生成，不修改用户文件）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "workspace": {"type": "string"},
                "existing_agents_path": {"type": "string", "description": "可选：现有 AGENTS.md 路径，用于过滤已覆盖条款"},
            },
        },
    },
    {
        "name": "mem_rp_profile",
        "description": "管理 RP（角色扮演/剧情）记忆档案：列出、创建、激活、关闭 RP 注入或导出剧情时间线。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "create", "activate", "deactivate", "timeline"], "default": "list"},
                "profile_id": {"type": "string"},
                "name": {"type": "string"},
                "description": {"type": "string"},
            },
            "required": ["action"],
        },
    },
]

TOOL_HANDLERS = {
    "mem_open_panel": tool_mem_open_panel,
    "mem_search": tool_mem_search,
    "mem_add": tool_mem_add,
    "mem_update": tool_mem_update,
    "mem_delete": tool_mem_delete,
    "mem_list": tool_mem_list,
    "mem_suggest_agents": tool_mem_suggest_agents,
    "mem_rp_profile": tool_mem_rp_profile,
}


def handle_rpc_request(msg):
    if not isinstance(msg, dict):
        return None
    msg_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    if msg_id is None:
        return None

    if method == "initialize":
        req_proto = params.get("protocolVersion")
        proto = req_proto if req_proto in SUPPORTED_PROTOCOLS else SUPPORTED_PROTOCOLS[0]
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {
                    "tools": {"listChanged": False},
                },
                "serverInfo": {"name": "antigravity-memory", "version": "2.0.0"},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        raw_args = params.get("arguments")
        if raw_args is not None and not isinstance(raw_args, dict):
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": "参数错误: arguments 必须是 JSON 对象"}],
                    "isError": True,
                },
            }
        arguments = raw_args if isinstance(raw_args, dict) else {}
        handler = TOOL_HANDLERS.get(name)
        if not handler:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": f"未知工具: {name}"}],
                    "isError": True,
                },
            }
        try:
            payload = handler(arguments)
            if name == "mem_open_panel":
                st = payload.get("stats", {})
                text_out = (
                    f"记忆库概览：长期 {st.get('long_term', 0)} 条 / 犯错避坑 {st.get('mistake', 0)} 条 / "
                    f"RP {st.get('rp', 0)} 条 / 待确认 {st.get('candidate', 0)} 条。\n"
                    f"点击打开右侧栏原生面板：[记忆库]({SIDECAR_PANEL_URL})"
                )
            else:
                text_out = json.dumps(payload, ensure_ascii=False, indent=2)
            result_obj = {
                "content": [{"type": "text", "text": text_out}],
                "isError": False,
            }
            if isinstance(payload, dict):
                result_obj["structuredContent"] = payload
            return {"jsonrpc": "2.0", "id": msg_id, "result": result_obj}
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": f"执行失败: {exc}"}],
                    "isError": True,
                },
            }

    return {
        "jsonrpc": "2.0",
        "id": msg_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")

    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        resp = handle_rpc_request(msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
