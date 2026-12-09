import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import snippets_mcp  # noqa: E402


class TestSnippetsMcpApp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_store = snippets_mcp.DEFAULT_STORE_PATH
        self.old_fallback = snippets_mcp.FALLBACK_STORE_PATH
        snippets_mcp.DEFAULT_STORE_PATH = os.path.join(self.tmp.name, "snippets.json")
        snippets_mcp.FALLBACK_STORE_PATH = snippets_mcp.DEFAULT_STORE_PATH

    def tearDown(self):
        snippets_mcp.DEFAULT_STORE_PATH = self.old_store
        snippets_mcp.FALLBACK_STORE_PATH = self.old_fallback
        self.tmp.cleanup()

    def test_panel_preserves_unsaved_drafts(self):
        script = Path(__file__).with_name("test_snippets_panel.cjs")
        subprocess.run(["node", str(script)], check=True)

    def test_sidecar_manifest_and_assets(self):
        import json

        tlist = snippets_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        tools = {t["name"]: t for t in tlist["result"]["tools"]}
        self.assertIn("open_panel", tools)
        self.assertNotIn("_meta", tools["open_panel"])

        sc_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecars", "snippets_panel")
        manifest_path = os.path.join(sc_dir, "sidecar.json")
        self.assertTrue(os.path.isfile(manifest_path))
        with open(manifest_path, "r", encoding="utf-8") as f:
            sc = json.load(f)
        self.assertTrue(sc.get("has_web_ui"))
        views = (sc.get("ui_config") or {}).get("views") or []
        self.assertTrue(any(v.get("entrypoint") == "SIDECAR_UI_ENTRYPOINT_AUX_PANE" for v in views))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "main.mjs")))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "app.js")))

    def test_corrupt_store_blocks_load_save_and_delete(self):
        path = Path(snippets_mcp.DEFAULT_STORE_PATH)
        fallback = path.with_name("fallback.json")
        fallback.write_text('{"snippets": []}', encoding="utf-8")
        with patch.dict(os.environ, {"PLUGIN_DATA": self.tmp.name}), patch.object(
            snippets_mcp, "FALLBACK_STORE_PATH", str(fallback)
        ):
            for original in (b'{"snippets":[', b'{"snippets":{}}'):
                path.write_bytes(original)
                with self.subTest(original=original, action="load"):
                    with self.assertRaisesRegex(ValueError, r"snippets\.json"):
                        snippets_mcp.load_store()
                for action, args in (("app_save", {"title": "new", "content": "text"}), ("app_delete", {"id": "old"})):
                    with self.subTest(original=original, action=action):
                        resp = snippets_mcp.handle_rpc_request({
                            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": {"name": action, "arguments": args},
                        })
                        self.assertEqual(path.read_bytes(), original)
                        self.assertTrue(resp["result"]["isError"])
                        self.assertIn("snippets.json", resp["result"]["content"][0]["text"])

    def test_save_and_delete(self):
        saved = snippets_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "app_save", "arguments": {"title": "测试模板", "alias": "t1", "content": "Hello {{$cursor}}"}},
            }
        )
        self.assertFalse(saved["result"]["isError"])
        sid = saved["result"]["structuredContent"]["savedId"]
        deleted = snippets_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "app_delete", "arguments": {"id": sid}}}
        )
        self.assertFalse(deleted["result"]["isError"])
        ids = [s["id"] for s in deleted["result"]["structuredContent"]["snippets"]]
        self.assertNotIn(sid, ids)


if __name__ == "__main__":
    unittest.main()
