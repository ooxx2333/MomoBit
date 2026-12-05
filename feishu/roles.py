"""私聊分级：主人 / 常聊同事 / 临时访客 / 陌生人，外加每人每天的花钱额度。

为什么要分档
    机器人挂在洪俊男名下，但同事也能私聊它。同事应该能聊天（同一套 MomoBit 人设和语气），
    但不该能「派活」——不能读文件、不能跑命令、不能查日志记忆、不能订会议室、不能替人发消息。
    所以这里只保存「谁是什么档」，具体放行哪些能力由 bridge.py 判定。

档位
    owner      主人：全部权限（由 .env 的 OWNER_OPEN_ID 认定，不进 roles.json）
    colleague  常聊同事：只聊天；每天额度 0.5 元
    guest      临时访客：只聊天 + 天数/条数限制；每天额度 0.3 元
    stranger   陌生人：不聊（只在群里被 @ 时回一句说明）

数据
    .cache/roles.json
    {"people": {"ou_xxx": {"level": "colleague", "name": "张芙浩", "updated": ts,
                           "expire": 0, "usage": {"2026-11-26": {"cny": 0.12, "count": 3}}}}}
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = HERE / ".cache" / "roles.json"

OWNER = "owner"
COLLEAGUE = "colleague"
GUEST = "guest"
STRANGER = "stranger"
LEVELS = (OWNER, COLLEAGUE, GUEST, STRANGER)

LABELS = {OWNER: "主人", COLLEAGUE: "同事", GUEST: "访客", STRANGER: "陌生人"}

# 每天能花多少钱（元）；0 = 不限
DAILY_QUOTA = {OWNER: 0.0, COLLEAGUE: 0.5, GUEST: 0.3, STRANGER: 0.0}
# 访客默认有效期与每日条数上限
GUEST_DAYS = 7
GUEST_MSGS_PER_DAY = 20
# 同事/访客单条消息长度上限（闲聊而已，别让它写小作文）
CHAT_MAX_CHARS = 300

# 主人 open_id：优先 .env 的 OWNER_OPEN_ID，其次用已知的那个（洪俊男本人）
_FALLBACK_OWNER = "ou_59283b6f847f5776481b04546befbed1"


def owner_id() -> str:
    return (os.environ.get("OWNER_OPEN_ID") or "").strip() or _FALLBACK_OWNER


# ------------------------------------------------------------------ 存储
def _load() -> dict:
    try:
        with CACHE.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("people"), dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {"people": {}}


def save(data: dict) -> None:
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    tmp = CACHE.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
    tmp.replace(CACHE)


def _today() -> str:
    return time.strftime("%Y-%m-%d")


# ------------------------------------------------------------------ 档位
def level_of(open_id: str) -> str:
    """这个人是什么档。主人优先；访客过期自动掉回陌生人。"""
    oid = (open_id or "").strip()
    if not oid:
        return STRANGER
    if oid == owner_id():
        return OWNER
    person = _load()["people"].get(oid)
    if not person:
        return STRANGER
    level = person.get("level") or STRANGER
    if level not in LEVELS:
        return STRANGER
    expire = int(person.get("expire") or 0)
    if level == GUEST and expire and time.time() > expire:
        return STRANGER
    return level


def person(open_id: str) -> dict:
    return _load()["people"].get((open_id or "").strip(), {})


def set_level(open_id: str, level: str, name: str = "", days: int = 0) -> bool:
    """设置档位；days>0 且档位是 guest 时顺带设过期时间。"""
    oid = (open_id or "").strip()
    if not oid.startswith("ou_"):
        return False
    if level not in LEVELS:
        return False
    data = _load()
    person_rec = data["people"].get(oid, {})
    person_rec["level"] = level
    person_rec["updated"] = int(time.time())
    if name:
        person_rec["name"] = name
    if level == GUEST:
        span = days or GUEST_DAYS
        person_rec["expire"] = int(time.time() + span * 86400)
    else:
        person_rec.pop("expire", None)
    person_rec.setdefault("usage", {})
    data["people"][oid] = person_rec
    save(data)
    return True


def set_name(open_id: str, name: str) -> None:
    oid = (open_id or "").strip()
    if not oid or not name:
        return
    data = _load()
    rec = data["people"].setdefault(oid, {"level": STRANGER, "usage": {}, "updated": 0})
    rec["name"] = name.strip()
    rec["updated"] = int(time.time())
    save(data)


def name_of(open_id: str) -> str:
    return str(person(open_id).get("name") or "")


def all_people() -> list[dict]:
    """[{open_id, name, level, label, expire, today}]，主人排第一。"""
    out = [{
        "open_id": owner_id(),
        "name": "洪俊男",
        "level": OWNER,
        "label": LABELS[OWNER],
        "expire": 0,
        "today": today_usage(owner_id()),
    }]
    for oid, rec in _load()["people"].items():
        if oid == owner_id():
            continue
        level = level_of(oid)
        out.append({
            "open_id": oid,
            "name": rec.get("name") or oid[-6:],
            "level": level,
            "label": LABELS[level],
            "expire": int(rec.get("expire") or 0),
            "today": today_usage(oid),
        })
    return out


# ------------------------------------------------------------------ 额度
def today_usage(open_id: str) -> dict:
    rec = person(open_id).get("usage") or {}
    day = rec.get(_today()) or {}
    return {"cny": float(day.get("cny") or 0.0), "count": int(day.get("count") or 0)}


def quota_of(open_id: str) -> float:
    return DAILY_QUOTA.get(level_of(open_id), 0.0)


def _rec_for(data: dict, oid: str) -> dict:
    """取这个人的记录；没有就按他**当前的档位**建一条（别默认成同事，否则记一次账就升级了）。"""
    rec = data["people"].get(oid)
    if rec is None:
        rec = data["people"][oid] = {"level": level_of(oid), "usage": {}, "updated": 0}
    return rec


def bump_count(open_id: str) -> int:
    """记一条消息，返回今天第几条。"""
    oid = (open_id or "").strip()
    if not oid:
        return 0
    data = _load()
    rec = _rec_for(data, oid)
    usage = rec.setdefault("usage", {})
    day = usage.setdefault(_today(), {"cny": 0.0, "count": 0})
    day["count"] = int(day.get("count") or 0) + 1
    # 只留最近 14 天，别把文件养胖
    for key in list(usage):
        if key < time.strftime("%Y-%m-%d", time.localtime(time.time() - 14 * 86400)):
            usage.pop(key, None)
    save(data)
    return day["count"]


def spend(open_id: str, cny: float) -> None:
    oid = (open_id or "").strip()
    if not oid or cny <= 0:
        return
    data = _load()
    rec = _rec_for(data, oid)
    usage = rec.setdefault("usage", {})
    day = usage.setdefault(_today(), {"cny": 0.0, "count": 0})
    day["cny"] = round(float(day.get("cny") or 0.0) + cny, 6)
    save(data)


def over_quota(open_id: str, level: str | None = None) -> bool:
    """今天额度是否已用完（owner 永不超额）。level 可覆盖（群聊里按访客档算）。"""
    level = level or level_of(open_id)
    if level == OWNER:
        return False
    quota = DAILY_QUOTA.get(level, 0.0)
    return quota > 0 and today_usage(open_id)["cny"] >= quota


def over_msgs(open_id: str) -> bool:
    """访客每天条数上限。"""
    if level_of(open_id) != GUEST:
        return False
    return today_usage(open_id)["count"] >= GUEST_MSGS_PER_DAY


def summary_line(open_id: str) -> str:
    level = level_of(open_id)
    used = today_usage(open_id)
    quota = DAILY_QUOTA.get(level, 0.0)
    if level == OWNER:
        return f"{LABELS[level]}：不限额度（今天 {used['count']} 条）"
    if quota <= 0:
        return f"{LABELS[level]}：不能聊天"
    pct = min(100, int(used["cny"] / quota * 100)) if quota else 0
    return f"{LABELS[level]}：{used['cny']:.3f}/{quota:.2f} 元（{pct}%，今天 {used['count']} 条）"
