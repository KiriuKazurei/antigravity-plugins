"""
antigravity-memory 单元测试：
覆盖 memory_core（Markdown/SQLite 同步、混合 RAG、报错指纹、RP 隔离、AGENTS.md 建议）、
memory_mcp（JSON-RPC 2.0 协议与全部工具）以及 3 个生命周期 Hook 子进程契约。
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.dirname(SCRIPT_DIR)
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import memory_core  # noqa: E402
import memory_mcp  # noqa: E402


class TestAntigravityMemory(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.mem_root = os.path.join(self._tmp.name, "memory")
        self.cfg_path = os.path.join(self._tmp.name, "memory-config.json")
        self._old_home = os.environ.get("AGY_MEMORY_HOME")
        self._old_cfg = os.environ.get("AGY_MEMORY_CONFIG")
        os.environ["AGY_MEMORY_HOME"] = self.mem_root
        os.environ["AGY_MEMORY_CONFIG"] = self.cfg_path
        memory_core.save_config(memory_core.DEFAULT_CONFIG)

    def tearDown(self):
        if self._old_home is None:
            os.environ.pop("AGY_MEMORY_HOME", None)
        else:
            os.environ["AGY_MEMORY_HOME"] = self._old_home
        if self._old_cfg is None:
            os.environ.pop("AGY_MEMORY_CONFIG", None)
        else:
            os.environ["AGY_MEMORY_CONFIG"] = self._old_cfg
        self._tmp.cleanup()

    def test_long_term_and_mistake_rag_recall(self):
        store = memory_core.MemoryStore()
        lt = store.add_memory(
            title="模块写完后先执行门禁审查",
            content="用户倾向于每完成一个模块就先跑 manage_plugins.py check 与单元测试，确认无误再继续下一阶段。",
            kind="long_term",
            category="workflow",
            pinned=True,
            tags=["gate", "workflow", "phase"],
        )["memory"]
        mk = store.add_memory(
            title="Windows 沙箱下 Node.js mkdir 偶发 EPERM",
            content="现象：运行 npm/npx 时报 EPERM operation not permitted mkdir。方案：在沙箱内直接重试一次即可通过，无需立刻切 BypassSandbox。",
            kind="mistake",
            category="bug",
            severity="high",
            tags=["windows", "sandbox", "nodejs"],
            error_signature="EPERM operation not permitted mkdir",
        )["memory"]

        # 1. 中文关键词检索长期习惯
        hits_lt = store.search_memories("写完模块后是否需要先做门禁检查", kind="long_term", min_score=0.15)
        self.assertTrue(any(m["id"] == lt["id"] for m in hits_lt))

        # 2. 报错指纹优先唤醒犯错记忆
        hits_mk = store.search_memories(
            "刚刚执行命令失败了",
            kind="all",
            error_hint="Error: EPERM: operation not permitted, mkdir 'C:\\tmp'",
            min_score=0.2,
        )
        self.assertGreaterEqual(len(hits_mk), 1)
        self.assertEqual(hits_mk[0]["id"], mk["id"])

        # 3. 验证手动编辑 Markdown 后自动增量同步
        with open(lt["file_path"], "a", encoding="utf-8") as f:
            f.write("\n补充手写关键词：manual_edit_marker_9981\n")
        os.utime(lt["file_path"], (os.path.getatime(lt["file_path"]) + 5, os.path.getmtime(lt["file_path"]) + 5))
        hits_sync = store.search_memories("manual_edit_marker_9981", min_score=0.1)
        self.assertTrue(any(m["id"] == lt["id"] for m in hits_sync))

    def test_rp_profile_isolation(self):
        store = memory_core.MemoryStore()
        store.manage_rp_profile("create", profile_id="cyber-2099", name="赛博朋克2099")
        rp_mem = store.add_memory(
            title="夜之城黑市交易伏笔",
            content="主角与联络人 V 在旧港区仓库约定三日后交接加密芯片。",
            kind="rp",
            category="event",
            rp_profile="cyber-2099",
            tags=["夜之城", "芯片"],
        )["memory"]

        # 激活 RP 时可检索
        hits_on = store.search_memories("旧港区仓库加密芯片", rp_profile="cyber-2099", min_score=0.15)
        self.assertTrue(any(m["id"] == rp_mem["id"] for m in hits_on))

        # 关闭 RP（rp_profile=""）时完全隔离不污染日常开发
        store.manage_rp_profile("deactivate")
        hits_off = store.search_memories("旧港区仓库加密芯片", rp_profile="", min_score=0.1)
        self.assertFalse(any(m["id"] == rp_mem["id"] for m in hits_off))

    def test_agents_md_suggestions_dedup(self):
        store = memory_core.MemoryStore()
        store.add_memory(
            title="先写主干再补测试",
            content="优先打通核心流程，再补充完整单元测试与边界覆盖。",
            kind="long_term",
            category="workflow",
            confidence=0.95,
        )
        store.add_memory(
            title="禁止裸改 config.json",
            content="修改插件状态必须通过 UI 链接而非手改 config.json。",
            kind="mistake",
            severity="high",
        )
        existing_agents = os.path.join(self._tmp.name, "AGENTS.md")
        with open(existing_agents, "w", encoding="utf-8") as f:
            f.write("# Rules\n- 先写主干再补测试\n")

        res = store.build_agents_md_suggestions(existing_agents_path=existing_agents)
        self.assertIn("禁止裸改 config.json", res["draft_markdown"])
        self.assertNotIn("先写主干再补测试", res["draft_markdown"])
        self.assertEqual(res["suggestion_count"], 1)

    def test_mcp_rpc_contract(self):
        init = memory_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}}
        )
        self.assertIn("tools", init["result"]["capabilities"])

        panel_resp = memory_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": {"name": "mem_open_panel", "arguments": {}}}
        )
        self.assertFalse(panel_resp["result"]["isError"])
        self.assertEqual(
            panel_resp["result"]["structuredContent"]["panelUrl"],
            "sidecar://antigravity-memory/memory_panel/",
        )

        # 验证原生 Sidecar 清单结构
        sidecar_manifest = os.path.join(PLUGIN_DIR, "sidecars", "memory_panel", "sidecar.json")
        self.assertTrue(os.path.isfile(sidecar_manifest))
        with open(sidecar_manifest, "r", encoding="utf-8") as f:
            sc = json.load(f)
        self.assertTrue(sc.get("has_web_ui"))
        views = (sc.get("ui_config") or {}).get("views") or []
        self.assertTrue(any(v.get("entrypoint") == "SIDECAR_UI_ENTRYPOINT_AUX_PANE" for v in views))

        add_resp = memory_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "mem_add",
                    "arguments": {
                        "title": "分 Phase 推进复杂需求",
                        "content": "每个 Phase 独立可验收。",
                        "kind": "long_term",
                        "category": "workflow",
                    },
                },
            }
        )
        self.assertFalse(add_resp["result"]["isError"])
        mem_id = add_resp["result"]["structuredContent"]["memory"]["id"]

        upd_resp = memory_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "mem_update",
                    "arguments": {"id": mem_id, "pinned": True, "append_content": "追加：先对齐计划。"},
                },
            }
        )
        self.assertFalse(upd_resp["result"]["isError"])
        self.assertTrue(upd_resp["result"]["structuredContent"]["memory"]["pinned"])

        del_resp = memory_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "mem_delete", "arguments": {"id": mem_id}},
            }
        )
        self.assertFalse(del_resp["result"]["isError"])
        self.assertTrue(os.path.exists(del_resp["result"]["structuredContent"]["archived_path"]))

    def test_lifecycle_hooks_end_to_end(self):
        store = memory_core.MemoryStore()
        store.add_memory(
            title="PowerShell 避免使用 && 链式命令（旧版兼容）",
            content="遇到旧版宿主环境报错时可拆分为独立步骤或检查 pwsh 版本。",
            kind="mistake",
            severity="high",
            pinned=True,
            error_signature="ParserError InvalidEndOfLine",
        )
        env = dict(os.environ)

        # 1. SessionStart 注入核心摘要
        p1 = subprocess.run(
            [sys.executable, os.path.join(SCRIPT_DIR, "hook_session_start.py")],
            input=json.dumps({"conversationId": "conv-ut-1", "workspacePaths": ["e:/AI/Agy"]}),
            text=True,
            capture_output=True,
            env=env,
            check=True,
        )
        out1 = json.loads(p1.stdout)
        self.assertIn("injectSteps", out1)
        self.assertIn("ParserError InvalidEndOfLine", out1["injectSteps"][-1]["systemMessage"]["systemMessage"])

        # 2. PostToolUse 记录报错指纹
        p2 = subprocess.run(
            [sys.executable, os.path.join(SCRIPT_DIR, "hook_post_tool_use.py")],
            input=json.dumps(
                {
                    "conversationId": "conv-ut-1",
                    "toolCall": {"name": "run_command", "args": {"CommandLine": "echo hi && echo bye"}},
                    "error": "ParserError InvalidEndOfLine in script",
                }
            ),
            text=True,
            capture_output=True,
            env=env,
            check=True,
        )
        self.assertEqual(json.loads(p2.stdout), {})

        # 3. PreInvocation 自动关联唤醒犯错记忆，且下一轮冷却不重复刷屏
        p3 = subprocess.run(
            [sys.executable, os.path.join(SCRIPT_DIR, "hook_pre_invocation.py")],
            input=json.dumps({"conversationId": "conv-ut-1", "lastUserInput": "命令执行报错了怎么修"}),
            text=True,
            capture_output=True,
            env=env,
            check=True,
        )
        out3 = json.loads(p3.stdout)
        self.assertIn("injectSteps", out3)
        self.assertIn("[Memory Recall", out3["injectSteps"][0]["systemMessage"]["systemMessage"])

        p4 = subprocess.run(
            [sys.executable, os.path.join(SCRIPT_DIR, "hook_pre_invocation.py")],
            input=json.dumps({"conversationId": "conv-ut-1", "lastUserInput": "命令执行报错了怎么修"}),
            text=True,
            capture_output=True,
            env=env,
            check=True,
        )
        out4 = json.loads(p4.stdout)
        self.assertEqual(out4, {})

    def test_update_kind_migrates_file_and_preserves_hits(self):
        store = memory_core.MemoryStore()
        rec = store.add_memory(
            title="构建前先校验工具名上限",
            content="工具名超过 64 字符会导致注册失败。",
            kind="long_term",
        )["memory"]
        old_path = rec["file_path"]
        self.assertIn("long_term", old_path)

        # 模拟命中 + 手改文件触发 sync_index，验证 hit_count 不归零
        store.record_hits([rec["id"]])
        with open(old_path, "a", encoding="utf-8") as f:
            f.write("\n手动补充一行\n")
        os.utime(old_path, (os.path.getatime(old_path) + 5, os.path.getmtime(old_path) + 5))
        synced = store.get_memory(rec["id"])
        self.assertEqual(synced["hit_count"], 1)

        # 修改 kind 从 long_term 迁移到 mistake，旧文件应被移除
        moved = store.update_memory(rec["id"], kind="mistake", severity="high")
        self.assertEqual(moved["kind"], "mistake")
        self.assertIn("mistakes", moved["file_path"])
        self.assertFalse(os.path.exists(old_path))
        self.assertTrue(os.path.exists(moved["file_path"]))

    def test_trivial_input_does_not_trigger_recall(self):
        store = memory_core.MemoryStore()
        store.add_memory(
            title="好的实践规范",
            content="这是一个包含好的和继续以及 ok 关键字的长期习惯说明。",
            kind="long_term",
        )
        for msg in ("好的", "继续", "ok", "嗯"):
            recalled = store.recall_for_turn("conv-trivial", msg)
            self.assertEqual(recalled["items"], [])
            self.assertEqual(recalled["text"], "")

    def test_readonly_fast_standby_no_db_created(self):
        # 空库待机状态下调用 SessionStart / PreInvocation 均不应创建 memory.db
        store = memory_core.MemoryStore(readonly_fast=True)
        self.assertEqual(store.build_session_start_context(workspace="e:/AI/Agy"), "")
        self.assertEqual(store.recall_for_turn("conv-empty", "帮我排查一下复杂的编译错误")["items"], [])
        self.assertFalse(os.path.exists(store.db_path))

    def test_daemon_worker_fast_reuse_and_graceful_shutdown(self):
        env = dict(os.environ)
        requests = [
            {"id": 1, "action": "ping", "args": {}},
            {
                "id": 2,
                "action": "add",
                "args": {"title": "守护模式快速写入", "content": "复用于 JSONL 长连接。", "kind": "long_term"},
            },
            {"id": 3, "action": "rebuild_index", "args": {}},
            {"id": 4, "action": "get_state", "args": {}},
            {"id": 5, "action": "shutdown", "args": {}},
        ]
        stdin_data = "\n".join(json.dumps(r, ensure_ascii=False) for r in requests) + "\n"
        proc = subprocess.run(
            [sys.executable, os.path.join(SCRIPT_DIR, "memory_core.py"), "--daemon"],
            input=stdin_data,
            text=True,
            capture_output=True,
            env=env,
            check=True,
        )
        lines = [json.loads(ln) for ln in proc.stdout.splitlines() if ln.strip()]
        self.assertEqual(len(lines), 5)
        self.assertEqual(lines[0]["_req_id"], 1)
        self.assertTrue(lines[0]["ok"])
        self.assertEqual(lines[2]["stats"]["long_term"], 1)
        self.assertEqual(lines[3]["stats"]["total"], 1)
        self.assertEqual(lines[4]["status"], "stopping")


if __name__ == "__main__":
    unittest.main()
