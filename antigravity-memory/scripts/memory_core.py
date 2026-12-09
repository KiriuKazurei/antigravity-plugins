"""
Antigravity 长期记忆与犯错记忆核心引擎 (memory_core.py)
零第三方依赖（纯 Python 标准库）：
- Markdown + YAML Frontmatter 作为人类可读的唯一真相源 (~/.gemini/memory/)
- SQLite + FTS5 + BM25 + 中英文 2-gram 切词 + 错误指纹加权作为本地毫秒级检索引擎
- 预留可选 OpenAI 兼容 / Ollama Embedding API 向量检索扩展（RRF 融合，超时/离线自动降级）
- 提供 SessionStart / PostToolUse / PreInvocation 所需的唤醒、冷却去重与 AGENTS.md 建议生成能力
- 支持 --rpc CLI 入口，供 pluginLoader.js Loopback Bridge 与侧边栏 UI 直接调用
"""

import contextlib
import datetime
import hashlib
import json
import math
import os
import pathlib
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.dirname(SCRIPT_DIR)
DEFAULT_CONFIG_PATH = os.path.join(PLUGIN_DIR, "runtime", "memory-config.json")
FALLBACK_CONFIG_PATH = os.path.join(
    os.path.expanduser("~"),
    ".gemini",
    "config",
    "plugins",
    "antigravity-memory",
    "runtime",
    "memory-config.json",
)
DEFAULT_MEMORY_ROOT = os.path.join(os.path.expanduser("~"), ".gemini", "memory")

VALID_KINDS = ("long_term", "mistake", "rp")
VALID_STATUSES = ("active", "candidate", "archived")
VALID_SCOPES = ("global", "workspace", "rp")
VALID_SEVERITIES = ("low", "medium", "high")

DEFAULT_CATEGORIES = {
    "long_term": "workflow",
    "mistake": "bug",
    "rp": "event",
}

DEFAULT_CONFIG = {
    "memoryRoot": "",
    "activeRpProfile": "",
    "rpProfiles": {},
    "recall": {
        "enabled": True,
        "sessionStartMode": "off",
        "sessionStartMaxChars": 1400,
        "preInvocationMaxChars": 1200,
        "topK": 3,
        "minScore": 0.45,
        "cooldownTurns": 6,
    },
    "embedding": {
        "enabled": False,
        "endpoint": "",
        "model": "",
        "apiKey": "",
        "timeoutMs": 800,
    },
}


def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def get_config_path():
    env_cfg = os.environ.get("AGY_MEMORY_CONFIG")
    if env_cfg:
        return env_cfg
    plugin_data = os.environ.get("PLUGIN_DATA")
    if plugin_data:
        return os.path.join(plugin_data, "memory-config.json")
    if os.path.exists(DEFAULT_CONFIG_PATH):
        return DEFAULT_CONFIG_PATH
    if os.path.exists(FALLBACK_CONFIG_PATH):
        return FALLBACK_CONFIG_PATH
    return DEFAULT_CONFIG_PATH


def _deep_merge(base, override):
    out = dict(base)
    if not isinstance(override, dict):
        return out
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config():
    candidates = [get_config_path(), DEFAULT_CONFIG_PATH, FALLBACK_CONFIG_PATH]
    raw = {}
    for p in candidates:
        if p and os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    raw = loaded
                    break
            except Exception:
                continue
    return _deep_merge(DEFAULT_CONFIG, raw)


