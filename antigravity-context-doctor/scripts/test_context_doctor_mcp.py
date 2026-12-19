import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import context_doctor_mcp as cd_mcp  # noqa: E402


class TestContextDoctorMcpApp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_cfg = cd_mcp.DEFAULT_CONFIG_PATH
        self.old_fallback_cfg = cd_mcp.FALLBACK_CONFIG_PATH
        cd_mcp.DEFAULT_CONFIG_PATH = os.path.join(self.tmp.name, "cd-config.json")
        cd_mcp.FALLBACK_CONFIG_PATH = cd_mcp.DEFAULT_CONFIG_PATH
        cd_mcp._LS_UNREACHABLE_UNTIL = 0.0
        cd_mcp._LS_SCHEME_CACHE.clear()

    def tearDown(self):
        cd_mcp.DEFAULT_CONFIG_PATH = self.old_cfg
        cd_mcp.FALLBACK_CONFIG_PATH = self.old_fallback_cfg
        self.tmp.cleanup()

    def test_initialize_and_sidecar(self):
        import json

        init = cd_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        caps = init["result"]["capabilities"]
        self.assertIn("tools", caps)

        sc_dir = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecars", "context_doctor_panel"
        )
        manifest_path = os.path.join(sc_dir, "sidecar.json")
        self.assertTrue(os.path.isfile(manifest_path))
        with open(manifest_path, "r", encoding="utf-8") as f:
            sc = json.load(f)
        self.assertTrue(sc.get("has_web_ui"))
        views = (sc.get("ui_config") or {}).get("views") or []
        self.assertTrue(any(v.get("entrypoint") == "SIDECAR_UI_ENTRYPOINT_AUX_PANE" for v in views))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "main.mjs")))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "app.js")))

    def test_tools_list_entrypoints(self):
        resp = cd_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": {}})
        tools = {t["name"]: t for t in resp["result"]["tools"]}
        self.assertIn("open_panel", tools)
        self.assertNotIn("_meta", tools["open_panel"])
        self.assertEqual(tools["app_snapshot"]["_meta"]["ui"]["visibility"], ["app"])

    def test_open_snapshot_with_mocked_ls_rpc(self):
        def fake_ls(method, payload=None, timeout=4.0):
            if method == "GetAllCascadeTrajectories":
                return {
                    "trajectorySummaries": {
                        "cid-1": {
                            "summary": "Fix MCP App",
                            "status": "RUNNING",
                            "stepCount": 12,
                            "lastModifiedTime": "2026-11-28T03:00:00Z",
                        }
                    }
                }
            if method == "GetCascadeTrajectoryGeneratorMetadata":
                return {
                    "generatorMetadata": [
                        {
                            "chatModel": {
                                "model": "Gemini 4 Neon",
                                "usage": {"inputTokens": 100000, "cacheReadTokens": 80000, "outputTokens": 1200},
                            }
                        },
                        {"chatModel": {"model": "Gemini 4 Neon"}},  # usage-less trailing entry must be skipped
                    ]
                }
            if method == "GetCascadeTrajectory":
                return {
                    "trajectory": {
                        "trajectorySteps": [
                            {"type": "CORTEX_STEP_TYPE_USER_INPUT", "userInput": {"userResponse": "Migrate to MCP Apps"}},
                            {"type": "CORTEX_STEP_TYPE_VIEW_FILE", "viewFile": {"absolutePath": "E:/AI/Agy/README.md"}},
                        ]
                    }
                }
            return {}

        with patch.object(cd_mcp, "call_ls_rpc", side_effect=fake_ls):
            resp = cd_mcp.handle_rpc_request(
                {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "open_panel", "arguments": {}}}
            )
            self.assertFalse(resp["result"]["isError"])
            sc = resp["result"]["structuredContent"]
            self.assertEqual(sc["active"]["cascadeId"], "cid-1")
            self.assertEqual(sc["active"]["latestContextTokens"], 100000)
            self.assertEqual(sc["active"]["cacheHitPct"], 80.0)
            self.assertEqual(sc["active"]["windowLimit"], 1000000)
            self.assertEqual(len(sc["active"]["fileActivities"]), 1)
            self.assertTrue(sc["active"]["fileActivities"][0]["fileUri"].startswith("file:///"))

            saved = cd_mcp.handle_rpc_request(
                {
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {"name": "app_save_prefs", "arguments": {"prefs": {"warnThresholdPct": 65}}},
                }
            )
            self.assertEqual(saved["result"]["structuredContent"]["prefs"]["warnThresholdPct"], 65)

    def test_local_system_steps_contribute_to_totals_and_shares(self):
        steps = [
            {"_transcriptEntry": {"type": "SYSTEM_MESSAGE", "content": "system " * 120}},
            {"_transcriptEntry": {"type": "USER_INPUT", "content": "hello"}},
        ]
        with patch.object(cd_mcp, "call_ls_rpc", side_effect=RuntimeError("offline")), patch.object(
            cd_mcp, "discover_local_brain_sessions", return_value=[]
        ), patch.object(cd_mcp, "read_local_transcript_steps", return_value=steps):
            active = cd_mcp.build_snapshot("local")["active"]
        hitters = active["heavyHitters"]
        self.assertGreater(active["categories"]["system_overhead"], 0)
        self.assertEqual(active["latestContextTokens"], sum(h["estTokens"] for h in hitters))
        for h in hitters:
            self.assertLessEqual(h["sharePct"], 100)
            self.assertEqual(h["sharePct"], round(h["estTokens"] / active["latestContextTokens"] * 100, 1))

    def test_offline_reports_unknown_not_ok(self):
        with patch.object(cd_mcp, "call_ls_rpc", side_effect=RuntimeError("offline")), patch.object(
            cd_mcp, "discover_local_brain_sessions", return_value=[]
        ):
            snap = cd_mcp.build_snapshot()
            self.assertEqual(snap["active"]["health"]["level"], "unknown")

    def test_switch_session_by_cascade_id_and_sidecar_hooks(self):
        def fake_ls(method, payload=None, timeout=4.0):
            if method == "GetAllCascadeTrajectories":
                return {
                    "trajectorySummaries": {
                        "cid-new": {
                            "summary": "Active Session",
                            "status": "RUNNING",
                            "stepCount": 8,
                            "lastModifiedTime": "2026-12-02T10:00:00Z",
                        },
                        "cid-old": {
                            "summary": "Historical Session",
                            "status": "IDLE",
                            "stepCount": 3,
                            "lastModifiedTime": "2026-12-01T10:00:00Z",
                        },
                    }
                }
            if method == "GetCascadeTrajectoryGeneratorMetadata":
                cid = (payload or {}).get("cascadeId")
                tokens = 12345 if cid == "cid-old" else 99999
                return {
                    "generatorMetadata": [
                        {
                            "chatModel": {
                                "model": "Gemini 4 Neon",
                                "usage": {"inputTokens": tokens, "cacheReadTokens": 0, "outputTokens": 200},
                            }
                        }
                    ]
                }
            if method == "GetCascadeTrajectory":
                return {"trajectory": {"trajectorySteps": []}}
            return {}

        with patch.object(cd_mcp, "call_ls_rpc", side_effect=fake_ls):
            resp = cd_mcp.handle_rpc_request(
                {
                    "jsonrpc": "2.0",
                    "id": 6,
                    "method": "tools/call",
                    "params": {"name": "app_snapshot", "arguments": {"cascade_id": "cid-old"}},
                }
            )
            self.assertFalse(resp["result"]["isError"])
            sc = resp["result"]["structuredContent"]
            self.assertEqual(sc["active"]["cascadeId"], "cid-old")
            self.assertEqual(sc["active"]["title"], "Historical Session")
            self.assertEqual(sc["active"]["latestContextTokens"], 12345)

        sc_dir = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecars", "context_doctor_panel"
        )
        with open(os.path.join(sc_dir, "app.js"), "r", encoding="utf-8") as f:
            app_js = f.read()
        with open(os.path.join(sc_dir, "main.mjs"), "r", encoding="utf-8") as f:
            main_mjs = f.read()
        self.assertIn("window.sidecar.conversationId", app_js)
        self.assertIn("syncHostConversation", app_js)
        self.assertIn("app.config?.conversationId", main_mjs)

    def test_new_model_context_limits(self):
        for m in (
            "Gemini Helium (XHigh)",
            "Gemini Carbon (High)",
            "Gemini Hydrogen (Medium)",
            "Gemini Neon (High)",
            "Orchestrator (Neon)",
            "Orchestrator (Carbon)",
            "MODEL_PLACEHOLDER_M534",
        ):
            self.assertEqual(cd_mcp.resolve_model_limit(m), 1000000, m)
        self.assertEqual(cd_mcp.resolve_model_limit("Claude Opus 5.5"), 200000)
        self.assertEqual(cd_mcp.resolve_model_limit("Claude Opus 5.5 (1M)"), 1000000)


if __name__ == "__main__":
    unittest.main()
