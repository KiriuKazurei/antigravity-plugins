"""
PostToolUse hook for antigravity-memory:
仅当工具执行返回 error 时记录报错指纹到会话临时缓存，供下一轮 PreInvocation 优先唤醒犯错避坑记忆。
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

    try:
        raw = sys.stdin.read()
        # 待机极速短路：绝大多数工具调用无 error，无需解析 JSON 或加载 memory_core
        if '"error"' not in raw:
            sys.stdout.write("{}\n")
            sys.stdout.flush()
            return
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        payload = {}

    try:
        err = str(payload.get("error") or "").strip()
        if err:
            import memory_core

            conv_id = str(payload.get("conversationId") or "default")
            tool_call = payload.get("toolCall") if isinstance(payload.get("toolCall"), dict) else {}
            tool_name = str(tool_call.get("name") or "")
            args_obj = tool_call.get("args") if isinstance(tool_call.get("args"), dict) else {}
            args_summary = str(args_obj.get("CommandLine") or args_obj.get("Path") or "")[:200]
            store = memory_core.MemoryStore()
            store.record_tool_error(conv_id, tool_name, err, args_summary)
    except Exception:
        pass

    sys.stdout.write("{}\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
