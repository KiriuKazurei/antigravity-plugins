#!/usr/bin/env python3
"""Unit tests for scripts/manage_plugins.py."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import manage_plugins


class SidecarGateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def sidecar(self, directory="demo", key="api", name="list"):
        root = self.root / directory
        root.mkdir()
        (root / "plugin.json").write_text("{}", encoding="utf-8")
        (root / "server.py").write_text(
            "def handle_rpc_request(msg):\n"
            "    assert msg['method'] == 'tools/list'\n"
            f"    return {{'result': {{'tools': [{{'name': {name!r}}}]}}}}\n", encoding="utf-8")
        server = {"command": "python", "args": ["${PLUGIN_ROOT}/server.py"]}
        (root / "mcp_config.json").write_text(json.dumps({"mcpServers": {key: server}}), encoding="utf-8")
        return {"dir_name": directory, "path": root, "kind": "sidecar-mcp", "needs_host_loader": False}

    def test_invalid_configs_are_rejected(self):
        plugin = self.sidecar()
        for raw in ("{", "{}", '{"mcpServers":[]}', '{"mcpServers":{}}', '{"mcpServers":{"api":null}}'):
            with self.subTest(raw=raw):
                (plugin["path"] / "mcp_config.json").write_text(raw, encoding="utf-8")
                ok, errors = manage_plugins.validate_registry_and_mcp([plugin])
                self.assertFalse(ok)
                self.assertIn("mcp_config.json", " ".join(errors))

    def test_server_keys_are_short_and_globally_unique(self):
        plugins = [self.sidecar("one"), self.sidecar("two"), self.sidecar("three", "antigravity-bad")]
        ok, errors = manage_plugins.validate_registry_and_mcp(plugins)
        self.assertFalse(ok)
        self.assertIn("'api'", " ".join(errors))
        self.assertIn("antigravity-bad", " ".join(errors))

    def test_tool_name_limit_uses_the_full_name_of_each_server(self):
        plugin = self.sidecar(name="x" * 51)  # mcp_demo_api_ + 51 = 64
        self.assertEqual(manage_plugins.validate_registry_and_mcp([plugin]), (True, []))
        config = plugin["path"] / "mcp_config.json"
        servers = json.loads(config.read_text(encoding="utf-8"))["mcpServers"]
        servers["api2"] = servers["api"]
        config.write_text(json.dumps({"mcpServers": servers}), encoding="utf-8")
        ok, errors = manage_plugins.validate_registry_and_mcp([plugin])
        self.assertFalse(ok)
        self.assertIn("mcp_demo_api2_" + "x" * 51, " ".join(errors))


class ManagePluginsLegacyHostHooksTests(unittest.TestCase):
    def _make_mcp_app_plugin(self, root_dir, hooks_payload):
        src_dir = os.path.join(root_dir, "src", "antigravity-notifier")
        dst_root = os.path.join(root_dir, "plugins_root")
        os.makedirs(src_dir, exist_ok=True)
        os.makedirs(dst_root, exist_ok=True)

        with open(os.path.join(src_dir, "plugin.json"), "w", encoding="utf-8") as f:
            json.dump({"name": "antigravity-notifier", "version": "1.0.0"}, f)
        if hooks_payload is not None:
            with open(os.path.join(src_dir, "hooks.json"), "w", encoding="utf-8") as f:
                json.dump(hooks_payload, f)

        plugin = {
            "name": "antigravity-notifier",
            "dir_name": "antigravity-notifier",
            "path": src_dir,
            "kind": "mcp-app",
            "needs_host_loader": False,
            "ui_scripts": [],
        }
        return plugin, dst_root

    def test_sync_preserves_legitimate_mcp_app_hooks_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            plugin, dst_root = self._make_mcp_app_plugin(
                tmp,
                {"hooks": {"Stop": [{"command": "python scripts/notify_hook.py"}]}},
            )
            orig_root = manage_plugins.PLUGINS_ROOT
            manage_plugins.PLUGINS_ROOT = dst_root
            try:
                manage_plugins.sync_single_plugin(plugin)
                dst_hooks = os.path.join(dst_root, "antigravity-notifier", "hooks.json")
                self.assertTrue(
                    os.path.isfile(dst_hooks),
                    "sync_single_plugin must preserve legitimate non-host hooks.json for mcp-app",
                )
                self.assertEqual(
                    manage_plugins.count_unsynced_files(plugin),
                    0,
                    "count_unsynced_files must return 0 when legitimate hooks.json is synced",
                )
            finally:
                manage_plugins.PLUGINS_ROOT = orig_root

    def test_sync_removes_legacy_session_hook_file_for_mcp_app(self):
        with tempfile.TemporaryDirectory() as tmp:
            plugin, dst_root = self._make_mcp_app_plugin(tmp, None)
            dst_plugin = os.path.join(dst_root, "antigravity-notifier")
            os.makedirs(dst_plugin, exist_ok=True)
            stale_hooks = os.path.join(dst_plugin, "hooks.json")
            with open(stale_hooks, "w", encoding="utf-8") as f:
                json.dump({"hooks": {"SessionStart": [{"command": "python scripts/session_hook.py"}]}}, f)

            orig_root = manage_plugins.PLUGINS_ROOT
            manage_plugins.PLUGINS_ROOT = dst_root
            try:
                self.assertGreater(manage_plugins.count_unsynced_files(plugin), 0)
                manage_plugins.sync_single_plugin(plugin)
                self.assertFalse(
                    os.path.isfile(stale_hooks),
                    "sync_single_plugin must remove legacy session_hook hooks.json",
                )
                self.assertEqual(manage_plugins.count_unsynced_files(plugin), 0)
            finally:
                manage_plugins.PLUGINS_ROOT = orig_root


if __name__ == "__main__":
    unittest.main()
