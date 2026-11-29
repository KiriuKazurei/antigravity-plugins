"""
SessionStart hook for antigravity-memory:
1. 执行 plugin_host 宿主自愈检查（与其他 hybrid 插件一致）
2. 注入当前工作区/全局核心长期记忆、高危避坑摘要与活跃 RP 档案摘要
始终输出合法 JSON 并以退出码 0 结束，绝不阻塞会话。
"""

import json
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)


def _read_stdin_json():
    try:
        raw = sys.stdin.read().strip()
        return json.loads(raw) if raw else {}
    except Exception:
        return {}


def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")

    payload = _read_stdin_json()
    out = {}

    try:
        import plugin_host

        heal_res = plugin_host.run_session_hook()
        if isinstance(heal_res, dict):
            out.update(heal_res)
    except Exception:
        pass

    try:
        import memory_core

        ws_list = payload.get("workspacePaths") if isinstance(payload.get("workspacePaths"), list) else []
        workspace = ws_list[0] if ws_list else str(payload.get("cwd") or "")
        store = memory_core.MemoryStore(readonly_fast=True)
        summary = store.build_session_start_context(workspace=workspace)
        if summary:
            steps = out.get("injectSteps") if isinstance(out.get("injectSteps"), list) else []
            steps.append({"systemMessage": {"systemMessage": summary}})
            out["injectSteps"] = steps
    except Exception as exc:
        try:
            log_path = os.path.join(os.path.dirname(SCRIPT_DIR), "runtime", "heal.log")
            os.makedirs(os.path.dirname(log_path), exist_ok=True)
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(f"[hook_session_start error] {exc}\n")
        except Exception:
            pass

    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
