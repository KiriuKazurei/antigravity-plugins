"""
antigravity-memory 单元测试：
覆盖 memory_core（Markdown/SQLite 同步、混合 RAG、报错指纹、RP 隔离、AGENTS.md 建议）、
memory_mcp（JSON-RPC 2.0 协议与全部工具）以及 3 个生命周期 Hook 子进程契约。
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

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

    def test_bm25_boost_weights_title_above_body(self):
        store = memory_core.MemoryStore()
        title_id = store.add_memory("quartz", "pebble")["memory"]["id"]
        body_id = store.add_memory("pebble", "quartz")["memory"]["id"]
        # Keep the term rare enough for its contribution to survive score rounding.
        for i in range(4):
            store.add_memory(f"filler {i}", "stone")

        def scores():
            return {r["id"]: r["score"] for r in store.search_memories("quartz")}

        ranked = scores()
        with patch.object(memory_core, "build_fts_match_expr", return_value='"unfinished'):
            fallback = scores()
        title_boost = ranked[title_id] - fallback[title_id]
        body_boost = ranked[body_id] - fallback[body_id]
        self.assertGreater(body_boost, 0)
        self.assertGreater(title_boost, body_boost)

        with store._connect() as conn:
            conn.execute("DROP TABLE memories_fts")
        with self.assertRaisesRegex(sqlite3.OperationalError, "memories_fts"):
            scores()

    def test_sync_index_keeps_renamed_memory(self):
        store = memory_core.MemoryStore()
        rec = store.add_memory("quartz", "pebble")["memory"]
        store.record_hits([rec["id"]])
        renamed = os.path.join(os.path.dirname(rec["file_path"]), "renamed.md")
        os.rename(rec["file_path"], renamed)
        store.sync_index()
        # Inspect this sync directly. get_memory() would run a second sync.
        with store._connect() as conn:
            row = conn.execute("SELECT file_path, hit_count FROM memories WHERE id = ?", (rec["id"],)).fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(tuple(row), (renamed, 1))
            self.assertEqual(conn.execute(
                "SELECT id FROM memories_fts WHERE memories_fts MATCH 'quartz'"
            ).fetchone()[0], rec["id"])

    def test_vector_only_match_outside_fts_candidates(self):
        store = memory_core.MemoryStore()
        store.cfg["embedding"].update(enabled=True, model="test-model")
        with patch.object(memory_core, "fetch_embedding", return_value=[1.0, 0.0]):
            semantic = store.add_memory("automobile", "sedan")["memory"]["id"]
            store.add_memory("engine", "motor", status="candidate")
            store.add_memory("wheels", "tires", workspace="private")
        with patch.object(memory_core, "fetch_embedding", return_value=[0.0, 1.0]):
            lexical = store.add_memory("vehicle", "manual")["memory"]["id"]
        with patch.object(memory_core, "fetch_embedding", return_value=[1.0, 0.0]):
            hits = store.search_memories("vehicle", workspace="public")
        self.assertEqual({r["id"] for r in hits}, {lexical, semantic})

    def test_non_rp_add_and_update_clear_profile(self):
        store = memory_core.MemoryStore()
        note = store.add_memory("Habit", "Body", rp_profile="game")["memory"]
        with self.subTest(action="add"):
            self.assertEqual(store.get_memory(note["id"])["rp_profile"], "")
        store.update_memory(note["id"], rp_profile="another")
        with self.subTest(action="update"):
            self.assertEqual(store.get_memory(note["id"])["rp_profile"], "")
        store.update_memory(note["id"], kind="rp", rp_profile="game")
        store.update_memory(note["id"], kind="mistake", scope="global")
        with self.subTest(action="change kind"):
            self.assertEqual(store.get_memory(note["id"])["rp_profile"], "")

    def test_zero_cooldown_allows_recall_on_consecutive_turns(self):
        store = memory_core.MemoryStore()
        store.cfg["recall"]["cooldownTurns"] = 0
        note = store.add_memory("Electron Sidecar", "Inspect panel settings")["memory"]
        for query in ("Electron Sidecar", "Inspect Electron Sidecar"):
            recalled = store.recall_for_turn("consecutive", query)
            self.assertIn(note["id"], [item["id"] for item in recalled["items"]])

    def test_zero_min_score_allows_low_scoring_match(self):
        store = memory_core.MemoryStore()
        store.cfg["recall"]["minScore"] = 0.0
        note = store.add_memory("Build settings", "Inspect alpha beta")["memory"]
        items = store.recall_for_turn("threshold", "alpha beta gamma delta epsilon")["items"]
        self.assertEqual([item["id"] for item in items], [note["id"]])
        self.assertLess(items[0]["score"], 0.45)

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
        cfg = memory_core.load_config()
        cfg["recall"]["sessionStartMode"] = "pinned_only"
        memory_core.save_config(cfg)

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

    def test_recall_dedup_same_input_and_allow_new_tool_error(self):
        store = memory_core.MemoryStore()
        for idx in range(4):
            store.add_memory(
                title=f"Sidecar Bridge 通信排查要点 {idx + 1}",
                content=f"排查 Sidecar Bridge 端口通信与调试问题时的第 {idx + 1} 项检查规范。",
                kind="long_term",
                category="architecture",
                tags=["sidecar", "bridge"],
            )
        mk = store.add_memory(
            title="Chrome DevTools 9222 端口连接被拒绝",
            content="遇到 ECONNREFUSED 127.0.0.1:9222 时需先确认调试端口已监听。",
            kind="mistake",
            severity="high",
            tags=["devtools", "port"],
            error_signature="ECONNREFUSED 127.0.0.1:9222",
        )["memory"]

        conv_id = "conv-s1-dedup"
        query = "排查 Sidecar Bridge 端口通信与调试问题"
        r1 = store.recall_for_turn(conv_id, query)
        self.assertGreaterEqual(len(r1["items"]), 1)

        # 同一会话、相同 lastUserInput 且无新报错，必须短路返回空，不能挤出第 4 条记忆
        r2 = store.recall_for_turn(conv_id, query)
        self.assertEqual(r2["items"], [])
        self.assertEqual(r2["text"], "")

        # 发生新的工具报错后，即使 lastUserInput 相同也必须能唤醒避坑记忆
        store.record_tool_error(conv_id, "run_command", "Error: connect ECONNREFUSED 127.0.0.1:9222")
        r3 = store.recall_for_turn(conv_id, query)
        self.assertTrue(any(m["id"] == mk["id"] for m in r3["items"]))

        # 报错消化后，下一轮同一输入无新报错时继续短路返回空
        r4 = store.recall_for_turn(conv_id, query)
        self.assertEqual(r4["items"], [])
        self.assertEqual(r4["text"], "")

    def test_session_start_records_injected_turns_cooldown(self):
        cfg = memory_core.load_config()
        cfg["recall"]["sessionStartMode"] = "pinned_only"
        memory_core.save_config(cfg)

        store = memory_core.MemoryStore()
        lt = store.add_memory(
            title="Electron Sidecar 通信机制规范",
            content="排查 Electron Sidecar 通信机制时必须检查 window.sidecar.conversationId。",
            kind="long_term",
            category="architecture",
            pinned=True,
            tags=["electron", "sidecar"],
        )["memory"]

        conv_id = "conv-s1-ss"
        summary = store.build_session_start_context(workspace="e:/AI/Agy", conversation_id=conv_id)
        self.assertIn("Electron Sidecar 通信机制规范", summary)

        # 首轮 PreInvocation 不得重复注入 SessionStart 刚刚注入过的同一批记忆
        recalled = store.recall_for_turn(conv_id, "Electron Sidecar 通信机制规范", workspace="e:/AI/Agy")
        self.assertFalse(any(m["id"] == lt["id"] for m in recalled["items"]))

    def test_pre_invocation_scoring_precision_and_false_positive_guard(self):
        store = memory_core.MemoryStore()
        ws = "e:/AI/Agy"
        mk_sidecar = store.add_memory(
            title="Antigravity Sidecar 面板会话跟随必须读 window.sidecar.conversationId，且更新前端需 Ctrl+R 重载",
            content=(
                "### 错误现象\n"
                "切换会话时面板没有刷新，关闭重开也不生效。\n"
                "### 根因与修复\n"
                "必须读取 window.sidecar.conversationId，并设置 Cache-Control no-store，前端更新后按 Ctrl+R 重载。"
            ),
            kind="mistake",
            category="bug",
            scope="workspace",
            workspace=ws,
            severity="high",
            tags=["sidecar", "conversationId"],
            error_signature="Sidecar 切换 session 不更新 window.sidecar.conversationId",
        )["memory"]
        mk_loader = store.add_memory(
            title="修改 core/pluginLoader.js 后必须递增 PLUGIN_LOADER_VERSION，否则 app.asar 跳过更新",
            content=(
                "### 错误现象\n"
                "在 core/pluginLoader.js 中新增了 Memory Bridge 并执行了 build/sync，重启后前端仍提示未检测到本地 Bridge。\n"
                "### 正确做法\n"
                "修改 pluginLoader.js 后务必递增 PLUGIN_LOADER_VERSION，重新检查部署。"
            ),
            kind="mistake",
            category="bug",
            scope="workspace",
            workspace=ws,
            severity="high",
            tags=["pluginLoader", "PLUGIN_LOADER_VERSION", "bridge"],
            error_signature="未检测到本地 Bridge PLUGIN_LOADER_VERSION app.asar 未更新",
        )["memory"]
        store.add_memory(
            title="插件界面背景色与 Antigravity 原生保持一致，仅强调色可做插件专属区分",
            content="为 Antigravity 开发 UI 插件时，面板背景色、卡片层次、边框与文字前景色必须严格跟随默认主题，安排好视觉层级。",
            kind="long_term",
            category="architecture",
            scope="workspace",
            workspace=ws,
            confidence=0.95,
            tags=["ui", "theme"],
        )

        # 负向用例：日常对话 / 含“错误”“提示”“检查”“问题”“安排”“修复”等泛化词，均须返回空
        negative_queries = [
            "哈基米呜呜呜",
            "这里我跟哈基米哭诉的时候错误拉起了提示词注入，检查触发条件是不是有问题",
            "那么接下来该怎么安排修复任务",
        ]
        for idx, q in enumerate(negative_queries):
            res = store.recall_for_turn(f"conv-s2-neg-{idx}", q, workspace=ws)
            self.assertEqual(res["items"], [], f"负向用例不应误唤醒: {q} -> {[m['title'] for m in res['items']]}")
            self.assertEqual(res["text"], "")

        # 正向用例 1：Sidecar 精准唤醒
        res_pos1 = store.recall_for_turn(
            "conv-s2-pos-1",
            "Sidecar 面板切换 session 不更新 window.sidecar.conversationId 怎么修",
            workspace=ws,
        )
        self.assertTrue(any(m["id"] == mk_sidecar["id"] for m in res_pos1["items"]))

        # 正向用例 2：pluginLoader 精准唤醒
        res_pos2 = store.recall_for_turn(
            "conv-s2-pos-2",
            "修改 pluginLoader.js 后提示未检测到本地 Bridge",
            workspace=ws,
        )
        self.assertTrue(any(m["id"] == mk_loader["id"] for m in res_pos2["items"]))

        # 正向用例 3：工具报错 error_hint 命中 error_signature 精准唤醒
        store.record_tool_error(
            "conv-s2-pos-3",
            "run_command",
            "未检测到本地 Bridge，PLUGIN_LOADER_VERSION 未递增导致 app.asar 未更新",
        )
        res_pos3 = store.recall_for_turn("conv-s2-pos-3", "帮我看看刚跑的命令怎么挂了", workspace=ws)
        self.assertTrue(any(m["id"] == mk_loader["id"] for m in res_pos3["items"]))

    def test_session_start_modes_and_workspace_guard(self):
        store = memory_core.MemoryStore()
        ws = "e:/AI/Agy"
        # 1. 未置顶的高置信长期记忆 & 高危犯错记忆
        store.add_memory(
            title="未置顶的高置信开发习惯",
            content="confidence=0.95 但未 pinned，不应在 pinned_only 模式下被 SessionStart 灌入。",
            kind="long_term",
            confidence=0.95,
            pinned=False,
        )
        store.add_memory(
            title="未置顶的高危避坑记忆",
            content="severity=high 但未 pinned，不应在 pinned_only 模式下被 SessionStart 灌入。",
            kind="mistake",
            severity="high",
            pinned=False,
        )
        # 2. 显式置顶的开发记忆
        store.add_memory(
            title="已置顶的核心开发规范",
            content="显式 pinned=True，仅在有工作区时注入。",
            kind="long_term",
            pinned=True,
        )

        # 默认配置应为 off（方案 A：开局静默，按需触发）
        self.assertEqual(memory_core.DEFAULT_CONFIG["recall"].get("sessionStartMode"), "off")
        self.assertEqual(store.build_session_start_context(workspace=ws), "")

        # 非法值回退为 off
        cfg_bad = memory_core.load_config()
        cfg_bad["recall"]["sessionStartMode"] = "invalid_mode"
        memory_core.save_config(cfg_bad)
        self.assertEqual(memory_core.MemoryStore().build_session_start_context(workspace=ws), "")

        # pinned_only + 有工作区：仅注入 pinned=True 的记忆，不灌入未置顶的高置信/高危记忆
        cfg_pin = memory_core.load_config()
        cfg_pin["recall"]["sessionStartMode"] = "pinned_only"
        memory_core.save_config(cfg_pin)
        store_pin = memory_core.MemoryStore()
        ctx_ws = store_pin.build_session_start_context(workspace=ws)
        self.assertIn("已置顶的核心开发规范", ctx_ws)
        self.assertNotIn("未置顶的高置信开发习惯", ctx_ws)
        self.assertNotIn("未置顶的高危避坑记忆", ctx_ws)

        # pinned_only + 无工作区且无 RP：即使有置顶开发记忆也不灌入
        ctx_no_ws = store_pin.build_session_start_context(workspace="")
        self.assertEqual(ctx_no_ws, "")

        # pinned_only + 无工作区但激活了 RP：不灌入开发记忆，正常注入活跃 RP 记忆
        store_pin.manage_rp_profile("create", profile_id="rp-s3", name="测试RP世界")
        store_pin.add_memory(
            title="RP 关键主线设定",
            content="主角身处雾都钟楼。",
            kind="rp",
            rp_profile="rp-s3",
            pinned=True,
        )
        store_pin_rp = memory_core.MemoryStore()
        ctx_rp_only = store_pin_rp.build_session_start_context(workspace="")
        self.assertIn("RP 关键主线设定", ctx_rp_only)
        self.assertNotIn("已置顶的核心开发规范", ctx_rp_only)

        # sessionStartMode="off"：即使有工作区与 RP 也始终返回空字符串
        cfg_off = memory_core.load_config()
        cfg_off["recall"]["sessionStartMode"] = "off"
        memory_core.save_config(cfg_off)
        store_off = memory_core.MemoryStore()
        self.assertEqual(store_off.build_session_start_context(workspace=ws), "")

        # sessionStartMode="full"：保持原有高置信/高危摘要行为
        cfg_full = memory_core.load_config()
        cfg_full["recall"]["sessionStartMode"] = "full"
        memory_core.save_config(cfg_full)
        store_full = memory_core.MemoryStore()
        ctx_full = store_full.build_session_start_context(workspace=ws)
        self.assertIn("已置顶的核心开发规范", ctx_full)
        self.assertIn("未置顶的高置信开发习惯", ctx_full)
        self.assertIn("未置顶的高危避坑记忆", ctx_full)
        self.assertIn("RP 关键主线设定", ctx_full)

    def test_plan_a_tiered_recall_full_vs_hint_and_symptom_guard(self):
        store = memory_core.MemoryStore()
        ws = "e:/AI/Agy"
        mk = store.add_memory(
            title="数据库迁移脚本执行超时锁表",
            content=(
                "### 错误现象\n"
                "执行 schema 升级时出现表级死锁卡死，事务长时间挂起。\n"
                "### 根因与修复\n"
                "部署流水线在夜间批处理任务期间同时运行了索引重建和缓存预热脚本，导致连接池耗尽。"
            ),
            kind="mistake",
            category="bug",
            scope="workspace",
            workspace=ws,
            severity="high",
            tags=["migration", "deadlock"],
            error_signature="Lock wait timeout exceeded",
        )["memory"]

        # 1. 高置信 (full)：直接命中错误现象描述 -> 注入完整避坑正文
        r_sym = store.recall_for_turn(
            "conv-plana-1",
            "执行 schema 升级时出现表级死锁卡死，事务挂起怎么处理",
            workspace=ws,
        )
        self.assertTrue(any(m["id"] == mk["id"] for m in r_sym["items"]))
        self.assertIn("连接池耗尽", r_sym["text"])
        self.assertNotIn("可能相关", r_sym["text"])

        # 2. 高置信 (full)：直接指名错误标题 -> 注入完整避坑正文
        r_title = store.recall_for_turn(
            "conv-plana-2",
            "查一下数据库迁移脚本执行超时锁表怎么避免",
            workspace=ws,
        )
        self.assertTrue(any(m["id"] == mk["id"] for m in r_title["items"]))
        self.assertIn("连接池耗尽", r_title["text"])
        self.assertNotIn("可能相关", r_title["text"])

        # 3. 中置信 (hint)：只聊到根因段落里的泛化开发词（未命中错误现象/报错指纹/标题）-> 仅给 1 行目录索引，不灌正文
        r_hint = store.recall_for_turn(
            "conv-plana-3",
            "帮我优化部署流水线夜间批处理索引重建和缓存预热脚本",
            workspace=ws,
        )
        self.assertTrue(any(m["id"] == mk["id"] for m in r_hint["items"]))
        self.assertIn("可能相关", r_hint["text"])
        self.assertIn("数据库迁移脚本执行超时锁表", r_hint["text"])
        self.assertIn("mem_search", r_hint["text"])
        self.assertNotIn("表级死锁卡死", r_hint["text"])
        self.assertNotIn("连接池耗尽", r_hint["text"])

        # 4. 低置信 / 闲聊 -> 完全静默
        r_idle = store.recall_for_turn("conv-plana-4", "今天天气不错，跟哈基米聊聊天", workspace=ws)
        self.assertEqual(r_idle["items"], [])
        self.assertEqual(r_idle["text"], "")


if __name__ == "__main__":
    unittest.main()
