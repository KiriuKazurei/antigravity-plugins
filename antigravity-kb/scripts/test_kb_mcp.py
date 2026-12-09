import os
from pathlib import Path
import sys
from unittest.mock import patch
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kb_mcp  # noqa: E402


class TestKbMcpApp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_default = kb_mcp.DEFAULT_VAULT_PATH
        self.old_cfg = kb_mcp.DEFAULT_CONFIG_PATH
        self.old_fallback_cfg = kb_mcp.FALLBACK_CONFIG_PATH
        kb_mcp.DEFAULT_VAULT_PATH = os.path.join(self.tmp.name, "vault")
        kb_mcp.DEFAULT_CONFIG_PATH = os.path.join(self.tmp.name, "kb-config.json")
        kb_mcp.FALLBACK_CONFIG_PATH = kb_mcp.DEFAULT_CONFIG_PATH
        os.makedirs(kb_mcp.DEFAULT_VAULT_PATH, exist_ok=True)

    def tearDown(self):
        kb_mcp.DEFAULT_VAULT_PATH = self.old_default
        kb_mcp.DEFAULT_CONFIG_PATH = self.old_cfg
        kb_mcp.FALLBACK_CONFIG_PATH = self.old_fallback_cfg
        self.tmp.cleanup()

    def test_initialize_declares_resources_and_tools(self):
        resp = kb_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        caps = resp["result"]["capabilities"]
        self.assertIn("tools", caps)
        self.assertIn("resources", caps)

    def test_tools_list_includes_aux_pane_entrypoint_and_app_only(self):
        resp = kb_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        tools = {t["name"]: t for t in resp["result"]["tools"]}
        self.assertIn("kb_open_panel", tools)
        self.assertNotIn("_meta", tools["kb_open_panel"])
        self.assertEqual(tools["kb_app_save_note"]["_meta"]["ui"]["visibility"], ["app"])

    def test_sidecar_manifest_and_assets(self):
        import json

        sc_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecars", "kb_panel")
        manifest_path = os.path.join(sc_dir, "sidecar.json")
        self.assertTrue(os.path.isfile(manifest_path))
        with open(manifest_path, "r", encoding="utf-8") as f:
            sc = json.load(f)
        self.assertTrue(sc.get("has_web_ui"))
        views = (sc.get("ui_config") or {}).get("views") or []
        self.assertTrue(any(v.get("entrypoint") == "SIDECAR_UI_ENTRYPOINT_AUX_PANE" for v in views))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "main.mjs")))
        self.assertTrue(os.path.isfile(os.path.join(sc_dir, "app.js")))

    def test_trash_preserves_both_versions_after_name_collision(self):
        vault = Path(kb_mcp.DEFAULT_VAULT_PATH)
        note = vault / "note.md"
        for body in ("first", "second"):
            note.write_text(body, encoding="utf-8")
            state = kb_mcp.tool_kb_app_delete_note({"rel_path": note.name})
            self.assertEqual(state["totalCount"], 0)
            self.assertFalse(note.exists())
        self.assertCountEqual([p.read_text("utf-8") for p in (vault / ".trash").rglob("*.md")],
                              ["first", "second"])

    def test_bom_frontmatter_on_disk_and_in_write_payload(self):
        note = Path(kb_mcp.DEFAULT_VAULT_PATH) / "filename.md"
        markdown = "---\ntitle: Metadata\ntags: [example]\n---\n# Heading\n"
        note.write_bytes(markdown.encode("utf-8-sig"))
        read = kb_mcp.tool_kb_read({"note": note.name})
        self.assertEqual(read["content"], markdown)
        self.assertEqual(read["tags"], ["example"])
        self.assertEqual(kb_mcp.tool_kb_app_get_state({})["notes"][0]["title"], "Metadata")
        self.assertEqual(kb_mcp.parse_markdown_meta("\ufeff" + markdown)["title"], "Metadata")
        self.assertEqual(kb_mcp.format_frontmatter_content("\ufeff" + markdown, title="Other"), markdown)

    def test_scan_limit_keeps_mtime_order_across_directories(self):
        vault = Path(kb_mcp.DEFAULT_VAULT_PATH)
        (vault / "sub").mkdir()
        for i, name in enumerate(("a.md", "b.md", "sub/c.md"), start=1):
            path = vault / name
            path.touch()
            os.utime(path, (i, i))
        with patch.object(kb_mcp, "MAX_SCAN_FILES", 2):
            notes = kb_mcp.scan_vault_notes(vault)
        self.assertEqual([n["rel_path"] for n in notes], ["b.md", "a.md"])

    def test_open_panel_and_crud_flow(self):
        saved = kb_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "kb_app_save_note",
                    "arguments": {"rel_path": "hello.md", "content": "# Hello\n\n- [ ] task1\n#test"},
                },
            }
        )
        self.assertFalse(saved["result"]["isError"])
        self.assertEqual(saved["result"]["structuredContent"]["totalCount"], 1)

        opened = kb_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "kb_open_panel", "arguments": {}}}
        )
        self.assertFalse(opened["result"]["isError"])
        sc = opened["result"]["structuredContent"]
        self.assertEqual(sc["totalCount"], 1)
        self.assertEqual(sc["initialNoteRef"], "hello.md")
        self.assertNotIn("content", sc["notes"][0])
        self.assertEqual(sc["notes"][0]["bytes"], os.path.getsize(os.path.join(kb_mcp.DEFAULT_VAULT_PATH, "hello.md")))

        # Missing content must be rejected instead of overwriting with empty string
        bad_write = kb_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 61,
                "method": "tools/call",
                "params": {"name": "kb_write", "arguments": {"rel_path": "hello.md"}},
            }
        )
        self.assertTrue(bad_write["result"]["isError"])

        deleted = kb_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {"name": "kb_app_delete_note", "arguments": {"rel_path": "hello.md"}},
            }
        )
        self.assertFalse(deleted["result"]["isError"])
        self.assertEqual(deleted["result"]["structuredContent"]["totalCount"], 0)

    def test_kb_append_rejects_unregistered_ad_hoc_vault(self):
        outside_dir = os.path.join(self.tmp.name, "outside")
        os.makedirs(outside_dir, exist_ok=True)
        outside_file = os.path.join(outside_dir, "AGENTS.md")
        with open(outside_file, "w", encoding="utf-8") as f:
            f.write("# Original\n")

        res = kb_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "kb_append",
                    "arguments": {
                        "vault": outside_dir,
                        "note": "AGENTS.md",
                        "content": "injected content",
                    },
                },
            }
        )
        self.assertTrue(res["result"]["isError"], "kb_append must reject unregistered ad-hoc vault")
        with open(outside_file, "r", encoding="utf-8") as f:
            self.assertEqual(f.read(), "# Original\n")

        res_new = kb_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "kb_append",
                    "arguments": {
                        "vault": outside_dir,
                        "note": "pwned.md",
                        "content": "injected content",
                    },
                },
            }
        )
        self.assertTrue(res_new["result"]["isError"], "kb_append must reject creating files in unregistered vault")
        self.assertFalse(os.path.exists(os.path.join(outside_dir, "pwned.md")))


if __name__ == "__main__":
    unittest.main()
