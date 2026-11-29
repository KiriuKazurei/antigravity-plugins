"""
PreInvocation hook for antigravity-memory:
结合用户输入、工作区路径与近期工具报错指纹，毫秒级 RAG 检索并静默唤醒 Top-K 相关长期/犯错/RP 记忆。
内置阈值过滤、字符预算与会话冷却去重，绝不刷屏、绝不阻塞。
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
        import memory_core

        conv_id = str(payload.get("conversationId") or "default")
        user_input = str(payload.get("lastUserInput") or "")
        ws_list = payload.get("workspacePaths") if isinstance(payload.get("workspacePaths"), list) else []
        workspace = ws_list[0] if ws_list else str(payload.get("cwd") or "")

        cfg = memory_core.load_config()
        if not (cfg.get("recall") or {}).get("enabled", True):
            sys.stdout.write("{}\n")
            sys.stdout.flush()
            return

        store = memory_core.MemoryStore(cfg=cfg, readonly_fast=True)
        recalled = store.recall_for_turn(conv_id, user_input, workspace=workspace)
        text = str(recalled.get("text") or "").strip()
        if text:
            out = {
                "injectSteps": [
                    {
                        "systemMessage": {
                            "systemMessage": text,
                        }
                    }
                ]
            }
    except Exception:
        out = {}

    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
