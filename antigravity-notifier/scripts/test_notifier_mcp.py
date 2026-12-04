import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import notifier_mcp  # noqa: E402


class TestNotifierMcpApp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_cfg = notifier_mcp.DEFAULT_CONFIG_PATH
        self.old_fb = notifier_mcp.FALLBACK_CONFIG_PATH
        notifier_mcp.DEFAULT_CONFIG_PATH = os.path.join(self.tmp.name, "notifier-config.json")
        notifier_mcp.FALLBACK_CONFIG_PATH = notifier_mcp.DEFAULT_CONFIG_PATH

    def tearDown(self):
        notifier_mcp.DEFAULT_CONFIG_PATH = self.old_cfg
        notifier_mcp.FALLBACK_CONFIG_PATH = self.old_fb
        self.tmp.cleanup()

    def test_sidecar_manifest_and_assets(self):
        import json

        tlist = notifier_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        tools = {t["name"]: t for t in tlist["result"]["tools"]}
        self.assertIn("open_panel", tools)
        self.assertNotIn("_meta", tools["open_panel"])

        sc_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecars", "notifier_panel")
        manifest_path = os.path.join(sc_dir, "sidecar.json")
        self.assertTrue(os.path.isfile(manifest_path))
        with open(manifest_path, "r", encoding="utf-8") as f:
            sc = json.load(f)
        self.assertTrue(sc.get("has_web_ui"))
        views = (sc.get("ui_config") or {}).get("views") or []
        self.assertTrue(any(v.get("entrypoint") == "SIDECAR_UI_ENTRYPOINT_AUX_PANE" for v in views))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "main.mjs")))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "app.js")))

    def test_save_config(self):
        res = notifier_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "app_save_config", "arguments": {"config": {"enabled": True, "provider": "wecom"}}},
            }
        )
        self.assertFalse(res["result"]["isError"])
        cfg = res["result"]["structuredContent"]["config"]
        self.assertTrue(cfg["enabled"])
        self.assertEqual(cfg["provider"], "wecom")


if __name__ == "__main__":
    unittest.main()