def save_config(cfg):
    merged = _deep_merge(DEFAULT_CONFIG, cfg if isinstance(cfg, dict) else {})
    path = get_config_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix="memcfg_", suffix=".tmp", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(merged, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    return merged


TRIVIAL_ACKS = frozenset(
    {
        "ok", "yes", "no", "hi", "hello", "thanks", "thx", "continue", "go", "done",
        "好的", "好", "继续", "谢谢", "收到", "明白", "可以", "行", "嗯", "嗯嗯", "确认", "批准", "开始",
    }
)


def is_trivial_user_input(text):
    cleaned = re.sub(r"[\s\W_]+", "", str(text or "").strip()).lower()
    return len(cleaned) < 4 or cleaned in TRIVIAL_ACKS


def resolve_memory_root_path(cfg=None):
    """仅解析记忆根目录路径，不主动创建目录（用于待机低功耗零 IO 检查）。"""
    env_home = os.environ.get("AGY_MEMORY_HOME")
    if env_home and env_home.strip():
        return os.path.abspath(os.path.expanduser(env_home.strip()))
    c = cfg if isinstance(cfg, dict) else load_config()
    configured = str(c.get("memoryRoot") or "").strip()
    return os.path.abspath(os.path.expanduser(configured)) if configured else DEFAULT_MEMORY_ROOT


def get_memory_root(cfg=None):
    root = resolve_memory_root_path(cfg)
    for sub in ("long_term", "mistakes", "rp", ".index", ".archive"):
        os.makedirs(os.path.join(root, sub), exist_ok=True)
    os.makedirs(os.path.join(root, ".index", "session_state"), exist_ok=True)
    return root


def normalize_workspace(workspace):
    raw = str(workspace or "").strip()
    if not raw:
        return ""
    if raw.lower().startswith("file:///"):
        raw = raw[8:]
        if os.name != "nt" and not raw.startswith("/"):
            raw = "/" + raw
    norm = os.path.normpath(raw).replace("\\", "/")
    if os.name == "nt":
        norm = norm.lower()
    return norm.rstrip("/")


def sanitize_slug(text, max_len=36):
    cleaned = re.sub(r"[^\w\u4e00-\u9fff-]+", "-", str(text or "").strip())
    cleaned = re.sub(r"-{2,}", "-", cleaned).strip("-_")
    if not cleaned:
        return "note"
    return cleaned[:max_len].strip("-_") or "note"


def sanitize_profile_id(text):
    cleaned = re.sub(r"[^a-zA-Z0-9_\u4e00-\u9fff-]+", "-", str(text or "").strip()).strip("-")
    return cleaned[:48]


def _yaml_escape(val):
    s = str(val or "")
    s = s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ").replace("\r", "")
    return f'"{s}"'


def parse_tags(raw):
    if isinstance(raw, list):
        items = raw
    elif isinstance(raw, str):
        items = re.split(r"[,，\s]+", raw.strip())
    else:
        items = []
    out = []
    seen = set()
    for it in items:
        t = str(it or "").strip().lstrip("#")
        if t and t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out


def serialize_memory_markdown(rec):
    tags = parse_tags(rec.get("tags"))
    tags_yaml = "[" + ", ".join(_yaml_escape(t) for t in tags) + "]"
    lines = [
        "---",
        f"id: {_yaml_escape(rec['id'])}",
        f"kind: {rec['kind']}",
        f"category: {_yaml_escape(rec.get('category') or DEFAULT_CATEGORIES.get(rec['kind'], 'general'))}",
        f"title: {_yaml_escape(rec.get('title') or '')}",
        f"scope: {rec.get('scope') or 'global'}",
        f"workspace: {_yaml_escape(rec.get('workspace') or '')}",
        f"rp_profile: {_yaml_escape(rec.get('rp_profile') or '')}",
        f"status: {rec.get('status') or 'active'}",
        f"confidence: {float(rec.get('confidence', 0.85)):.2f}",
        f"severity: {rec.get('severity') or 'medium'}",
        f"pinned: {'true' if rec.get('pinned') else 'false'}",
        f"tags: {tags_yaml}",
        f"error_signature: {_yaml_escape(rec.get('error_signature') or '')}",
        f"hit_count: {int(rec.get('hit_count') or 0)}",
        f"last_hit_at: {_yaml_escape(rec.get('last_hit_at') or '')}",
        f"created_at: {_yaml_escape(rec.get('created_at') or now_iso())}",
        f"updated_at: {_yaml_escape(rec.get('updated_at') or now_iso())}",
        "---",
        "",
        str(rec.get("content") or "").strip(),
        "",
    ]
    return "\n".join(lines)


def _unquote_yaml(v):
    s = v.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        inner = s[1:-1]
        if s[0] == '"':
            inner = inner.replace('\\"', '"').replace("\\\\", "\\")
        return inner
    return s


def parse_memory_markdown(raw_text, fallback_id=""):
    text = str(raw_text or "")
    lines = text.splitlines()
    meta = {}
    body_start = 0

    if lines and lines[0].strip() == "---":
        end_idx = -1
        for i in range(1, min(len(lines), 100)):
            if lines[i].strip() in ("---", "..."):
                end_idx = i
                break
        if end_idx > 0:
            body_start = end_idx + 1
            in_tags = False
            for i in range(1, end_idx):
                line = lines[i]
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if re.match(r"^[ \t]+-\s+", line) and in_tags:
                    meta.setdefault("tags", []).append(_unquote_yaml(stripped[2:].strip()))
                    continue
                in_tags = False
                if ":" in stripped:
                    k, v = stripped.split(":", 1)
                    k = k.strip().lower()
                    v = v.strip()
                    if k == "tags":
                        if v.startswith("[") and v.endswith("]"):
                            inner = v[1:-1].strip()
                            if inner:
                                meta["tags"] = [_unquote_yaml(p) for p in inner.split(",") if p.strip()]
                            else:
                                meta["tags"] = []
                        elif v:
                            meta["tags"] = parse_tags(v)
                        else:
                            meta["tags"] = []
                            in_tags = True
                    else:
                        meta[k] = _unquote_yaml(v)

    body = "\n".join(lines[body_start:]).strip()
    kind = meta.get("kind", "long_term")
    if kind not in VALID_KINDS:
        kind = "long_term"
    status = meta.get("status", "active")
    if status not in VALID_STATUSES:
        status = "active"
    scope = meta.get("scope", "rp" if kind == "rp" else "global")
    if scope not in VALID_SCOPES:
        scope = "global"
    severity = meta.get("severity", "medium")
    if severity not in VALID_SEVERITIES:
        severity = "medium"

    try:
        confidence = max(0.0, min(1.0, float(meta.get("confidence", 0.85))))
    except Exception:
        confidence = 0.85
    try:
        hit_count = max(0, int(meta.get("hit_count", 0)))
    except Exception:
        hit_count = 0

    pinned_raw = str(meta.get("pinned", "false")).strip().lower()
    pinned = pinned_raw in ("true", "1", "yes", "on")

    title = str(meta.get("title") or "").strip()
    if not title:
        for ln in body.splitlines():
            s = ln.strip()
            if s.startswith("#"):
                title = s.lstrip("#").strip()
                break
        if not title:
            title = (body[:48] or fallback_id or "Untitled Memory").replace("\n", " ")

    return {
        "id": str(meta.get("id") or fallback_id or f"mem_{uuid.uuid4().hex[:10]}"),
        "kind": kind,
        "category": str(meta.get("category") or DEFAULT_CATEGORIES.get(kind, "general")),
        "title": title,
        "scope": scope,
        "workspace": normalize_workspace(meta.get("workspace", "")),
        "rp_profile": sanitize_profile_id(meta.get("rp_profile", "")),
        "status": status,
        "confidence": confidence,
        "severity": severity,
        "pinned": pinned,
        "tags": parse_tags(meta.get("tags", [])),
        "error_signature": str(meta.get("error_signature") or "").strip(),
        "hit_count": hit_count,
        "last_hit_at": str(meta.get("last_hit_at") or "").strip(),
        "created_at": str(meta.get("created_at") or now_iso()).strip(),
        "updated_at": str(meta.get("updated_at") or now_iso()).strip(),
        "content": body,
    }


# ==================== 中英文混合分词（零依赖 FTS5 增强） ====================

_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_ASCII_TOKEN_RE = re.compile(r"[a-zA-Z0-9_.-]+")
_CAMEL_SPLIT_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")

# 高频中文停用词与泛化词（仅用于查询词提取，保留具体技术词与英文标识符）
_ZH_STOPWORDS = frozenset(
    {
        "的", "了", "在", "是", "我", "你", "他", "她", "它", "们", "这", "那", "和", "与", "或",
        "就", "都", "也", "还", "很", "把", "被", "让", "给", "从", "到", "为", "对", "于", "吗",
        "呢", "吧", "啊", "呀", "哦", "嗯", "嘛", "哇", "个", "中", "上", "下", "来", "去", "说",
        "错误", "问题", "时候", "检查", "提示", "这里", "那里", "不是", "什么", "怎么", "如何",
        "为什么", "可以", "需要", "没有", "已经", "一个", "这个", "那个", "那么", "接下来",
        "安排", "进行", "我们", "你们", "他们", "自己", "如果", "因为", "所以", "但是", "或者",
        "以及", "通过", "使用", "完成", "开始", "继续", "一下", "目前", "现在", "今天", "刚才",
        "还是", "就是", "只是", "都是", "也是", "还有", "然后", "而且", "不过", "虽然", "可能",
        "应该", "必须", "是否", "是不是", "的话", "看看", "帮我", "请问", "觉得", "感觉", "知道",
        "看到", "出现", "发生", "导致", "造成", "影响", "修复", "任务", "处理", "解决", "排查",
        "分析", "确认", "现象", "做法", "原因", "情况", "方式", "方法", "怎么修",
    }
)
_ZH_PARTICLE_CHARS = frozenset("的了吗呢吧啊呀哦嗯嘛哇跟也")


def tokenize_for_fts(text):
    """将中英文与代码标识符转为适合 SQLite FTS5 unicode61 检索的 token 串。"""
    s = str(text or "")
    if not s.strip():
        return ""
    tokens = []

    for m in _ASCII_TOKEN_RE.finditer(s):
        raw_tok = m.group(0)
        low = raw_tok.lower()
        tokens.append(low)
        # 拆分 snake_case / kebab-case / dot.path / camelCase
        parts = re.split(r"[_.-]+", raw_tok)
        for p in parts:
            if not p:
                continue
            pl = p.lower()
            if pl != low:
                tokens.append(pl)
            for cp in _CAMEL_SPLIT_RE.split(p):
                cpl = cp.lower()
                if cpl and cpl != pl and cpl != low:
                    tokens.append(cpl)

    for m in _CJK_RUN_RE.finditer(s):
        run = m.group(0)
        n = len(run)
        if n == 1:
            tokens.append(run)
        else:
            # 2-gram + 关键 3-gram + 单字兜底
            for i in range(n - 1):
                tokens.append(run[i : i + 2])
            if n >= 3 and n <= 16:
                for i in range(n - 2):
                    tokens.append(run[i : i + 3])
            for ch in run:
                tokens.append(ch)

    return " ".join(tokens)


def extract_query_terms(query):
    """提取去重后的高信息量检索词（用于 FTS MATCH 与签名匹配）。"""
    s = str(query or "").strip()
    if not s:
        return []
    terms = []
    seen = set()

    def _add(tok, is_cjk=False):
        t = tok.strip().lower()
        if not t or t in seen:
            return
        # 过滤纯标点与过短噪声
        if re.fullmatch(r"[\W_]+", t):
            return
        if is_cjk:
            if t in _ZH_STOPWORDS:
                return
            if len(t) == 2 and (t[0] in _ZH_PARTICLE_CHARS or t[1] in _ZH_PARTICLE_CHARS):
                return
        seen.add(t)
        terms.append(t)

    for m in _ASCII_TOKEN_RE.finditer(s):
        raw_tok = m.group(0)
        if len(raw_tok) >= 2:
            _add(raw_tok)
        for p in re.split(r"[_.-]+", raw_tok):
            if len(p) >= 2:
                _add(p)
                for cp in _CAMEL_SPLIT_RE.split(p):
                    if len(cp) >= 2:
                        _add(cp)

    for m in _CJK_RUN_RE.finditer(s):
        run = m.group(0)
        n = len(run)
        if n == 1:
            _add(run, is_cjk=True)
        else:
            for i in range(n - 1):
                _add(run[i : i + 2], is_cjk=True)
            if n <= 4:
                _add(run, is_cjk=True)

    return terms[:32]


def build_fts_match_expr(terms):
    safe = []
    for t in terms:
        clean = re.sub(r'[^a-zA-Z0-9\u4e00-\u9fff]+', "", t)
        if clean:
            safe.append(f'"{clean}"')
    if not safe:
        return ""
    return " OR ".join(safe[:24])


# ==================== 可选 Embedding 客户端（零依赖 urllib） ====================

def fetch_embedding(text, cfg=None, timeout_override_ms=None):
    c = cfg if isinstance(cfg, dict) else load_config()
    emb = c.get("embedding") if isinstance(c.get("embedding"), dict) else {}
    if not emb.get("enabled"):
        return None
    endpoint = str(emb.get("endpoint") or "").strip()
    model = str(emb.get("model") or "").strip()
    if not endpoint or not model:
        return None
    api_key = str(emb.get("apiKey") or "").strip()
    timeout_ms = timeout_override_ms if timeout_override_ms is not None else int(emb.get("timeoutMs") or 800)
    timeout_sec = max(0.15, min(15.0, float(timeout_ms) / 1000.0))

    payload = json.dumps({"model": model, "input": str(text or "")[:3000]}).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    req = urllib.request.Request(endpoint, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        if isinstance(data, dict):
            if isinstance(data.get("data"), list) and data["data"]:
                vec = data["data"][0].get("embedding")
                if isinstance(vec, list) and vec:
                    return [float(x) for x in vec]
            if isinstance(data.get("embedding"), list) and data["embedding"]:
                return [float(x) for x in data["embedding"]]
    except Exception:
        return None
    return None


def cosine_similarity(v1, v2):
    if not v1 or not v2 or len(v1) != len(v2):
        return 0.0
    dot = 0.0
    n1 = 0.0
    n2 = 0.0
    for a, b in zip(v1, v2):
        dot += a * b
        n1 += a * a
        n2 += b * b
    if n1 <= 0.0 or n2 <= 0.0:
        return 0.0
    return dot / (math.sqrt(n1) * math.sqrt(n2))


# ==================== SQLite 索引层与存储管理 ====================

class MemoryStore:
    def __init__(self, root=None, cfg=None, readonly_fast=False):
        self.cfg = cfg if isinstance(cfg, dict) else load_config()
        self.root = os.path.abspath(root) if root else resolve_memory_root_path(self.cfg)
        self.db_path = os.path.join(self.root, ".index", "memory.db")
        self.stamp_path = os.path.join(self.root, ".index", "sync_stamp.json")
        self._last_sync_mono = 0.0
        self._last_dir_fp = ""
        self._has_db = os.path.isfile(self.db_path)

        if not self._has_db:
            if readonly_fast:
                return
            for sub in ("long_term", "mistakes", "rp", ".index", ".archive"):
                os.makedirs(os.path.join(self.root, sub), exist_ok=True)
            os.makedirs(os.path.join(self.root, ".index", "session_state"), exist_ok=True)
            self._init_db()
            self._has_db = True

    def _ensure_ready(self):
        if self._has_db and os.path.isfile(self.db_path):
            return
        for sub in ("long_term", "mistakes", "rp", ".index", ".archive"):
            os.makedirs(os.path.join(self.root, sub), exist_ok=True)
        os.makedirs(os.path.join(self.root, ".index", "session_state"), exist_ok=True)
        self._init_db()
        self._has_db = True

    def _compute_dir_fingerprint(self):
        parts = []
        for sub in ("long_term", "mistakes", "rp"):
            dpath = os.path.join(self.root, sub)
            try:
                st = os.stat(dpath)
                entries = os.listdir(dpath)
                parts.append(f"{sub}:{int(st.st_mtime)}:{len(entries)}")
                if sub == "rp":
                    for ent in sorted(entries):
                        sub_rp = os.path.join(dpath, ent)
                        if os.path.isdir(sub_rp):
                            rst = os.stat(sub_rp)
                            parts.append(f"rp/{ent}:{int(rst.st_mtime)}:{len(os.listdir(sub_rp))}")
            except OSError:
                parts.append(f"{sub}:0:0")
        return "|".join(parts)

    def _write_sync_stamp(self, dir_fp):
        try:
            with open(self.stamp_path, "w", encoding="utf-8") as f:
                json.dump({"ts": time.time(), "fp": dir_fp}, f)
        except OSError:
            pass

    def _can_skip_sync_by_ttl(self, dir_fp, ttl_sec=15.0):
        try:
            if not os.path.isfile(self.stamp_path):
                return False
            with open(self.stamp_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return False
            return data.get("fp") == dir_fp and (time.time() - float(data.get("ts") or 0.0)) < ttl_sec
        except Exception:
            return False

    @contextlib.contextmanager
    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_db(self):
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS memories (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    category TEXT NOT NULL,
                    title TEXT NOT NULL,
                    scope TEXT NOT NULL,
                    workspace TEXT NOT NULL,
                    rp_profile TEXT NOT NULL,
                    status TEXT NOT NULL,
                    confidence REAL NOT NULL,
                    severity TEXT NOT NULL,
                    pinned INTEGER NOT NULL,
                    tags_json TEXT NOT NULL,
                    error_signature TEXT NOT NULL,
                    hit_count INTEGER NOT NULL,
                    last_hit_at TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    content TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    mtime REAL NOT NULL,
                    content_hash TEXT NOT NULL
                );
                """
            )
            conn.execute(
                """
                CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
                    id UNINDEXED,
                    title_tok,
                    body_tok,
                    tags_tok,
                    sig_tok
                );
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS memory_embeddings (
                    memory_id TEXT PRIMARY KEY,
                    model TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    vector_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                """
            )
            conn.commit()

    def _iter_markdown_files(self):
        scan_dirs = [
            os.path.join(self.root, "long_term"),
            os.path.join(self.root, "mistakes"),
            os.path.join(self.root, "rp"),
        ]
        for base in scan_dirs:
            if not os.path.isdir(base):
                continue
            for dirpath, _dirnames, filenames in os.walk(base):
                for fn in filenames:
                    if fn.lower().endswith((".md", ".markdown")):
                        yield os.path.join(dirpath, fn)

    def _compute_hash(self, text):
        return hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()[:24]

    def _upsert_row(self, conn, rec, file_path, mtime, content_hash):
        tags_json = json.dumps(parse_tags(rec.get("tags")), ensure_ascii=False)
        conn.execute(
            """
            INSERT INTO memories (
                id, kind, category, title, scope, workspace, rp_profile, status,
                confidence, severity, pinned, tags_json, error_signature,
                hit_count, last_hit_at, created_at, updated_at, content,
                file_path, mtime, content_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                kind=excluded.kind,
                category=excluded.category,
                title=excluded.title,
                scope=excluded.scope,
                workspace=excluded.workspace,
                rp_profile=excluded.rp_profile,
                status=excluded.status,
                confidence=excluded.confidence,
                severity=excluded.severity,
                pinned=excluded.pinned,
                tags_json=excluded.tags_json,
                error_signature=excluded.error_signature,
                hit_count=excluded.hit_count,
                last_hit_at=excluded.last_hit_at,
                created_at=excluded.created_at,
                updated_at=excluded.updated_at,
                content=excluded.content,
                file_path=excluded.file_path,
                mtime=excluded.mtime,
                content_hash=excluded.content_hash
            """,
            (
                rec["id"],
                rec["kind"],
                rec["category"],
                rec["title"],
                rec["scope"],
                rec["workspace"],
                rec["rp_profile"],
                rec["status"],
                float(rec["confidence"]),
                rec["severity"],
                1 if rec["pinned"] else 0,
                tags_json,
                rec["error_signature"],
                int(rec["hit_count"]),
                rec["last_hit_at"],
                rec["created_at"],
                rec["updated_at"],
                rec["content"],
                file_path,
                float(mtime),
                content_hash,
            ),
        )
        conn.execute("DELETE FROM memories_fts WHERE id = ?", (rec["id"],))
        conn.execute(
            """
            INSERT INTO memories_fts (id, title_tok, body_tok, tags_tok, sig_tok)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                rec["id"],
                tokenize_for_fts(rec["title"]),
                tokenize_for_fts(rec["content"]),
                tokenize_for_fts(" ".join(parse_tags(rec.get("tags")))),
                tokenize_for_fts(rec["error_signature"]),
            ),
        )

    def sync_index(self, force=False, allow_ttl_skip=False):
        """增量同步磁盘 Markdown 文件至 SQLite + FTS5 索引（保留累计唤醒统计，支持快速指纹短路）。"""
        self._ensure_ready()
        dir_fp = self._compute_dir_fingerprint()
        if not force and allow_ttl_skip:
            if self._last_sync_mono > 0 and (time.monotonic() - self._last_sync_mono) < 1.5 and dir_fp == self._last_dir_fp:
                return False
            if self._can_skip_sync_by_ttl(dir_fp):
                self._last_sync_mono = time.monotonic()
                self._last_dir_fp = dir_fp
                return False

        with self._connect() as conn:
            existing = {}
            hits_by_id = {}
            for row in conn.execute("SELECT id, file_path, mtime, content_hash, hit_count, last_hit_at FROM memories"):
                existing[row["file_path"]] = (row["id"], row["mtime"], row["content_hash"])
                hits_by_id[row["id"]] = (int(row["hit_count"] or 0), str(row["last_hit_at"] or ""))

            seen_paths = set()
            seen_ids = set()
            for fpath in self._iter_markdown_files():
                norm_path = os.path.abspath(fpath)
                seen_paths.add(norm_path)
                try:
                    st = os.stat(norm_path)
                    mtime = st.st_mtime
                except OSError:
                    continue
                prev = existing.get(norm_path)
                if not force and prev and abs(prev[1] - mtime) < 1e-4:
                    seen_ids.add(prev[0])
                    continue
                try:
                    with open(norm_path, "r", encoding="utf-8", errors="replace") as f:
                        raw = f.read()
                except OSError:
                    continue
                chash = self._compute_hash(raw)
                if not force and prev and prev[2] == chash:
                    seen_ids.add(prev[0])
                    conn.execute("UPDATE memories SET mtime = ? WHERE id = ?", (mtime, prev[0]))
                    continue
                stem = pathlib.Path(norm_path).stem
                rec = parse_memory_markdown(raw, fallback_id=stem)
                prev_hits = hits_by_id.get(rec["id"])
                if prev_hits:
                    rec["hit_count"] = max(int(rec.get("hit_count") or 0), prev_hits[0])
                    if not rec.get("last_hit_at") or prev_hits[1] > rec["last_hit_at"]:
                        rec["last_hit_at"] = prev_hits[1]
                # 根据目录纠正缺失的 kind / rp_profile
                rel = os.path.relpath(norm_path, self.root).replace("\\", "/")
                if rel.startswith("mistakes/"):
                    rec["kind"] = "mistake"
                elif rel.startswith("rp/"):
                    rec["kind"] = "rp"
                    rec["scope"] = "rp"
                    parts = rel.split("/")
                    if len(parts) >= 3 and not rec["rp_profile"]:
                        rec["rp_profile"] = sanitize_profile_id(parts[1])
                self._upsert_row(conn, rec, norm_path, mtime, chash)
                seen_ids.add(rec["id"])

            # 清理磁盘上已移除的文件索引
            for old_path, (old_id, _, _) in existing.items():
                if old_path not in seen_paths and old_id not in seen_ids:
                    conn.execute("DELETE FROM memories WHERE id = ?", (old_id,))
                    conn.execute("DELETE FROM memories_fts WHERE id = ?", (old_id,))
                    conn.execute("DELETE FROM memory_embeddings WHERE memory_id = ?", (old_id,))
            conn.commit()
        self._last_sync_mono = time.monotonic()
        self._last_dir_fp = dir_fp
        self._write_sync_stamp(dir_fp)
        return True

    def rebuild_index(self):
        """强制全量重建 FTS5 索引（供手动修复或离线编辑大量文件后调用）。"""
        self._ensure_ready()
        self.sync_index(force=True)
        return self.list_memories(limit=1)["stats"]

    def _row_to_dict(self, row):
        return {
            "id": row["id"],
            "kind": row["kind"],
            "category": row["category"],
            "title": row["title"],
            "scope": row["scope"],
            "workspace": row["workspace"],
            "rp_profile": row["rp_profile"],
            "status": row["status"],
            "confidence": float(row["confidence"]),
            "severity": row["severity"],
            "pinned": bool(row["pinned"]),
            "tags": json.loads(row["tags_json"] or "[]"),
            "error_signature": row["error_signature"],
            "hit_count": int(row["hit_count"]),
            "last_hit_at": row["last_hit_at"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "content": row["content"],
            "file_path": row["file_path"],
        }

    def _target_file_path(self, rec):
        slug = sanitize_slug(rec["title"])
        fname = f"{rec['id']}_{slug}.md"
        if rec["kind"] == "mistake":
            return os.path.join(self.root, "mistakes", fname)
        if rec["kind"] == "rp":
            prof = sanitize_profile_id(rec.get("rp_profile") or "default") or "default"
            pdir = os.path.join(self.root, "rp", prof)
            os.makedirs(pdir, exist_ok=True)
            return os.path.join(pdir, fname)
        return os.path.join(self.root, "long_term", fname)

    def _write_record_file(self, rec, file_path):
        os.makedirs(os.path.dirname(file_path), exist_ok=True)
        md = serialize_memory_markdown(rec)
        fd, tmp_path = tempfile.mkstemp(prefix="mem_", suffix=".tmp", dir=os.path.dirname(file_path))
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                f.write(md)
            os.replace(tmp_path, file_path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        st = os.stat(file_path)
        return md, st.st_mtime, self._compute_hash(md)

    def _maybe_update_embedding(self, conn, rec, content_hash):
        emb_cfg = self.cfg.get("embedding") if isinstance(self.cfg.get("embedding"), dict) else {}
        if not emb_cfg.get("enabled"):
            return
        model = str(emb_cfg.get("model") or "").strip()
        if not model:
            return
        text_for_emb = f"{rec['title']}\n{rec['error_signature']}\n{' '.join(rec['tags'])}\n{rec['content']}"
        vec = fetch_embedding(text_for_emb, self.cfg)
        if vec:
            conn.execute(
                """
                INSERT INTO memory_embeddings (memory_id, model, content_hash, vector_json, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(memory_id) DO UPDATE SET
                    model=excluded.model,
                    content_hash=excluded.content_hash,
                    vector_json=excluded.vector_json,
                    updated_at=excluded.updated_at
                """,
                (rec["id"], model, content_hash, json.dumps(vec), now_iso()),
            )

    def add_memory(
        self,
        title,
        content,
        kind="long_term",
        category=None,
        scope=None,
        workspace="",
        rp_profile="",
        status="active",
        confidence=0.85,
        severity="medium",
        pinned=False,
        tags=None,
        error_signature="",
    ):
        self.sync_index()
        kind = kind if kind in VALID_KINDS else "long_term"
        status = status if status in VALID_STATUSES else "active"
        severity = severity if severity in VALID_SEVERITIES else "medium"
        if not scope:
            if kind == "rp":
                scope = "rp"
            elif workspace:
                scope = "workspace"
            else:
                scope = "global"
        if scope not in VALID_SCOPES:
            scope = "global"
        if kind == "rp":
            scope = "rp"
            rp_profile = sanitize_profile_id(rp_profile or self.cfg.get("activeRpProfile") or "default") or "default"
        else:
            rp_profile = ""

        title = str(title or "").strip()
        content = str(content or "").strip()
        if not title and not content:
            raise ValueError("title 和 content 不能同时为空")
        if not title:
            title = content.splitlines()[0][:48].strip("# ").strip() or "未命名记忆"

        # 先检查高相似已有记忆，返回提示供 Agent/用户参考（不阻止写入）
        similar = self.search_memories(
            query=f"{title} {error_signature}",
            kind=kind,
            rp_profile=rp_profile if kind == "rp" else None,
            include_candidates=True,
            top_k=3,
            min_score=0.55,
            use_embedding=False,
        )

        ts = now_iso()
        mem_id = f"mem_{datetime.datetime.now().strftime('%Y%m%d')}_{uuid.uuid4().hex[:6]}"
        rec = {
            "id": mem_id,
            "kind": kind,
            "category": str(category or DEFAULT_CATEGORIES.get(kind, "general")).strip(),
            "title": title,
            "scope": scope,
            "workspace": normalize_workspace(workspace),
            "rp_profile": sanitize_profile_id(rp_profile),
            "status": status,
            "confidence": max(0.0, min(1.0, float(confidence))),
            "severity": severity,
            "pinned": bool(pinned),
            "tags": parse_tags(tags),
            "error_signature": str(error_signature or "").strip(),
            "hit_count": 0,
            "last_hit_at": "",
            "created_at": ts,
            "updated_at": ts,
            "content": content,
        }
        fpath = self._target_file_path(rec)
        _md, mtime, chash = self._write_record_file(rec, fpath)
        with self._connect() as conn:
            self._upsert_row(conn, rec, os.path.abspath(fpath), mtime, chash)
            self._maybe_update_embedding(conn, rec, chash)
            conn.commit()
        rec["file_path"] = os.path.abspath(fpath)
        return {
            "memory": rec,
            "similar_existing": [
                {"id": m["id"], "title": m["title"], "score": m["score"]} for m in similar
            ],
        }

    def get_memory(self, mem_id):
        self.sync_index()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM memories WHERE id = ?", (str(mem_id or "").strip(),)).fetchone()
            return self._row_to_dict(row) if row else None

    def update_memory(
        self,
        mem_id,
        title=None,
        content=None,
        append_content=None,
        kind=None,
        category=None,
        scope=None,
        workspace=None,
        rp_profile=None,
        status=None,
        confidence=None,
        severity=None,
        pinned=None,
        tags=None,
        error_signature=None,
    ):
        self.sync_index()
        existing = self.get_memory(mem_id)
        if not existing:
            raise KeyError(f"未找到记忆: {mem_id}")

        rec = dict(existing)
        old_path = rec.pop("file_path")
        old_kind = rec["kind"]
        old_rp = rec["rp_profile"]
        if kind is not None and kind in VALID_KINDS:
            rec["kind"] = kind
        if title is not None and str(title).strip():
            rec["title"] = str(title).strip()
        if content is not None:
            rec["content"] = str(content).strip()
        if append_content is not None and str(append_content).strip():
            sep = "\n\n" if rec["content"] else ""
            rec["content"] = f"{rec['content']}{sep}{str(append_content).strip()}"
        if category is not None and str(category).strip():
            rec["category"] = str(category).strip()
        if scope is not None and scope in VALID_SCOPES:
            rec["scope"] = scope
        if workspace is not None:
            rec["workspace"] = normalize_workspace(workspace)
        if rp_profile is not None:
            rec["rp_profile"] = sanitize_profile_id(rp_profile)
        if rec["kind"] == "rp":
            rec["scope"] = "rp"
            if not rec["rp_profile"]:
                rec["rp_profile"] = sanitize_profile_id(self.cfg.get("activeRpProfile") or "default") or "default"
        else:
            if old_kind == "rp" and rec["scope"] == "rp":
                rec["scope"] = "global"
            rec["rp_profile"] = ""
        if status is not None and status in VALID_STATUSES:
            rec["status"] = status
        if confidence is not None:
            rec["confidence"] = max(0.0, min(1.0, float(confidence)))
        if severity is not None and severity in VALID_SEVERITIES:
            rec["severity"] = severity
        if pinned is not None:
            rec["pinned"] = bool(pinned)
        if tags is not None:
            rec["tags"] = parse_tags(tags)
        if error_signature is not None:
            rec["error_signature"] = str(error_signature).strip()
        rec["updated_at"] = now_iso()

        needs_move = (rec["kind"] != old_kind) or (rec["kind"] == "rp" and rec["rp_profile"] != old_rp)
        target_path = self._target_file_path(rec) if (needs_move or not os.path.exists(old_path)) else old_path
        _md, mtime, chash = self._write_record_file(rec, target_path)
        if needs_move and old_path and os.path.abspath(old_path) != os.path.abspath(target_path) and os.path.exists(old_path):
            try:
                os.remove(old_path)
            except OSError:
                pass
        with self._connect() as conn:
            self._upsert_row(conn, rec, os.path.abspath(target_path), mtime, chash)
            self._maybe_update_embedding(conn, rec, chash)
            conn.commit()
        rec["file_path"] = os.path.abspath(target_path)
        return rec

    def delete_memory(self, mem_id, hard_delete=False):
        self.sync_index()
        existing = self.get_memory(mem_id)
        if not existing:
            raise KeyError(f"未找到记忆: {mem_id}")
        fpath = existing["file_path"]
        archived_path = ""
        if os.path.exists(fpath):
            if hard_delete:
                os.remove(fpath)
            else:
                archived_path = os.path.join(self.root, ".archive", os.path.basename(fpath))
                shutil.move(fpath, archived_path)
        with self._connect() as conn:
            conn.execute("DELETE FROM memories WHERE id = ?", (existing["id"],))
            conn.execute("DELETE FROM memories_fts WHERE id = ?", (existing["id"],))
            conn.execute("DELETE FROM memory_embeddings WHERE memory_id = ?", (existing["id"],))
            conn.commit()
        return {"id": existing["id"], "hard_delete": bool(hard_delete), "archived_path": archived_path}

    def list_memories(
        self,
        kind=None,
        scope=None,
        workspace=None,
        rp_profile=None,
        status=None,
        category=None,
        tag=None,
        limit=100,
    ):
        self.sync_index()
        clauses = []
        params = []
        if kind and kind != "all":
            clauses.append("kind = ?")
            params.append(kind)
        if scope and scope != "all":
            clauses.append("scope = ?")
            params.append(scope)
        if status and status != "all":
            clauses.append("status = ?")
            params.append(status)
        if category and category != "all":
            clauses.append("category = ?")
            params.append(category)
        if rp_profile:
            clauses.append("rp_profile = ?")
            params.append(sanitize_profile_id(rp_profile))
        if workspace:
            norm_ws = normalize_workspace(workspace)
            clauses.append("(workspace = '' OR workspace = ?)")
            params.append(norm_ws)

        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        sql = f"SELECT * FROM memories {where} ORDER BY pinned DESC, updated_at DESC LIMIT ?"
        params.append(max(1, min(500, int(limit or 100))))

        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
            stats_rows = conn.execute(
                "SELECT kind, status, COUNT(*) as cnt FROM memories GROUP BY kind, status"
            ).fetchall()

        items = [self._row_to_dict(r) for r in rows]
        if tag:
            tl = str(tag).strip().lstrip("#").lower()
            items = [m for m in items if any(t.lower() == tl for t in m["tags"])]

        stats = {"total": 0, "long_term": 0, "mistake": 0, "rp": 0, "candidate": 0}
        for sr in stats_rows:
            cnt = int(sr["cnt"])
            stats["total"] += cnt
            if sr["kind"] in stats:
                stats[sr["kind"]] += cnt
            if sr["status"] == "candidate":
                stats["candidate"] += cnt

        return {"items": items, "stats": stats}

    def search_memories(
        self,
        query,
        kind="all",
        workspace="",
        rp_profile=None,
        tags=None,
        include_candidates=False,
        top_k=5,
        min_score=0.2,
        error_hint="",
        use_embedding=True,
        embedding_timeout_ms=None,
    ):
        self.sync_index()
        raw_query = f"{query or ''} {error_hint or ''}".strip()
        terms = extract_query_terms(raw_query)
        match_expr = build_fts_match_expr(terms)
        norm_ws = normalize_workspace(workspace)
        filter_tags = [t.lower() for t in parse_tags(tags)]

        clauses = []
        params = []
        if not include_candidates:
            clauses.append("m.status = 'active'")
        else:
            clauses.append("m.status IN ('active', 'candidate')")
        if kind and kind != "all":
            clauses.append("m.kind = ?")
            params.append(kind)
        if rp_profile is not None:
            if rp_profile == "":
                clauses.append("m.kind != 'rp'")
            else:
                clauses.append("(m.kind != 'rp' OR m.rp_profile = ?)")
                params.append(sanitize_profile_id(rp_profile))
        if norm_ws:
            clauses.append("(m.scope != 'workspace' OR m.workspace = '' OR m.workspace = ?)")
            params.append(norm_ws)

        where = " AND ".join(clauses) if clauses else "1=1"

        candidates = {}
        with self._connect() as conn:
            if match_expr:
                sql = f"""
                    SELECT m.*, bm25(memories_fts, 0.0, 3.0, 1.0, 2.5, 4.0) AS bm25_rank
                    FROM memories_fts f
                    JOIN memories m ON m.id = f.id
                    WHERE memories_fts MATCH ? AND {where}
                    ORDER BY bm25_rank ASC
                    LIMIT 40
                """
                try:
                    rows = conn.execute(sql, [match_expr] + params).fetchall()
                except sqlite3.OperationalError as exc:
                    if not str(exc).startswith(("fts5: syntax error", "unterminated string",
                                                "malformed MATCH expression")):
                        raise
                    rows = []
                for idx, row in enumerate(rows):
                    rec = self._row_to_dict(row)
                    # bm25() 在 FTS5 中为负数（越负越相关）
                    raw_bm25 = abs(float(row["bm25_rank"] or 0.0))
                    bm25_norm = min(1.0, raw_bm25 / (raw_bm25 + 4.0)) if raw_bm25 > 0 else 0.15
                    candidates[rec["id"]] = {
                        "rec": rec,
                        "bm25_score": bm25_norm,
                        "bm25_pos": idx + 1,
                        "vec_score": 0.0,
                        "vec_pos": None,
                    }

            # 兜底：如果报错指纹或标签精准命中但未进入 FTS Top40，补充扫描 active 记录
            if error_hint or filter_tags or not candidates:
                rows_all = conn.execute(f"SELECT m.* FROM memories m WHERE {where} LIMIT 200", params).fetchall()
                for row in rows_all:
                    rec = self._row_to_dict(row)
                    if rec["id"] not in candidates:
                        candidates[rec["id"]] = {
                            "rec": rec,
                            "bm25_score": 0.0,
                            "bm25_pos": None,
                            "vec_score": 0.0,
                            "vec_pos": None,
                        }

            # 可选 Embedding 向量检索 + RRF 融合（失败静默降级）
            if use_embedding and raw_query and self.cfg.get("embedding", {}).get("enabled"):
                q_vec = fetch_embedding(raw_query, self.cfg, timeout_override_ms=embedding_timeout_ms)
                emb_model = str(self.cfg.get("embedding", {}).get("model") or "").strip()
                if q_vec and emb_model:
                    emb_rows = conn.execute(
                        f"""SELECT e.memory_id, e.vector_json, m.tags_json
                            FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id
                            WHERE e.model = ? AND {where}""",
                        [emb_model, *params],
                    )
                    vec_scores = []
                    for er in emb_rows:
                        mid = er["memory_id"]
                        if filter_tags:
                            tags_low = [tag.lower() for tag in json.loads(er["tags_json"])]
                            if not all(tag in tags_low for tag in filter_tags):
                                continue
                        try:
                            m_vec = json.loads(er["vector_json"])
                            sim = cosine_similarity(q_vec, m_vec)
                            if sim > 0.25:
                                vec_scores.append((mid, sim))
                        except Exception:
                            continue
                    vec_scores.sort(key=lambda x: x[1], reverse=True)
                    top_vectors = vec_scores[:20]
                    missing = [mid for mid, _ in top_vectors if mid not in candidates]
                    if missing:
                        placeholders = ", ".join("?" for _ in missing)
                        for row in conn.execute(f"SELECT * FROM memories WHERE id IN ({placeholders})", missing):
                            candidates[row["id"]] = {"rec": self._row_to_dict(row), "bm25_score": 0.0, "bm25_pos": None}
                    for pos, (mid, sim) in enumerate(top_vectors, start=1):
                        if mid not in candidates:
                            continue  # Deleted between ranking and loading.
                        candidates[mid]["vec_score"] = sim
                        candidates[mid]["vec_pos"] = pos

        low_query = raw_query.lower()
        low_err = str(error_hint or "").lower()
        scored = []

        for item in candidates.values():
            rec = item["rec"]
            rec_tags_low = [t.lower() for t in rec["tags"]]
            if filter_tags and not all(ft in rec_tags_low for ft in filter_tags):
                continue

            # 1. 纯内容相关性得分（词项覆盖 / 标题词项覆盖 / BM25 / 标题直连 / 标签 / 报错指纹 / 向量），与上下文加权严格分离
            hay_low = f"{rec['title']} {rec['content']} {' '.join(rec_tags_low)} {rec['error_signature']}".lower()
            title_low = rec["title"].lower()
            matched_terms = sum(1 for t in terms if t and t in hay_low)
            title_matched = sum(1 for t in terms if t and t in title_low)
            # CJK 滑动 2-gram 约有 35% 为跨词边界噪声，折算有效词数但保留随查询长度增长的分母以防长句虚高
            effective_denom = max(1.0, sum(0.65 if _CJK_RUN_RE.fullmatch(t) else 1.0 for t in terms))
            coverage_score = min(1.0, matched_terms / effective_denom) if terms else 0.0
            title_coverage = min(1.0, title_matched / effective_denom) if terms else 0.0

            content_score = coverage_score * 0.58 + title_coverage * 0.25 + item["bm25_score"] * 0.25

            # 标题直连加权
            title_hit = bool(
                title_low in low_query or (low_query and low_query in title_low)
            )
            if title_hit:
                content_score += 0.30

            # 标签命中加权（兼容纯标签检索）
            tag_hits = sum(
                1 for t in rec_tags_low if t and (t in low_query or t in terms or t in filter_tags)
            )
            if tag_hits:
                content_score += min(0.28, tag_hits * 0.14)

            # 报错指纹强加权（犯错记忆核心）
            sig_hit = False
            sig = rec["error_signature"].lower()
            if sig:
                sig_parts = [p for p in re.split(r"[\s,;|/]+", sig) if len(p) >= 2]
                if sig in low_err or (low_err and sig in low_query) or (not low_err and sig in low_query):
                    content_score += 0.55
                    sig_hit = True
                elif sig_parts:
                    matched_parts = sum(1 for sp in sig_parts if sp in low_err or sp in low_query)
                    if matched_parts:
                        content_score += min(0.45, (matched_parts / len(sig_parts)) * 0.45)
                        sig_hit = True

            # 向量 RRF / 相似度融合加权
            vec_hit = item["vec_pos"] is not None
            if vec_hit:
                rrf = 1.0 / (40.0 + item["vec_pos"])
                content_score += item["vec_score"] * 0.45 + rrf * 8.0

            # 硬门槛：内容本身不达标时，禁止靠 workspace (+0.12) + high mistake (+0.08) 硬凑过线
            has_strong_signal = bool(error_hint) or title_hit or (tag_hits > 0) or sig_hit or vec_hit
            min_content_gate = min(0.28, float(min_score))
            if content_score < min_content_gate:
                continue
            if not has_strong_signal and matched_terms <= 1 and len(terms) > 1:
                continue

            # 2. 上下文亲和度加权（仅在通过内容相关性硬门槛后叠加）
            score = content_score
            if norm_ws and rec["workspace"] == norm_ws:
                score += 0.12
            if rec["kind"] == "mistake" and rec["severity"] == "high":
                score += 0.08
            score *= 0.75 + 0.25 * float(rec["confidence"])

            if score >= float(min_score):
                out = dict(rec)
                out["score"] = round(score, 4)
                scored.append(out)

        scored.sort(key=lambda x: (x["score"], x["pinned"], x["updated_at"]), reverse=True)
        return scored[: max(1, int(top_k or 5))]

    def record_hits(self, mem_ids):
        if not mem_ids:
            return
        ts = now_iso()
        with self._connect() as conn:
            for mid in mem_ids:
                conn.execute(
                    "UPDATE memories SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?",
                    (ts, mid),
                )
            conn.commit()

    # ==================== 会话状态 & 自动唤醒 ====================

    def _session_state_path(self, conversation_id):
        safe = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(conversation_id or "default"))[:64] or "default"
        return os.path.join(self.root, ".index", "session_state", f"{safe}.json")

    def _load_session_state(self, conversation_id):
        p = self._session_state_path(conversation_id)
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    return data
            except Exception:
                pass
        return {"turn": 0, "recent_errors": [], "injected_turns": {}}

    def _save_session_state(self, conversation_id, state):
        p = self._session_state_path(conversation_id)
        sdir = os.path.dirname(p)
        os.makedirs(sdir, exist_ok=True)
        try:
            with open(p, "w", encoding="utf-8") as f:
                json.dump(state, f, ensure_ascii=False, indent=2)
        except OSError:
            pass
        # 低频清理超过 7 天的过期会话状态文件
        try:
            now_ts = time.time()
            for fn in os.listdir(sdir):
                if not fn.endswith(".json"):
                    continue
                fp = os.path.join(sdir, fn)
                if fp != p and (now_ts - os.path.getmtime(fp)) > 7 * 86400:
                    os.remove(fp)
        except OSError:
            pass

    def record_tool_error(self, conversation_id, tool_name, error_text, args_summary=""):
        err = str(error_text or "").strip()
        if not err:
            return
        state = self._load_session_state(conversation_id)
        errors = state.get("recent_errors") if isinstance(state.get("recent_errors"), list) else []
        errors.append(
            {
                "tool": str(tool_name or ""),
                "error": err[:600],
                "args": str(args_summary or "")[:240],
                "ts": time.time(),
                "consumed": False,
            }
        )
        state["recent_errors"] = errors[-3:]
        self._save_session_state(conversation_id, state)

    def build_session_start_context(self, workspace="", conversation_id=""):
        recall_cfg = self.cfg.get("recall") if isinstance(self.cfg.get("recall"), dict) else {}
        if not recall_cfg.get("enabled", True):
            return ""
        mode = str(recall_cfg.get("sessionStartMode") or "off").strip().lower()
        if mode not in ("off", "pinned_only", "full"):
            mode = "off"
        if mode == "off":
            return ""
        if not self._has_db and not any(self._iter_markdown_files()):
            return ""
        max_chars = int(recall_cfg.get("sessionStartMaxChars") or 1400)
        self.sync_index(allow_ttl_skip=True)
        norm_ws = normalize_workspace(workspace)
        active_rp = sanitize_profile_id(self.cfg.get("activeRpProfile") or "")

        lt_selected = []
        mk_selected = []
        if mode == "full":
            lt = self.list_memories(kind="long_term", status="active", workspace=norm_ws, limit=20)["items"]
            lt_selected = [m for m in lt if m["pinned"] or m["confidence"] >= 0.85][:5]

            mistakes = self.list_memories(kind="mistake", status="active", workspace=norm_ws, limit=20)["items"]
            mk_selected = [m for m in mistakes if m["pinned"] or m["severity"] == "high"][:4]
        elif norm_ws:
            # pinned_only 模式：仅在有工作区时注入显式 pinned 的开发类记忆，避免闲聊会话被灌入开发规范
            lt = self.list_memories(kind="long_term", status="active", workspace=norm_ws, limit=20)["items"]
            lt_selected = [m for m in lt if m["pinned"]][:5]

            mistakes = self.list_memories(kind="mistake", status="active", workspace=norm_ws, limit=20)["items"]
            mk_selected = [m for m in mistakes if m["pinned"]][:4]

        rp_selected = []
        if active_rp:
            rp_all = self.list_memories(kind="rp", status="active", rp_profile=active_rp, limit=15)["items"]
            rp_selected = [m for m in rp_all if m["pinned"]][:3] or rp_all[:3]

        if not lt_selected and not mk_selected and not rp_selected:
            return ""

        parts = ["[Memory Profile - 自动加载核心记忆摘要]"]
        if lt_selected:
            parts.append("【用户长期习惯与偏好】")
            for m in lt_selected:
                snippet = m["content"].splitlines()[0][:100] if m["content"] else ""
                parts.append(f"- ({m['category']}) {m['title']}：{snippet}")
        if mk_selected:
            parts.append("【高频/高危避坑提醒】")
            for m in mk_selected:
                sig = f" [特征: {m['error_signature']}]" if m["error_signature"] else ""
                snippet = m["content"].splitlines()[0][:100] if m["content"] else ""
                parts.append(f"- ({m['severity']}) {m['title']}{sig}：{snippet}")
        if rp_selected:
            prof_meta = self.cfg.get("rpProfiles", {}).get(active_rp, {})
            prof_name = prof_meta.get("name") or active_rp
            parts.append(f"【当前激活 RP 档案：{prof_name}】")
            for m in rp_selected:
                snippet = m["content"].splitlines()[0][:100] if m["content"] else ""
                parts.append(f"- ({m['category']}) {m['title']}：{snippet}")

        text = "\n".join(parts)
        if len(text) > max_chars:
            text = text[: max_chars - 3] + "..."

        conv_id = str(conversation_id or "").strip()
        if text and conv_id:
            state = self._load_session_state(conv_id)
            cur_turn = int(state.get("turn") or 0)
            injected_turns = state.get("injected_turns") if isinstance(state.get("injected_turns"), dict) else {}
            for m in lt_selected + mk_selected + rp_selected:
                injected_turns[m["id"]] = cur_turn
            state["injected_turns"] = injected_turns
            self._save_session_state(conv_id, state)

        return text

    def recall_for_turn(self, conversation_id, user_input, workspace=""):
        recall_cfg = self.cfg.get("recall") if isinstance(self.cfg.get("recall"), dict) else {}
        if not recall_cfg.get("enabled", True):
            return {"text": "", "items": []}

        state = self._load_session_state(conversation_id)
        injected_turns = state.get("injected_turns") if isinstance(state.get("injected_turns"), dict) else {}
        configured_cooldown = recall_cfg.get("cooldownTurns")
        cooldown = int(configured_cooldown) if configured_cooldown not in (None, "") else 6
        top_k = int(recall_cfg.get("topK") or 3)
        configured_score = recall_cfg.get("minScore")
        min_score = float(configured_score) if configured_score not in (None, "") else 0.45
        max_chars = int(recall_cfg.get("preInvocationMaxChars") or 1200)

        # 提取尚未消化的近期工具报错
        recent_errors = state.get("recent_errors") if isinstance(state.get("recent_errors"), list) else []
        unconsumed_errs = [e for e in recent_errors if not e.get("consumed")]
        error_hint = " ".join(f"{e.get('tool', '')} {e.get('error', '')}" for e in unconsumed_errs).strip()

        # 同轮多次工具调用防“挤牙膏”短路：同一用户输入且无新工具报错时直接返回空，不递增 turn
        norm_input = re.sub(r"\s+", " ", str(user_input or "").strip())
        input_hash = hashlib.sha256(norm_input.encode("utf-8")).hexdigest()[:16] if norm_input else ""
        if not error_hint and input_hash and input_hash == state.get("last_input_hash"):
            return {"text": "", "items": []}

        turn = int(state.get("turn") or 0) + 1
        state["turn"] = turn
        if input_hash and input_hash != state.get("last_input_hash"):
            state["last_input_hash"] = input_hash
        for e in unconsumed_errs:
            e["consumed"] = True

        # 防噪音守卫：无工具报错时，过滤极短或纯寒暄确认输入，避免误唤醒
        if not error_hint and is_trivial_user_input(user_input):
            self._save_session_state(conversation_id, state)
            return {"text": "", "items": []}

        # 空库待机短路：DB 不存在且磁盘无 Markdown 时直接返回（无未消化报错时保持零写入）
        if not self._has_db and not any(self._iter_markdown_files()):
            if unconsumed_errs:
                self._save_session_state(conversation_id, state)
            return {"text": "", "items": []}

        self.sync_index(allow_ttl_skip=True)

        active_rp = sanitize_profile_id(self.cfg.get("activeRpProfile") or "")
        results = self.search_memories(
            query=str(user_input or ""),
            kind="all",
            workspace=workspace,
            rp_profile=active_rp,
            include_candidates=False,
            top_k=top_k * 3,
            min_score=min_score,
            error_hint=error_hint,
            use_embedding=True,
            embedding_timeout_ms=min(800, int(self.cfg.get("embedding", {}).get("timeoutMs") or 800)),
        )

        # 会话级冷却去重（若本轮有工具报错且命中犯错记忆，允许打破冷却）
        picked = []
        for m in results:
            last_t = injected_turns.get(m["id"])
            is_urgent_mistake = bool(error_hint) and m["kind"] == "mistake"
            if last_t is not None and (turn - int(last_t)) < cooldown and not is_urgent_mistake:
                continue
            picked.append(m)
            if len(picked) >= top_k:
                break

        if not picked:
            self._save_session_state(conversation_id, state)
            return {"text": "", "items": []}

        lines = ["[Memory Recall - 自动关联唤醒相关记忆]"]
        if error_hint:
            lines.append("（检测到上一工具步骤发生报错，已优先匹配历史避坑记忆）")
        kind_label = {"long_term": "长期习惯", "mistake": "犯错避坑", "rp": "RP剧情"}
        used_ids = []
        for m in picked:
            k_lbl = kind_label.get(m["kind"], m["kind"])
            tier = self._classify_recall_tier(m, user_input, error_hint)
            if tier == "full":
                sig = f" | 报错特征: {m['error_signature']}" if m["error_signature"] else ""
                body_compact = re.sub(r"\s+", " ", m["content"]).strip()[:280]
                block = f"- [{k_lbl}/{m['category']}] {m['title']}{sig}\n  {body_compact}"
            else:
                block = f"- [可能相关/{k_lbl}] {m['title']} (id: {m['id']}) — 如需详情请调用 mem_search"
            if sum(len(x) + 1 for x in lines) + len(block) > max_chars and len(lines) > 1:
                break
            lines.append(block)
            used_ids.append(m["id"])
            injected_turns[m["id"]] = turn

        state["injected_turns"] = injected_turns
        self._save_session_state(conversation_id, state)
        self.record_hits(used_ids)
        return {"text": "\n".join(lines), "items": [m for m in picked if m["id"] in used_ids]}

    @staticmethod
    def _extract_mistake_symptom_text(content):
        """提取犯错记忆中的“错误现象/症状”段落，隔离根因与正确做法的泛化描述。"""
        text = str(content or "").strip()
        if not text:
            return ""
        lines = text.splitlines()
        heading_re = re.compile(r"^#{1,6}\s+(.+?)\s*$")
        symptom_head_re = re.compile(r"(?:错误现象|现象|报错现象|异常现象|问题现象|症状|报错)")
        inline_sym_re = re.compile(r"^(?:错误现象|现象|报错|症状)[：:]\s*(.*)$")
        inline_other_re = re.compile(r"^(?:根因|原因|正确做法|修复|解决方案)[：:]")

        has_markdown_heading = any(heading_re.match(ln.strip()) for ln in lines)
        collected = []
        in_symptom = False
        for raw_ln in lines:
            ln = raw_ln.strip()
            hm = heading_re.match(ln)
            if hm:
                in_symptom = bool(symptom_head_re.search(hm.group(1)))
                continue
            if inline_other_re.match(ln):
                in_symptom = False
                continue
            im = inline_sym_re.match(ln)
            if im:
                in_symptom = True
                if im.group(1).strip():
                    collected.append(im.group(1).strip())
                continue
            if in_symptom and ln:
                collected.append(ln)

        if collected:
            return "\n".join(collected)
        if not has_markdown_heading:
            return text[:180]
        return ""

    def _classify_recall_tier(self, rec, user_input, error_hint=""):
        """方案 A 分级触发判定：高置信返回 'full'（完整摘要），中置信返回 'hint'（1 行标题目录）。"""
        if error_hint and rec.get("kind") == "mistake":
            return "full"

        low_query = str(user_input or "").lower().strip()
        low_err = str(error_hint or "").lower().strip()
        terms = extract_query_terms(user_input)
        title_low = str(rec.get("title") or "").lower()

        # 1. 报错特征指纹命中 -> full
        sig = str(rec.get("error_signature") or "").lower().strip()
        if sig:
            if sig in low_query or (low_err and sig in low_err):
                return "full"
            sig_parts = [p for p in re.split(r"[\s,;|/]+", sig) if len(p) >= 2]
            if any(sp in low_query or (low_err and sp in low_err) for sp in sig_parts):
                return "full"

        # 2. 标题直接指名或高覆盖命中 -> full
        if title_low and low_query and (title_low in low_query or low_query in title_low):
            return "full"
        title_matched = [t for t in terms if t and t in title_low]
        title_terms = extract_query_terms(rec.get("title") or "")
        if len(title_matched) >= 2 or (title_terms and len(title_matched) / len(title_terms) >= 0.5):
            return "full"

        # 3. mistake 专属：仅当命中“错误现象”段落特征词时才升为 full；仅命中根因/做法正文时降为 hint
        if rec.get("kind") == "mistake":
            symptom_low = self._extract_mistake_symptom_text(rec.get("content") or "").lower()
            if symptom_low and terms:
                sym_matched = [t for t in terms if t in symptom_low]
                has_tech_ascii = any(re.fullmatch(r"[a-z0-9_.-]{3,}", t) for t in sym_matched)
                if len(sym_matched) >= 2 or (len(sym_matched) >= 1 and has_tech_ascii):
                    return "full"
            return "hint"

        # 4. long_term / rp：命中标签、标题词或高置信总分 -> full，否则 hint
        rec_tags_low = [t.lower() for t in (rec.get("tags") or [])]
        if any(t and (t in low_query or t in terms) for t in rec_tags_low):
            return "full"
        if title_matched or float(rec.get("score") or 0.0) >= 0.65:
            return "full"
        return "hint"

    # ==================== AGENTS.md 改进建议草稿 ====================

    def build_agents_md_suggestions(self, workspace="", existing_agents_path=""):
        self.sync_index()
        norm_ws = normalize_workspace(workspace)
        lt = self.list_memories(kind="long_term", status="active", workspace=norm_ws, limit=100)["items"]
        mistakes = self.list_memories(kind="mistake", status="active", workspace=norm_ws, limit=100)["items"]

        existing_text = ""
        if existing_agents_path and os.path.isfile(existing_agents_path):
            try:
                with open(existing_agents_path, "r", encoding="utf-8", errors="replace") as f:
                    existing_text = f.read().lower()
            except OSError:
                pass

        def _is_already_covered(m):
            if not existing_text:
                return False
            return m["title"].lower() in existing_text

        groups = {
            "开发工作流习惯": [],
            "架构与代码偏好": [],
            "沟通与表达风格": [],
            "高频犯错避坑清单": [],
        }

        for m in lt:
            if m["confidence"] < 0.7 or _is_already_covered(m):
                continue
            cat = m["category"].lower()
            if cat in ("architecture", "arch", "code", "design"):
                groups["架构与代码偏好"].append(m)
            elif cat in ("style", "tone", "communication", "language"):
                groups["沟通与表达风格"].append(m)
            else:
                groups["开发工作流习惯"].append(m)

        for m in mistakes:
            if (m["severity"] == "high" or m["hit_count"] >= 1 or m["pinned"]) and not _is_already_covered(m):
                groups["高频犯错避坑清单"].append(m)

        md_lines = [
            "# AGENTS.md 改进建议草稿（由 antigravity-memory 生成）",
            "",
            "> 请手动审阅以下条款并按需合并至你的 `AGENTS.md`，本插件不会自动覆盖原有规则文件。",
            "",
        ]
        total_items = 0
        for gname, items in groups.items():
            if not items:
                continue
            md_lines.append(f"## {gname}")
            for m in items[:15]:
                total_items += 1
                summary = re.sub(r"\s+", " ", m["content"]).strip()[:180]
                md_lines.append(f"- **{m['title']}**：{summary}")
            md_lines.append("")

        if total_items == 0:
            md_lines.append("当前暂无可新增的高置信度长期习惯或高频避坑建议（或已全部包含在现有 `AGENTS.md` 中）。")

        return {
            "draft_markdown": "\n".join(md_lines).strip() + "\n",
            "suggestion_count": total_items,
            "workspace": norm_ws,
        }

    # ==================== RP 档案管理 ====================

    def manage_rp_profile(self, action, profile_id="", name="", description=""):
        cfg = load_config()
        profiles = cfg.get("rpProfiles") if isinstance(cfg.get("rpProfiles"), dict) else {}
        act = str(action or "list").strip().lower()

        if act == "list":
            self.sync_index()
            out_list = []
            # 同时发现磁盘上已有的 rp 子目录
            rp_dir = os.path.join(self.root, "rp")
            if os.path.isdir(rp_dir):
                for entry in sorted(os.listdir(rp_dir)):
                    if os.path.isdir(os.path.join(rp_dir, entry)) and entry not in profiles:
                        profiles[entry] = {"id": entry, "name": entry, "description": "", "created_at": now_iso()}
            for pid, pinfo in sorted(profiles.items()):
                cnt = len(self.list_memories(kind="rp", rp_profile=pid, limit=500)["items"])
                out_list.append(
                    {
                        "id": pid,
                        "name": pinfo.get("name") or pid,
                        "description": pinfo.get("description") or "",
                        "active": pid == cfg.get("activeRpProfile"),
                        "memory_count": cnt,
                    }
                )
            return {"activeRpProfile": cfg.get("activeRpProfile") or "", "profiles": out_list}

        if act == "create":
            pid = sanitize_profile_id(profile_id or name)
            if not pid:
                raise ValueError("必须提供有效的 profile_id 或 name")
            profiles[pid] = {
                "id": pid,
                "name": str(name or pid).strip(),
                "description": str(description or "").strip(),
                "created_at": now_iso(),
            }
            os.makedirs(os.path.join(self.root, "rp", pid), exist_ok=True)
            cfg["rpProfiles"] = profiles
            cfg["activeRpProfile"] = pid
            save_config(cfg)
            self.cfg = cfg
            return {"ok": True, "activeRpProfile": pid, "profile": profiles[pid]}

        if act == "activate":
            pid = sanitize_profile_id(profile_id)
            if not pid:
                raise ValueError("必须提供 profile_id")
            if pid not in profiles:
                profiles[pid] = {"id": pid, "name": name or pid, "description": description or "", "created_at": now_iso()}
            os.makedirs(os.path.join(self.root, "rp", pid), exist_ok=True)
            cfg["rpProfiles"] = profiles
            cfg["activeRpProfile"] = pid
            save_config(cfg)
            self.cfg = cfg
            return {"ok": True, "activeRpProfile": pid}

        if act == "deactivate":
            cfg["activeRpProfile"] = ""
            save_config(cfg)
            self.cfg = cfg
            return {"ok": True, "activeRpProfile": ""}

        if act == "timeline":
            pid = sanitize_profile_id(profile_id or cfg.get("activeRpProfile") or "")
            if not pid:
                return {"profile_id": "", "events": [], "markdown": "当前未激活任何 RP 档案。"}
            items = self.list_memories(kind="rp", rp_profile=pid, limit=200)["items"]
            items.sort(key=lambda x: x["created_at"])
            lines = [f"# RP 剧情与设定时间线（{pid}）", ""]
            for m in items:
                lines.append(f"- `[{m['category']}]` **{m['title']}** ({m['created_at'][:10]})：{m['content'][:160]}")
            return {"profile_id": pid, "events": items, "markdown": "\n".join(lines)}

        raise ValueError(f"不支持的 RP 操作: {act}")


# ==================== CLI RPC 入口（供 pluginLoader Bridge 调用） ====================

def dispatch_bridge_rpc(action, args, store=None):
    args = args if isinstance(args, dict) else {}
    if action == "ping":
        return {"ok": True, "status": "ready"}
    if action == "shutdown":
        return {"ok": True, "status": "stopping"}
    if store is None:
        store = MemoryStore()
    else:
        store.cfg = load_config()

    if action == "rebuild_index":
        stats = store.rebuild_index()
        return {"ok": True, "stats": stats}

    if action == "get_state":
        cfg = load_config()
        listed = store.list_memories(
            kind=args.get("kind"),
            status=args.get("status"),
            rp_profile=args.get("rp_profile"),
            limit=args.get("limit", 200),
        )
        rp = store.manage_rp_profile("list")
        return {
            "ok": True,
            "memoryRoot": store.root,
            "config": cfg,
            "items": listed["items"],
            "stats": listed["stats"],
            "rp": rp,
        }
    if action == "search":
        res = store.search_memories(
            query=args.get("query", ""),
            kind=args.get("kind", "all"),
            workspace=args.get("workspace", ""),
            rp_profile=args.get("rp_profile"),
            tags=args.get("tags"),
            include_candidates=bool(args.get("include_candidates", True)),
            top_k=int(args.get("top_k", 20)),
            min_score=float(args.get("min_score", 0.1)),
            error_hint=args.get("error_hint", ""),
            use_embedding=bool(args.get("use_embedding", True)),
        )
        return {"ok": True, "items": res}
    if action == "add":
        res = store.add_memory(
            title=args.get("title", ""),
            content=args.get("content", ""),
            kind=args.get("kind", "long_term"),
            category=args.get("category"),
            scope=args.get("scope"),
            workspace=args.get("workspace", ""),
            rp_profile=args.get("rp_profile", ""),
            status=args.get("status", "active"),
            confidence=float(args.get("confidence", 0.85)),
            severity=args.get("severity", "medium"),
            pinned=bool(args.get("pinned", False)),
            tags=args.get("tags"),
            error_signature=args.get("error_signature", ""),
        )
        return {"ok": True, **res}
    if action == "update":
        rec = store.update_memory(
            mem_id=args.get("id", ""),
            title=args.get("title"),
            content=args.get("content"),
            append_content=args.get("append_content"),
            kind=args.get("kind"),
            category=args.get("category"),
            scope=args.get("scope"),
            workspace=args.get("workspace"),
            rp_profile=args.get("rp_profile"),
            status=args.get("status"),
            confidence=args.get("confidence"),
            severity=args.get("severity"),
            pinned=args.get("pinned"),
            tags=args.get("tags"),
            error_signature=args.get("error_signature"),
        )
        return {"ok": True, "memory": rec}
    if action == "delete":
        res = store.delete_memory(args.get("id", ""), hard_delete=bool(args.get("hard_delete", False)))
        return {"ok": True, **res}
    if action == "suggest_agents":
        res = store.build_agents_md_suggestions(
            workspace=args.get("workspace", ""),
            existing_agents_path=args.get("existing_agents_path", ""),
        )
        return {"ok": True, **res}
    if action == "rp_profile":
        res = store.manage_rp_profile(
            action=args.get("rp_action", "list"),
            profile_id=args.get("profile_id", ""),
            name=args.get("name", ""),
            description=args.get("description", ""),
        )
        return {"ok": True, **res}
    if action == "save_config":
        saved = save_config(args.get("config") if isinstance(args.get("config"), dict) else args)
        return {"ok": True, "config": saved}

    return {"ok": False, "error": f"Unknown action: {action}"}


def _cli_main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    if "--daemon" in sys.argv:
        # 常驻按需 Worker 模式：复用 MemoryStore 实例，stdin JSONL -> stdout JSONL，EOF 或 shutdown 自动退出
        store = MemoryStore()
        for line in sys.stdin:
            raw = line.strip()
            if not raw:
                continue
            req_id = None
            try:
                req = json.loads(raw)
                req_id = req.get("id")
                act = str(req.get("action") or "")
                res = dispatch_bridge_rpc(act, req.get("args", {}), store=store)
                if req_id is not None and isinstance(res, dict):
                    res = dict(res, _req_id=req_id)
                sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
                sys.stdout.flush()
                if act == "shutdown":
                    break
            except Exception as exc:
                err_obj = {"ok": False, "error": str(exc)}
                if req_id is not None:
                    err_obj["_req_id"] = req_id
                sys.stdout.write(json.dumps(err_obj, ensure_ascii=False) + "\n")
                sys.stdout.flush()
        return

    if "--rpc" in sys.argv:
        try:
            raw = sys.stdin.read().strip()
            req = json.loads(raw) if raw else {}
            res = dispatch_bridge_rpc(req.get("action", ""), req.get("args", {}))
            sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    _cli_main()
