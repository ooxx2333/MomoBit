"""同事名册：名字 ↔ open_id，给「帮我发给某人」这条功能用。

名字从哪来（按可靠性排序）：
1. 消息里的 @ —— 飞书同时给了名字和 open_id，最准，见到就记
2. 有人私聊/在群里发言 —— 用通讯录接口把 open_id 反查成名字（租户 token 够用）
3. `.env` 里的 DEFAULT_OPEN_ID —— 主人自己
4. 手动 `/认识 名字 ou_xxx`

落盘在 `.cache/roster.json`：``{open_id: {"name": ..., "updated": 时间戳}}``。
"""

from __future__ import annotations

import json
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = HERE / ".cache" / "roster.json"

# 这些不是「同事」，是机器人之类的，代发没意义，但留着也不碍事
_cache: dict[str, dict] | None = None


def _load() -> dict[str, dict]:
    global _cache
    if _cache is None:
        try:
            raw = json.loads(CACHE.read_text(encoding="utf-8"))
            _cache = {k: v for k, v in raw.items() if isinstance(v, dict) and v.get("name")}
        except (OSError, json.JSONDecodeError):
            _cache = {}
    return _cache


def save() -> None:
    data = _load()
    try:
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        CACHE.write_text(
            json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True),
            encoding="utf-8",
        )
    except OSError:
        pass


def add(open_id: str, name: str) -> bool:
    """记一条（同名的人只保留最近一次）。返回是否新增/改名。"""
    open_id = (open_id or "").strip()
    name = (name or "").strip().lstrip("@")
    if not open_id.startswith("ou_") or not name or name == open_id:
        return False
    data = _load()
    old = data.get(open_id, {}).get("name", "")
    if old == name:
        return False
    data[open_id] = {"name": name, "updated": time.time()}
    save()
    return True


def name_of(open_id: str) -> str:
    return _load().get(open_id, {}).get("name", "")


def all_items() -> list[tuple[str, str]]:
    """[(名字, open_id)]，按名字排。"""
    return sorted(((v["name"], k) for k, v in _load().items()), key=lambda x: x[0])


def _norm(s: str) -> str:
    return "".join((s or "").replace("@", "").split()).strip("的")


def candidates(text: str) -> list[tuple[str, str]]:
    """模糊匹配：名字包含查询词，或查询词包含名字。"""
    q = _norm(text)
    if not q:
        return []
    out = []
    for name, oid in all_items():
        n = _norm(name)
        if q == n or q in n or n in q:
            out.append((name, oid))
    return out


def resolve(text: str) -> tuple[str, str] | None:
    """把名字解析成 (名字, open_id)；找不到或有歧义都返回 None。"""
    q = _norm(text)
    if not q:
        return None
    hits = candidates(q)
    exact = [h for h in hits if _norm(h[0]) == q]
    if len(exact) == 1:
        return exact[0]
    if len(hits) == 1:
        return hits[0]
    return None


def ensure_name(cli, open_id: str) -> str:
    """用通讯录接口把 open_id 反查成名字，查到了就记下来。"""
    open_id = (open_id or "").strip()
    if not open_id.startswith("ou_"):
        return ""
    known = name_of(open_id)
    if known:
        return known
    try:
        resp = cli._call(
            "GET",
            f"/open-apis/contact/v3/users/{open_id}",
            params={"user_id_type": "open_id"},
        )
        body = (resp or {})
        # _call 已经拆掉了外层 {code,msg}，但有的接口还会多一层 data
        if "user" not in body and isinstance(body.get("data"), dict):
            body = body["data"]
        user = body.get("user") or {}
        name = (user.get("name") or "").strip()
    except Exception:  # noqa: BLE001
        return ""
    if name:
        add(open_id, name)
    return name


def harvest(cli, log_path: Path | None = None) -> int:
    """从历史日志里的 `from=ou_xxx` 把见过的人都补进名册（只在启动时跑一次）。"""
    import re

    path = log_path or (HERE / ".cache" / "bridge.log")
    ids: set[str] = set()
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return 0
    ids.update(re.findall(r"from=(ou_[0-9a-f]{20,})", text))
    added = 0
    for oid in sorted(ids):
        if name_of(oid):
            continue
        if ensure_name(cli, oid):
            added += 1
    return added
