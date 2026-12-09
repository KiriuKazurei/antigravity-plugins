"""
将零补丁 antigravity-notifier 插件同步至 ~/.gemini/config/plugins/。
"""

import os
import shutil
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.dirname(SCRIPT_DIR)
PLUGINS_ROOT = os.path.join(os.path.expanduser("~"), ".gemini", "config", "plugins")
PLUGIN_NAME = "antigravity-notifier"


def sync_notifier_plugin():
    app_html = os.path.join(PLUGIN_DIR, "app", "dist", "app.html")
    if not os.path.isfile(app_html):
        raise FileNotFoundError(f"缺少 MCP App 产物 {app_html}，请先执行 node tools/mcp-app-build/build.mjs")
    dst_dir = os.path.join(PLUGINS_ROOT, PLUGIN_NAME)
    if os.path.abspath(PLUGIN_DIR) == os.path.abspath(dst_dir):
        return dst_dir
    os.makedirs(dst_dir, exist_ok=True)
    preserve = {
        "loader.log",
        "heal.log",
        "heal_state.json",
        "notifier-config.json",
        "notify.log",
    }
    for root, dirs, files in os.walk(PLUGIN_DIR):
        dirs[:] = [d for d in dirs if d not in ("__pycache__", ".git")]
        rel_root = os.path.relpath(root, PLUGIN_DIR)
        dst_root = dst_dir if rel_root == "." else os.path.join(dst_dir, rel_root)
        os.makedirs(dst_root, exist_ok=True)
        for fn in files:
            if fn.endswith((".pyc", ".tmp")):
                continue
            if rel_root == "runtime" and fn in preserve and os.path.exists(os.path.join(dst_root, fn)):
                continue
            shutil.copy2(os.path.join(root, fn), os.path.join(dst_root, fn))
    print(f"已同步任务通知插件至: {dst_dir}")
    return dst_dir


def main():
    args = sys.argv[1:]
    if "--resources-dir" in args:
        idx = args.index("--resources-dir")
        if idx + 1 < len(args):
            args = args[:idx] + args[idx + 2 :]
    cmd = args[0] if args else "install"

    if cmd in ("install", "sync"):
        sync_notifier_plugin()
    elif cmd in ("status", "stage", "restore"):
        print("宿主状态检查与维护请使用仓库中的 scripts/manage_plugins.py。")
    else:
        print(f"未知参数: {cmd} (支持: sync, stage, install, status, restore)")
        sys.exit(1)


if __name__ == "__main__":
    main()
