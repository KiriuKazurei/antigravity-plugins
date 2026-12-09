import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import notifier_mcp  # noqa: E402
import notify_hook  # noqa: E402


class TestNotifierMcpApp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        plugin_env = patch.dict(os.environ, {"PLUGIN_DATA": ""})
        plugin_env.start()
        self.addCleanup(plugin_env.stop)
        self.old_cfg = notifier_mcp.DEFAULT_CONFIG_PATH
        self.old_fb = notifier_mcp.FALLBACK_CONFIG_PATH
        notifier_mcp.DEFAULT_CONFIG_PATH = os.path.join(self.tmp.name, "notifier-config.json")
        notifier_mcp.FALLBACK_CONFIG_PATH = notifier_mcp.DEFAULT_CONFIG_PATH

    def tearDown(self):
        notifier_mcp.DEFAULT_CONFIG_PATH = self.old_cfg
        notifier_mcp.FALLBACK_CONFIG_PATH = self.old_fb
        self.tmp.cleanup()

    def test_plugin_data_wins_for_hook_and_mcp(self):
        data = Path(self.tmp.name) / "data"
        data.mkdir()
        filename = "notifier-config.json"
        (data / filename).write_text('{"titlePrefix":"preferred"}', encoding="utf-8")
        Path(notifier_mcp.DEFAULT_CONFIG_PATH).write_text('{"titlePrefix":"runtime"}', encoding="utf-8")
        with patch.dict(os.environ, {"PLUGIN_DATA": str(data)}), patch.object(
            notify_hook, "CONFIG_PATH", notifier_mcp.DEFAULT_CONFIG_PATH
        ):
            for module in (notify_hook, notifier_mcp):
                with self.subTest(module=module.__name__):
                    self.assertEqual(module.load_config()["titlePrefix"], "preferred")

    def test_business_codes_on_http_success(self):
        from io import BytesIO

        for provider, field, message_field in (
            ("feishu", "code", "msg"), ("feishu", "StatusCode", "StatusMessage"),
            ("wecom", "errcode", "errmsg"),
        ):
            cfg = {"provider": provider, "webhookUrl": "https://example.invalid/test"}
            event = notify_hook.classify_stop_event({}, cfg)
            for code in (0, 12345):
                body = {"padding": "x" * 210, field: code, message_field: "机器人回复"}
                response = BytesIO(json.dumps(body).encode())
                response.status = 200
                with self.subTest(provider=provider, field=field, code=code), patch.object(
                    notify_hook.urllib.request, "urlopen", return_value=response
                ), patch.object(notify_hook, "write_notify_log"):
                    ok, message = notify_hook.deliver_webhook(cfg, event)
                    self.assertEqual(ok, code == 0)
                    if code:
                        self.assertIn(str(code), message)
                        self.assertIn("机器人回复", message)

    def test_test_push_uses_utf8_in_both_processes(self):
        result = subprocess.CompletedProcess([], 1, "推送失败", "")
        with patch.object(subprocess, "run", return_value=result) as run:
            result = notifier_mcp.tool_app_test_push({})["testResult"]
        self.assertEqual(result["message"], "推送失败")
        self.assertEqual(run.call_args.kwargs.get("encoding"), "utf-8")
        self.assertEqual(run.call_args.kwargs.get("errors"), "replace")
        self.assertEqual(run.call_args.kwargs["env"]["PYTHONIOENCODING"], "utf-8")

    def test_hook_respects_config_and_manifest_default(self):
        home = Path(self.tmp.name)
        config = home / ".gemini" / "config" / "config.json"
        config.parent.mkdir(parents=True)
        plugin = home / "plugin-directory"
        plugin.mkdir()
        manifest = plugin / "plugin.json"
        manifest.write_text(json.dumps({"name": "notifier", "disabled": True}), encoding="utf-8")
        with patch.dict(os.environ, {"HOME": str(home), "USERPROFILE": str(home)}), patch.object(
            notify_hook, "PLUGIN_DIR", str(plugin)
        ):
            self.assertFalse(notify_hook.is_plugin_enabled())
            for key, enabled in (("notifier", True), ("notifier", False), (plugin.name, True)):
                with self.subTest(key=key, enabled=enabled):
                    config.write_text(json.dumps({"plugins": {key: {"enabled": enabled}}}), encoding="utf-8")
                    self.assertEqual(notify_hook.is_plugin_enabled(), enabled)
            config.write_text("{}", encoding="utf-8")
            manifest.write_text("{}", encoding="utf-8")
            self.assertTrue(notify_hook.is_plugin_enabled())

    def test_installer_zero_patch_commands(self):
        script = Path(__file__).with_name("install_notifier.py")
        for command in ([], ["sync"], ["status"], ["stage"], ["restore"]):
            with self.subTest(command=command), tempfile.TemporaryDirectory(dir=self.tmp.name) as home:
                proc = subprocess.run([sys.executable, str(script), *command], capture_output=True,
                                      text=True, env={**os.environ, "HOME": home, "USERPROFILE": home})
                self.assertEqual(proc.returncode, 0, proc.stderr)
                if command in ([], ["sync"]):
                    self.assertTrue((Path(home) / ".gemini/config/plugins/antigravity-notifier/plugin.json").is_file())
                else:
                    self.assertIn("scripts/manage_plugins.py", proc.stdout)

    def test_entrypoint_is_global_only_and_html_reads(self):
        tlist = notifier_mcp.handle_rpc_request({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        tools = {t["name"]: t for t in tlist["result"]["tools"]}
        meta = tools["open_panel"]["_meta"]
        self.assertEqual(meta["ui"]["resourceUri"], "ui://notifier/app.html")
        eps = meta["com.google.antigravity/ui"]["entrypoints"]
        self.assertEqual(eps, [{"type": "global", "title": "远程推送"}])

        rread = notifier_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 2, "method": "resources/read", "params": {"uri": "ui://notifier/app.html"}}
        )
        self.assertIn("<!doctype html>", rread["result"]["contents"][0]["text"].lower())

        sc_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecars")
        self.assertFalse(os.path.exists(sc_dir), "notifier must not register right-pane sidecar")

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

    def test_open_panel_redacts_secrets_while_app_get_state_keeps_full_config(self):
        import json

        notifier_mcp.handle_rpc_request(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "app_save_config",
                    "arguments": {
                        "config": {
                            "enabled": True,
                            "provider": "feishu",
                            "webhookUrl": "https://open.feishu.cn/open-apis/bot/v2/hook/super-secret-hook-id",
                            "secret": "my-feishu-signing-secret",
                            "telegramBotToken": "123456789:AAH_SUPER_SECRET_BOT_TOKEN",
                            "telegramChatId": "998877",
                        }
                    },
                },
            }
        )

        opened = notifier_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "open_panel", "arguments": {}}}
        )
        self.assertFalse(opened["result"]["isError"])
        serialized = json.dumps(opened, ensure_ascii=False)
        self.assertNotIn("my-feishu-signing-secret", serialized)
        self.assertNotIn("AAH_SUPER_SECRET_BOT_TOKEN", serialized)
        self.assertNotIn("super-secret-hook-id", serialized)

        app_state = notifier_mcp.handle_rpc_request(
            {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "app_get_state", "arguments": {}}}
        )
        self.assertFalse(app_state["result"]["isError"])
        full_cfg = app_state["result"]["structuredContent"]["config"]
        self.assertEqual(full_cfg["secret"], "my-feishu-signing-secret")
        self.assertEqual(full_cfg["telegramBotToken"], "123456789:AAH_SUPER_SECRET_BOT_TOKEN")

    def test_notify_hook_sanitizes_tokens_in_error_text(self):
        import notify_hook  # noqa: E402

        raw = "URLError: https://api.telegram.org/bot123456:AAH_SECRET_XYZ/sendMessage failed; hook/abc123def456?key=mykey999"
        cleaned = notify_hook.sanitize_error_text(raw)
        self.assertNotIn("AAH_SECRET_XYZ", cleaned)
        self.assertNotIn("abc123def456", cleaned)
        self.assertNotIn("mykey999", cleaned)


if __name__ == "__main__":
    unittest.main()
