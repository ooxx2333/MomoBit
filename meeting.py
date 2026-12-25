"""MomoBit 会议室预定 —— 自然语言订会议室 / 看日程 / 取消。

用法（CLI）：
  python meeting.py rooms 听雨轩            # 找会议室
  python meeting.py book "周日A11听雨轩 15:00-16:00 对材料"
  python meeting.py list                    # 我在机器人日历上订的会议
  python meeting.py cancel 1                # 取消第 1 条

作为库：
  import meeting
  print(meeting.handle_text("周日A11听雨轩约一个"))   # 直接拿到要回复的文字

依赖：feishu_client.py（同一目录）
"""

from __future__ import annotations

import email.utils
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
CACHE = HERE / ".cache"
CACHE.mkdir(exist_ok=True)
ROOMS_CACHE = CACHE / "rooms.json"
BOOKINGS = CACHE / "bookings.json"

TZ = "Asia/Shanghai"
TZINFO = ZoneInfo(TZ)
ROOM_TTL_SEC = 12 * 3600  # 会议室清单 12 小时刷新一次

# 不订的会议室黑名单（逗号分隔，默认留空；需要屏蔽时在 env ROOM_BLOCKLIST 里配）
BLOCKED_ROOM_NAMES = tuple(
    n.strip() for n in os.environ.get("ROOM_BLOCKLIST", "").split(",") if n.strip()
)
# 首选房间被占时，允许在同一层里换的楼层（默认只有 11 楼那层 A11F）
FALLBACK_FLOORS = tuple(
    f.strip().upper() for f in os.environ.get("ROOM_FALLBACK_FLOORS", "A11F").split(",") if f.strip()
)
# 「最多提前 N 天」这道本地闸已按主人要求关掉：设 0（或负数）= 不限制，直接去订。
# 想恢复就把 env ROOM_BOOK_HORIZON_DAYS 设成 3。
BOOK_HORIZON_DAYS = int(os.environ.get("ROOM_BOOK_HORIZON_DAYS", "0"))
# 平台侧真实放号窗口（飞书自己的规则，改不了，只用来把「订不上」解释清楚）
PLATFORM_HORIZON_DAYS = 3
# 放号时刻：实际早上 8 点放号（env ROOM_BOOK_OPEN_HOUR 可覆盖）
OPEN_HOUR = int(os.environ.get("ROOM_BOOK_OPEN_HOUR", "8"))


# --------------------------------------------------------------- 基础工具
class _Cal:
    """有用户授权就用**用户身份**动日历（会议归你、你就是组织者），
    会议室目录等非日历接口仍走机器人身份（用户 token 没有机房权限）。

    重要：日历接口**绝不**静默降级到机器人身份。以前取不到 user token 时会
    悄悄用 tenant token 建日程，结果会议挂在 MomoBit 名下（用户在家遇到的就是这个），
    现在直接报 NO_USER_TOKEN，让上层提示去授权。"""

    def __init__(self) -> None:
        from feishu_client import FeishuClient

        self.fs = FeishuClient.from_env()
        self._user: str | None = None
        self._resolve_user()

    def _resolve_user(self) -> str | None:
        try:
            self._user = self.fs.user_token()  # 过期会自动用 refresh_token 续
        except Exception:  # noqa: BLE001
            self._user = None
        return self._user

    @property
    def user(self) -> str | None:
        """每次都重新确认（token 可能刚被别处刷新/过期），不要缓存死在实例上。"""
        return self._user or self._resolve_user()

    def _call(self, method: str, path: str, **kw):
        if path.startswith("/open-apis/calendar/"):
            if not self.user:
                from feishu_client import FeishuError

                raise FeishuError(
                    "NO_USER_TOKEN",
                    "没有拿到你本人的授权，这么订会把会议记在 MomoBit 名下——先发 /授权 让我用你的身份订",
                    path=path,
                )
            return self.fs._call_user(method, path, **kw)
        return self.fs._call(method, path, **kw)


def _client():
    return _Cal()


def _q(calendar_id: str) -> str:
    return urllib.parse.quote(calendar_id, safe="")


def user_mode() -> bool:
    """当前是不是已经在用「你本人」的身份订会议。"""
    try:
        return bool(_client().user)
    except Exception:  # noqa: BLE001
        return False


# ------------------------------------------------------------ 用户授权（路B）
OAUTH_PORT = 8789  # 与开放平台登记的重定向 URL 端口一致
OAUTH_REDIRECT = f"http://127.0.0.1:{OAUTH_PORT}/callback"


def _port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def start_oauth_server() -> bool:
    """后台把 oauth.py 的回调服务拉起来（已在跑就不重复起）。"""
    if _port_open(OAUTH_PORT):
        return True
    flags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    try:
        subprocess.Popen(
            [sys.executable, str(HERE / "oauth.py")],
            cwd=str(HERE),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            creationflags=flags,
        )
    except OSError:
        return False
    for _ in range(24):
        if _port_open(OAUTH_PORT):
            return True
        time.sleep(0.25)
    return False


def auth_help() -> str:
    """给飞书里回的一段「怎么授权 / 授权好了没」。"""
    from feishu_client import FeishuClient

    fs = FeishuClient.from_env()
    if user_mode():
        cached = fs._read_user_cache() or {}
        days = max(int((float(cached.get("refresh_expire_at") or 0) - time.time()) / 86400), 0)
        return (
            "✅ 已经在用你本人的身份订会议了（授权约剩 "
            f"{days} 天，到期自动续期）。\n"
            "你订的会议会直接出现在你自己的飞书日历里，你能看到、能邀请人、能改时间。"
        )
    url = fs.oauth_url(OAUTH_REDIRECT)
    ok = start_oauth_server()
    tail = "" if ok else "\n\n⚠️ 本地回调服务没起来（8789 端口被占？）关掉占用的程序后再发一次 /授权。"
    return (
        "🔑 要让我用「你本人」的身份订会议，需要你授权一次（一次就够，之后自动续期）。\n\n"
        f"后台已经配好了重定向地址 {OAUTH_REDIRECT}，你不用再改任何设置。\n"
        "在浏览器打开下面这个链接（1 小时内有效），点「同意」就行：\n"
        f"{url}\n\n"
        "页面显示「✅ 授权成功」就好了——之后你说订哪间，会议就直接记在你自己日历里。"
        "（我不会自己乱订房间，你说一句才动。）" + tail
    )


def calendar_id(cli=None) -> str:
    """有用户授权时返回你本人主日历，否则返回机器人日历（MomoBit）。"""
    cli = cli or _client()
    d = cli._call("GET", "/open-apis/calendar/v4/calendars/primary")
    return d["calendar_id"]


# --------------------------------------------------------------- 会议室目录
LEVELS_CACHE = CACHE / "levels.json"


def _level_name(cli, level_id: str, memo: dict, fresh: bool = False) -> str:
    """会议室层级 id -> 名称（A11F 这种楼层名），带磁盘缓存。"""
    if not level_id:
        return ""
    on_disk: dict[str, str] = {}
    if LEVELS_CACHE.exists():
        try:
            on_disk = json.loads(LEVELS_CACHE.read_text("utf-8"))
        except Exception:  # noqa: BLE001
            on_disk = {}
    memo.update({k: v for k, v in on_disk.items() if k not in memo})
    if level_id in memo and not fresh:
        return memo[level_id]
    try:
        d = cli._call("GET", f"/open-apis/vc/v1/room_levels/{level_id}")
        it = d.get("room_level") or d
        memo[level_id] = (it or {}).get("name") or ""
    except Exception:  # noqa: BLE001
        memo.setdefault(level_id, "")
    LEVELS_CACHE.write_text(json.dumps(memo, ensure_ascii=False), "utf-8")
    return memo.get(level_id, "")


def _chain(level_id: str, cli, memo: dict) -> list[str]:
    names, cur, guard = [], level_id, 0
    while cur and guard < 10:
        nm = _level_name(cli, cur, memo)
        if not nm:
            break
        names.append(nm)
        guard += 1
        try:
            d = cli._call("GET", f"/open-apis/vc/v1/room_levels/{cur}")
            it = d.get("room_level") or d
            cur = (it or {}).get("parent_id") or ""
        except Exception:  # noqa: BLE001
            break
    return list(reversed(names))


def load_rooms(force: bool = False) -> list[dict]:
    """[{id, name, floor, level_path, capacity, devices}]"""
    if not force and ROOMS_CACHE.exists():
        age = time.time() - ROOMS_CACHE.stat().st_mtime
        if age < ROOM_TTL_SEC:
            try:
                return json.loads(ROOMS_CACHE.read_text("utf-8"))
            except Exception:  # noqa: BLE001
                pass
    cli = _client()
    memo: dict[str, str] = {}
    rooms, token = [], None
    while True:
        params = {"page_size": 100}
        if token:
            params["page_token"] = token
        d = cli._call("GET", "/open-apis/vc/v1/rooms", params=params)
        for r in d.get("rooms", []):
            floor = ""
            for lid in reversed(r.get("path") or []):
                floor = _level_name(cli, lid, memo)
                if floor:
                    break
            rooms.append(
                {
                    "id": r["room_id"],
                    "name": r["name"],
                    "floor": floor,
                    "capacity": r.get("capacity") or 0,
                    "devices": [x.get("name") for x in r.get("device") or []],
                }
            )
        token = d.get("page_token")
        if not d.get("has_more"):
            break
    ROOMS_CACHE.write_text(json.dumps(rooms, ensure_ascii=False), "utf-8")
    return rooms


# --------------------------------------------------------------- 房间匹配
_CN_NUM = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7, "天": 7,
           "七": 7, "八": 8, "九": 9, "十": 10}


def _floor_match(floor: str, room_floor: str) -> bool:
    """楼层匹配：完全包含，或者「11」这种纯数字对 A11F / B11F（跳过 "Tầng 11" 之类奇怪层级名）。"""
    rf = (room_floor or "").upper().replace(" ", "")
    f = (floor or "").upper()
    if not f:
        return False
    m = re.match(r"^([A-Z]{0,2})(\d{1,2})$", f)
    if m and not m.group(1):
        # 只写数字（11楼）：楼层名必须正好是 A11F / B11 这种，排除 "Tầng 11"、"Next to 11th lift"
        return bool(re.fullmatch(r"[A-Z]*" + m.group(2) + r"F?", rf) and re.match(r"^[A-Z]", rf))
    return f in rf


GENERIC_ROOM_NAMES = ("会议室", "会客室", "会议", "Meeting Room", "Conference Room", "meeting room")


def _blocked(r: dict) -> bool:
    raw = os.environ.get("ROOM_BLOCKLIST")
    blocked = (
        tuple(n.strip() for n in raw.split(",") if n.strip())
        if raw is not None
        else BLOCKED_ROOM_NAMES
    )
    return (r.get("name") or "").strip() in blocked


def horizon_ok(start: datetime) -> bool:
    """能不能现在就把 start 那场会订下来。BOOK_HORIZON_DAYS <= 0 表示不限（默认）。"""
    if BOOK_HORIZON_DAYS <= 0:
        return True
    return start - datetime.now() <= timedelta(days=BOOK_HORIZON_DAYS)


def booking_opens_at(start: datetime) -> datetime:
    """这场会最早什么时候能订：会前第 N 天的 OPEN_HOUR 点整（不限时就是现在）。"""
    if BOOK_HORIZON_DAYS <= 0:
        return datetime.now(TZINFO)
    day = (start - timedelta(days=BOOK_HORIZON_DAYS)).date()
    return datetime(day.year, day.month, day.day, OPEN_HOUR, 0, 0, tzinfo=TZINFO)


def find_rooms(text: str) -> list[dict]:
    """按「房间名 / 楼层 / 容量」在自然语言里找会议室，精确到名字优先。"""
    rooms = [r for r in load_rooms() if not _blocked(r)]
    # 「会议室」这三个字几乎每句话都有，不能当成房间名去撞那些真叫「会议室」的房间
    hits = [
        r for r in rooms
        if r["name"] and r["name"] in text and r["name"] not in GENERIC_ROOM_NAMES
    ]
    floor_m = re.search(r"([A-Za-z]{0,2}\d{1,2})\s*[Ff楼层]", text) or re.search(r"\b([A-Z]{1,2}\d{1,2})\b", text)
    floor = floor_m.group(1).upper() if floor_m else ""
    if hits and floor:
        narrowed = [r for r in hits if _floor_match(floor, r["floor"])]
        if narrowed:
            hits = narrowed
    if hits:
        return hits
    # 没写房间名，只有楼层或容量：给同层候选
    cap_m = re.search(r"(\d{1,3})\s*(?:人|个人)", text)
    cap = int(cap_m.group(1)) if cap_m else 0
    cand = rooms
    if floor:
        cand = [r for r in cand if _floor_match(floor, r["floor"])]
    if cap:
        cand = [r for r in cand if r["capacity"] >= cap]
    return cand[:20] if (floor or cap) else []


def room_label(r: dict) -> str:
    floor = (r.get("floor") or "").strip()
    head = floor if floor else ""
    if head and not head.upper().endswith("F"):
        head += "F"
    return f"{head}-{r['name']}（{r['capacity']}人）" if head else f"{r['name']}（{r['capacity']}人）"


# --------------------------------------------------------------- 时间解析
_WEEK = "一二三四五六日天"
_CN_DIGIT = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
             "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_NUM = r"(?:\d{1,2}|[一二三四五六七八九十]{1,3})"
_DAY_HINT = re.compile(
    r"\d{8}|\d{4}\s*[年\-/.]|\d{1,2}\s*月\s*\d{1,2}|明天|后天|今天"
    r"|周[一二三四五六日天]|星期|礼拜|\d{1,2}\s*[/]\s*\d{1,2}"
)


def _cn2int(s: str) -> int | None:
    """中文/阿拉伯数字转 int（支持 十、十一、二十一、三十一）。"""
    s = (s or "").strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    if s == "十":
        return 10
    if "十" in s:
        head, _, tail = s.partition("十")
        tens = 1 if head == "" else _CN_DIGIT.get(head)
        ones = 0 if tail == "" else _CN_DIGIT.get(tail)
        if tens is None or ones is None:
            return None
        return tens * 10 + ones
    return _CN_DIGIT.get(s) if len(s) == 1 else None


def _mk_date(year: int, month: int, day: int) -> datetime | None:
    try:
        return datetime(year, month, day)
    except ValueError:  # 2 月 30 号这种
        return None


def _at_midnight(dt: datetime) -> datetime:
    return dt.replace(hour=0, minute=0, second=0, microsecond=0)


def _parse_day(text: str, now: datetime) -> datetime | None:
    """识别日期：2026-11-29、20261129、2026年11月29日、11月29日、12/5、下周天、明天、今天…"""
    # 1) 带年份的完整日期
    m = re.search(r"(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?", text)
    if m:
        got = _mk_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if got:
            return _at_midnight(got)
    # 1b) 紧凑写法的 20261129
    m = re.search(r"(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)", text)
    if m:
        got = _mk_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if got:
            return _at_midnight(got)
    # 2) 月日，可带 明年/后年/今年
    m = re.search(rf"(明年|后年|今年)?\s*({_NUM})\s*月\s*({_NUM})\s*[日号]?", text)
    if m:
        word = m.group(1) or ""
        month, day = _cn2int(m.group(2)), _cn2int(m.group(3))
        if month and day:
            year = now.year + {"明年": 1, "后年": 2}.get(word, 0)
            got = _mk_date(year, month, day)
            if got:
                got = _at_midnight(got)
                if not word and got < _at_midnight(now) - timedelta(days=1):
                    got = _mk_date(year + 1, month, day) or got  # 今年已过就顺延到明年
                return got
    # 3) 12/5、12-5 这种简写
    m = re.search(r"(?<![\d:：])(\d{1,2})\s*[/\-]\s*(\d{1,2})(?![\d:：])", text)
    if m:
        month, day = int(m.group(1)), int(m.group(2))
        if 1 <= month <= 12 and 1 <= day <= 31:
            got = _mk_date(now.year, month, day)
            if got:
                got = _at_midnight(got)
                if got < _at_midnight(now) - timedelta(days=1):
                    got = _mk_date(now.year + 1, month, day) or got
                return got
    # 4) 相对日
    for word, days in (("大后天", 3), ("后天", 2), ("明天", 1), ("明日", 1), ("今天", 0), ("今日", 0)):
        if word in text:
            return _at_midnight(now + timedelta(days=days))
    # 5) 周几（这周/下周/下下周）
    m = re.search(rf"(下下|下|这|本|上)?\s*(?:周|星期|礼拜)\s*([{_WEEK}])", text)
    if m:
        prefix, ch = m.group(1) or "", m.group(2)
        monday = _at_midnight(now - timedelta(days=now.weekday()))
        target = monday + timedelta(days=_CN_NUM[ch] - 1)
        if prefix == "下":
            target += timedelta(days=7)
        elif prefix == "下下":
            target += timedelta(days=14)
        elif target < _at_midnight(now) - timedelta(days=1):
            target += timedelta(days=7)
        return target
    return None


def _parse_hm(text: str) -> tuple[int, int] | None:
    """识别时间：15:00、15点、3点半、下午3点一刻、三点。"""
    m = re.search(r"(\d{1,2})\s*[:：]\s*(\d{2})", text)
    if m:
        return int(m.group(1)), int(m.group(2))
    m = re.search(rf"({_NUM})\s*[点时]\s*(半|一刻|三刻|{_NUM}\s*分?)?", text)
    if not m:
        # 紧凑写法（1500 / 0900）：只在这句话里有明确日期时才认，避免把年份当时间
        if _DAY_HINT.search(text):
            m2 = re.search(r"(?<![\d])([01]?\d|2[0-3])([0-5]\d)(?![\d])", text)
            if m2:
                return int(m2.group(1)), int(m2.group(2))
        return None
    hour = _cn2int(m.group(1))
    if hour is None:
        return None
    tail = (m.group(2) or "").strip()
    if tail.startswith("半"):
        minute = 30
    elif tail.startswith("一刻"):
        minute = 15
    elif tail.startswith("三刻"):
        minute = 45
    elif tail:
        minute = _cn2int(re.sub(r"[分\s]", "", tail)) or 0
    else:
        minute = 0
    return hour, minute


def _pm(hour: int, text: str) -> int:
    """上午/下午/晚上/中午 换成 24 小时制。"""
    if hour < 12 and any(k in text for k in ("下午", "傍晚", "晚上", "晚")):
        return hour + 12
    if hour < 11 and "中午" in text:
        return hour + 12
    return hour


def parse_when(text: str, now: datetime | None = None) -> tuple[datetime, datetime] | None:
    """从中文里解析起止时间。识别不出来返回 None。"""
    now = now or datetime.now()
    # 「今晚 / 今早 / 明晚」先归一成「今天 + 原来的时段词」，后面就按普通说法处理
    text = re.sub(r"今晚|今夜", "今天晚上", text)
    text = re.sub(r"今早", "今天上午", text)
    text = re.sub(r"明晚|明夜", "明天晚上", text)
    text = re.sub(r"后晚", "后天晚上", text)
    day = _parse_day(text, now)
    if day is None:
        return None

    start_hm = _parse_hm(text)
    if start_hm is None:
        return None

    hh, mm = start_hm
    hh = _pm(hh, text)
    start = day.replace(hour=hh, minute=mm, second=0, microsecond=0)

    dur = timedelta(hours=1)
    m = re.search(r"(\d+(?:\.\d+)?)\s*个?\s*半?\s*小时", text)
    if m:
        dur = timedelta(hours=float(m.group(1)))
        if "半" in m.group(0):
            dur += timedelta(minutes=30)
    elif "一个半小时" in text:
        dur = timedelta(hours=1, minutes=30)
    elif "半小时" in text:
        dur = timedelta(minutes=30)
    elif re.search(r"(\d{1,3})\s*分钟", text):
        dur = timedelta(minutes=int(re.search(r"(\d{1,3})\s*分钟", text).group(1)))
    # 显式的 "15:00-16:00"
    m = re.search(r"(\d{1,2})\s*[:：]\s*(\d{2})\s*[-~到至]\s*(\d{1,2})\s*[:：]\s*(\d{2})", text)
    if m:
        end = day.replace(hour=_pm(int(m.group(3)), text), minute=int(m.group(4)), second=0, microsecond=0)
        if end > start:
            return start, end
    # 显式的 "15点到17点" / "3点半到4点"
    m = re.search(rf"({_NUM})\s*[点时]\s*(半|一刻|三刻)?\s*[-~到至]\s*({_NUM})\s*[点时]\s*(半|一刻|三刻)?", text)
    if m:
        h2 = _cn2int(m.group(3))
        if h2 is not None:
            h2 = _pm(h2, text)
            tail = m.group(4) or ""
            m2 = 30 if tail.startswith("半") else 45 if tail.startswith("三刻") else 15 if tail.startswith("一刻") else 0
            end = day.replace(hour=h2, minute=m2, second=0, microsecond=0)
            if end > start:
                return start, end
    return start, start + dur


# --------------------------------------------------------------- 预定
def _rsvp(cli, cal: str, eid: str, tries: int = 6) -> list[dict]:
    items: list[dict] = []
    for i in range(tries):
        time.sleep(0.8 if i < 3 else 1.2)
        try:
            d = cli._call(
                "GET",
                f"/open-apis/calendar/v4/calendars/{_q(cal)}/events/{eid}/attendees",
                params={"user_id_type": "open_id", "page_size": 20},
            )
        except Exception:  # noqa: BLE001
            continue
        items = d.get("items") or []
        if items and all(x.get("rsvp_status") != "needs_action" for x in items):
            return items
    return items


def book(room: dict, start: datetime, end: datetime, title: str = "", description: str = "") -> dict:
    """在机器人日历上建日程并预定会议室，返回 {ok, status, link, event_id, label, msg}"""
    cli = _client()
    cal = calendar_id(cli)
    summary = title or f"{room['name']} 会议"
    body = {
        "summary": summary,
        "description": description or "",
        "start_time": {"timestamp": str(int(start.timestamp())), "timezone": TZ},
        "end_time": {"timestamp": str(int(end.timestamp())), "timezone": TZ},
    }
    ev = cli._call(
        "POST", f"/open-apis/calendar/v4/calendars/{_q(cal)}/events",
        body=body, params={"user_id_type": "open_id"},
    )
    e = ev["event"]
    eid, link = e["event_id"], e.get("app_link", "")
    cli._call(
        "POST", f"/open-apis/calendar/v4/calendars/{_q(cal)}/events/{eid}/attendees",
        body={"attendees": [{"type": "resource", "room_id": room["id"]}]},
        params={"user_id_type": "open_id"},
    )
    items = _rsvp(cli, cal, eid)
    status = next((x.get("rsvp_status") for x in items if x.get("type") == "resource"), "unknown")
    label = next((x.get("display_name") for x in items if x.get("type") == "resource"), room["name"])
    ok = status == "accept"
    if not ok:
        try:
            cli._call("DELETE", f"/open-apis/calendar/v4/calendars/{_q(cal)}/events/{eid}")
        except Exception:  # noqa: BLE001
            pass
        return {"ok": False, "status": status, "event_id": "", "link": "", "label": label}
    rec = {"event_id": eid, "link": link, "summary": summary, "room": label,
           "start": start.strftime("%Y-%m-%d %H:%M"), "end": end.strftime("%H:%M"),
           "created": datetime.now().isoformat(timespec="seconds")}
    _remember(rec)
    return {"ok": True, "status": status, "event_id": eid, "link": link, "label": label}


_BOOKINGS_LOCK = threading.Lock()


def _remember(rec: dict) -> None:
    with _BOOKINGS_LOCK:
        items: list[dict] = []
        if BOOKINGS.exists():
            try:
                items = json.loads(BOOKINGS.read_text("utf-8"))
            except Exception:  # noqa: BLE001
                items = []
        items = [x for x in items if x.get("event_id") != rec["event_id"]]
        items.append(rec)
        BOOKINGS.write_text(json.dumps(items[-30:], ensure_ascii=False, indent=1), "utf-8")


def sync(days: int = 45) -> list[dict]:
    """把日历上已经订好的会议室回收进本地列表（重启、换机器都不会丢）。"""
    cli = _client()
    cal = calendar_id(cli)
    now = int(time.time())
    d = cli._call(
        "GET",
        f"/open-apis/calendar/v4/calendars/{_q(cal)}/events",
        params={
            "start_time": str(now - 7200),
            "end_time": str(now + days * 86400),
            "page_size": 100,
        },
    )
    found: list[dict] = []
    for it in d.get("items", []):
        if (it.get("status") or "") in ("cancelled", "declined"):
            continue
        try:
            a = cli._call(
                "GET",
                f"/open-apis/calendar/v4/calendars/{_q(cal)}/events/{it['event_id']}/attendees",
                params={"page_size": 20},
            )
        except Exception:  # noqa: BLE001
            continue
        rooms = [
            x for x in a.get("items", [])
            if x.get("type") == "resource" and (x.get("rsvp_status") or "accept") == "accept"
        ]
        if not rooms:
            continue
        try:
            st = datetime.fromtimestamp(int(it["start_time"]["timestamp"]), TZINFO)
            en = datetime.fromtimestamp(int(it["end_time"]["timestamp"]), TZINFO)
        except Exception:  # noqa: BLE001
            continue
        found.append(
            {
                "event_id": it["event_id"],
                "start": st.strftime("%Y-%m-%d %H:%M"),
                "end": en.strftime("%H:%M"),
                "room": rooms[0].get("display_name") or rooms[0].get("room_id") or "",
                "room_id": rooms[0].get("room_id") or "",
                "summary": (it.get("summary") or "").strip(),
                "link": (it.get("app_link") or ""),
            }
        )
    found.sort(key=lambda x: x["start"])
    BOOKINGS.write_text(json.dumps(found[-30:], ensure_ascii=False, indent=1), "utf-8")
    return found


def bookings() -> list[dict]:
    if not BOOKINGS.exists():
        return []
    try:
        items = json.loads(BOOKINGS.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return []
    now = datetime.now()
    alive = []
    for x in items:
        try:
            if datetime.strptime(x["start"], "%Y-%m-%d %H:%M") >= now - timedelta(hours=2):
                alive.append(x)
        except Exception:  # noqa: BLE001
            continue
    return sorted(alive, key=lambda x: x["start"])


def cancel(index: int | str) -> str:
    """取消第 index 条（1 开始）或按 event_id。"""
    try:
        sync()
    except Exception as exc:  # noqa: BLE001
        print(f"sync failed: {exc}")
    items = bookings()
    target = None
    if isinstance(index, str) and index.strip().isdigit():
        index = int(index.strip())
    if isinstance(index, int):
        if 1 <= index <= len(items):
            target = items[index - 1]
    else:
        target = next((x for x in items if x["event_id"].startswith(str(index))), None)
    if not target:
        return "没找到这条预定，发 `/会议` 看看现在有哪些。"
    cli = _client()
    cal = calendar_id(cli)
    try:
        cli._call("DELETE", f"/open-apis/calendar/v4/calendars/{_q(cal)}/events/{target['event_id']}")
    except Exception as exc:  # noqa: BLE001
        return f"取消失败：{exc}"
    rest = [x for x in items if x["event_id"] != target["event_id"]]
    BOOKINGS.write_text(json.dumps(rest, ensure_ascii=False, indent=1), "utf-8")
    return f"已取消：{target['start']} {target['room']}（会议室也放出来了）"


def listing() -> str:
    try:
        sync()
    except Exception as exc:  # noqa: BLE001
        print(f"sync failed: {exc}")
    items = bookings()
    if not items:
        return "现在没有我帮你订的会议。跟我说「周日 A11 听雨轩 15:00 对材料」就行。"
    lines = [f"{i}. {x['start']}–{x['end']}  {x['room']}  {x['summary']}" for i, x in enumerate(items, 1)]
    return "我订的会议：\n" + "\n".join(lines) + "\n\n取消：/取消会议 1"


# --------------------------------------------------------------- 自然语言入口
BOOK_MARK = ("会议室", "订个", "订一个", "约个", "约一个", "约一下", "预约", "预定", "订会议", "订间")


def _find_cached(text: str) -> list[dict]:
    """只查缓存，不触发 50 秒的全量拉取（用于“是不是在说订会议室”的廉价判断）。"""
    if not ROOMS_CACHE.exists():
        return []
    try:
        return find_rooms(text)
    except Exception:  # noqa: BLE001
        return []


def looks_like_booking(text: str) -> bool:
    if any(k in text for k in ("取消", "退订", "不订了")):
        return "会议室" in text or bool(_find_cached(text))
    if any(k in text for k in BOOK_MARK):
        return True
    has_day = bool(
        re.search(
            r"今天|明天|后天|周[一二三四五六日天]|星期|礼拜"
            r"|\d{1,2}\s*月\s*\d{1,2}|\d{4}\s*[年\-/.]\s*\d{1,2}|\d{1,2}\s*[/\-]\s*\d{1,2}",
            text,
        )
    )
    return bool(_find_cached(text)) and (has_day or bool(parse_when(text)))


_TITLE_WHEN = re.compile(
    r"(?:\d{8}"
    r"|\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*[日号]?"
    r"|(?<![\d])(?:[01]?\d|2[0-3])[0-5]\d(?![\d])"
    r"|今天|明天|后天|大后天|今儿|明儿|明年|后年|今年|下下"
    r"|下周[一二三四五六日天]?|这周[一二三四五六日天]?"
    r"|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]"
    r"|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?"
    r"|\d{1,2}\s*[:：]\s*\d{2}\s*[:：]\s*\d{2}"
    r"|\d{1,2}\s*[:：]\s*\d{2}"
    r"|(?:\d{1,2}|[一二三四五六七八九十]{1,2})\s*[点时]\s*(?:半|一刻|三刻|\d{1,2}\s*分?|[一二三四五六七八九十]{1,2}\s*分?)?"
    r"|上午|下午|中午|晚上|早上|傍晚|凌晨"
    r"|\d+\s*个?\s*半?\s*(?:小时|分钟)|半小时|一个半小时|到|至|-"
    r"|\d{1,2}\s*[/]\s*\d{1,2}"
    r"|\d{1,2}\s*-\s*\d{1,2})"
)
_TITLE_ROOM = re.compile(r"(?:[A-Za-z]{1,2}\d{1,2}[Ff]?|\d{1,2}[Ff]|\d{1,2}\s*楼)楼?")
_TITLE_NOISE = re.compile(
    r"(?:帮我|帮忙|给我|麻烦|再来一次|再来|再一次|重新|预定|预约|预定个|订个|订一下|定个|安排|定时|订|要|一个|一间|两间|间|的|会议室|开会|开个会|会议|用一下|一下|吧|呢|呗"
    r"|任意|随便|哪个|都行|任意一个|随便一个"
    r"|[一二三四五六七八九十两\d]{1,3}\s*个?\s*人)"
)


def _clean_title(text: str) -> str:
    """把「周日 15:00 A11 听雨轩 对材料」里的时间/房间/客套词剥掉，剩下当会议主题。"""
    t = text
    for r in find_rooms(text)[:1]:
        t = t.replace(r["name"], " ")
        t = t.replace(r["floor"], " ")
    t = _TITLE_WHEN.sub(" ", t)
    t = _TITLE_ROOM.sub(" ", t)
    t = _TITLE_NOISE.sub(" ", t)
    t = re.sub(r"[\s,，。、:：;；!！?？~—_]+", " ", t).strip()
    # 时间被剥掉后可能留下 "01" 这种秒位碎片，直接去掉
    t = re.sub(r"(?<![A-Za-z\d])0\d(?![A-Za-z\d])", " ", t).strip()
    t = re.sub(r"\s{2,}", " ", t).strip()
    if not t or re.fullmatch(r"\d+\s*个?\s*人?", t):
        return "会议室预订"
    # 剩下的只是一层楼（"11楼" / "A11"），说明本来就没写主题
    if re.fullmatch(r"[A-Za-z]{0,2}\d{1,2}[Ff]?楼?", t):
        return "会议室预订"
    return t[:40]


def _fmt_when(start: datetime, end: datetime) -> str:
    """2026-11-29（周日）15:00–16:00；跨天就把结束时间也带上日期。"""
    wd = "一二三四五六日"[start.weekday()]
    head = f"{start.strftime('%Y-%m-%d')}（周{wd}）{start.strftime('%H:%M')}"
    tail = end.strftime("%H:%M") if end.date() == start.date() else end.strftime("%m-%d %H:%M")
    return f"{head}–{tail}"


def _fallback_rooms(primary: list[dict]) -> list[dict]:
    """首选房间都订不上时，在允许的楼层（默认 A11F）里挑替补，跳过黑名单和已经试过的。"""
    floors = {(r.get("floor") or "").upper() for r in primary} & set(FALLBACK_FLOORS)
    if not floors:
        return []
    tried = {(r.get("id") or r.get("name")) for r in primary}
    out = []
    for r in load_rooms():
        if _blocked(r) or (r.get("id") or r.get("name")) in tried:
            continue
        if (r.get("floor") or "").upper() not in floors:
            continue
        out.append(r)
    return out


def _multi_requested(text: str) -> bool:
    """这句话是不是要「好几间一起订」。"""
    return bool(re.search(r"多间|每一间|每间都|全部|都订|都要|都抢|一起订|依次", text))


def _rooms_in_text_order(text: str, rooms: list[dict]) -> list[dict]:
    """按房间名在句子里出现的先后排序；没点名的排最后，保持原有顺序。"""

    def pos(r: dict) -> int:
        name = r.get("name") or ""
        idx = text.find(name) if name else -1
        return idx if idx >= 0 else 10 ** 6

    return sorted(rooms, key=pos)


def _only_one(text: str) -> bool:
    """这句话是不是「按优先级只订一间」。"""
    return bool(re.search(r"只订一间|只订一个|只订一?下?一间|抢一间|一间就够|一间就行|就订一间|最多一间|订一间就行", text))


def _strip_fillers(title: str) -> str:
    """标题里剔掉「多间/只订一间」这类指令词和多余空格。"""
    title = re.sub(r"多间|每一间|每间都|全部|都订|都要|都抢|一起订|依次", " ", title)
    title = re.sub(r"只订一间|只订一个|只订|抢一间|一间就够|一间就行|就订一间|最多一间", " ", title)
    return re.sub(r"\s{2,}", " ", title).strip()


def _notify_owner(body: str) -> bool:
    """抢到会议室后通过 MomoBit 机器人私聊通知主人（失败不影响订房结果）。"""
    try:
        from feishu_client import FeishuClient, load_env

        load_env()
        target = (
            os.environ.get("NOTIFY_OPEN_ID")
            or os.environ.get("OWNER_OPEN_ID")
            or os.environ.get("DEFAULT_OPEN_ID")
            or ""
        ).strip()
        if not target:
            try:
                import roles

                target = roles.owner_id() or ""
            except Exception:  # noqa: BLE001
                target = ""
        if not target:
            return False
        FeishuClient.from_env().send_text(target, body, id_type="open_id")
        return True
    except Exception:  # noqa: BLE001
        return False


def book_many(text: str, *, notify: bool = True) -> str:
    """一句话订好几间：按点名的顺序一间一间去抢，订不上的跳过并单独报告。

    说了「只订一间」就只占优先级最高的那间，抢到即停。
    """
    when = parse_when(text)
    rooms = _rooms_in_text_order(text, find_rooms(text))
    if not when:
        cands = "、".join(room_label(r) for r in rooms[:6]) or "11 楼那几间"
        return f"时间没听出来，{cands} 我可以一起去抢，告诉我哪天几点。"
    if not rooms:
        return "没听清是哪几间会议室。"
    start, end = when
    if start < datetime.now() - timedelta(minutes=5):
        return f"{_fmt_when(start, end)} 已经过去了，换一个将来的时间吧。"
    if not user_mode():
        return ("⚠ 我这份没拿到你本人的授权，这么订会把会议记在 MomoBit 名下，我就不订了。\n\n"
                + auth_help())
    title = _clean_title(_strip_fillers(text))
    for r in rooms:  # 标题里别把另外几间的名字也带进去
        name = r.get("name") or ""
        if name:
            title = title.replace(name, " ")
    title = _strip_fillers(title)
    if len(title) < 2:  # 剥完只剩一个「都」字这种，就别当主题了
        title = "会议室预订"
    limit = 1 if _only_one(text) else len(rooms)
    got: list[tuple[str, str]] = []
    bad: list[tuple[str, str]] = []
    for i, r in enumerate(rooms):
        if len(got) >= limit:  # 只要一间的话，抢到就停，别去占别人家的
            break
        if i:
            time.sleep(1.5)  # 一间一间来，但别把接口打得太急
        last = ""
        for attempt in range(3):
            try:
                res = book(r, start, end, title=title)
            except Exception as exc:  # noqa: BLE001
                msg = str(exc)
                if "NO_USER_TOKEN" in msg or "没有拿到你本人的授权" in msg:
                    return ("⚠ 你的授权刚好过期了（或者刷新失败），这次一间都没订。\n"
                            + auth_help())
                bad.append((room_label(r), f"{type(exc).__name__} {msg[:80]}"))
                break
            if res["ok"]:
                got.append((room_label(r), res.get("link", "")))
                break
            last = str(res.get("status") or "?")
            if attempt < 2:
                time.sleep(4)  # 刚开抢那几秒房间状态常常还没稳定，隔几秒再试
        else:
            bad.append((room_label(r), f"status={last or '?'}"))
    head = f"📅 {_fmt_when(start, end)}"
    if not got:
        why = "\n".join(f"· {n}：{w}" for n, w in bad)
        return f"❌ {head} 一间都没抢到。\n{why}\n要我隔几分钟再试一次就说一声。"
    if limit == 1:
        name, link = got[0]
        lines = [f"✅ {head} 按优先级订到 1 间：", f"· {name}" + (f"\n  {link}" if link else "")]
        if bad:
            lines.append("前面试过没成：" + "、".join(f"{n}（{w}）" for n, w in bad))
        lines.append("后面几间没再去占（你说只订一间）。")
        lines.append("这个会记在你飞书日历里（组织者是你本人），要取消或改时间说一声。")
        reply = "\n".join(lines)
        if notify:
            _notify_owner(reply)
        return reply
    lines = [f"✅ {head} 抢到 {len(got)} 间："]
    for n, link in got:
        lines.append(f"· {n}" + (f"\n  {link}" if link else ""))
    if bad:
        lines.append("没抢到：" + "、".join(n for n, _ in bad))
        lines.append("（" + "；".join(w for _, w in bad) + "）")
    lines.append("这些会都记在你飞书日历里（组织者是你本人），要取消或改时间说一声。")
    reply = "\n".join(lines)
    if notify:
        _notify_owner(reply)
    return reply


def _race_requested(text: str) -> bool:
    """这句话是不是要「并行齐射抢房，抢到任一间立即释放其余」。"""
    if re.search(r"并行|齐射|竞速|同时抢|抢任一", text):
        return True
    return _only_one(text) and len(find_rooms(text)) >= 2


_EXPIRED_TOKEN_CODES = {99991661, 99991663, 99991668, 99991677}


class _FastUserCal:
    """直连 Keep-Alive 的用户身份日历客户端（绕过系统代理，压低单次 RTT）。

    严格只用 user_access_token；绝不回退到 tenant/bot token。
    """

    def __init__(self, fs, shared_token: dict, token_lock: threading.Lock) -> None:
        import httpx

        self.fs = fs
        self._shared = shared_token
        self._lock = token_lock
        self._http = httpx.Client(
            base_url="https://open.feishu.cn",
            trust_env=False,
            timeout=10.0,
        )

    def close(self) -> None:
        try:
            self._http.close()
        except Exception:  # noqa: BLE001
            pass

    def _get_token(self, *, force: bool = False) -> str:
        from feishu_client import FeishuError

        with self._lock:
            tok = self._shared.get("token")
            if force or not tok:
                tok = self.fs.user_token(force=force)
                self._shared["token"] = tok
            if not tok:
                raise FeishuError(
                    "NO_USER_TOKEN",
                    "没有拿到你本人的授权，这么订会把会议记在 MomoBit 名下——先发 /授权 让我用你的身份订",
                )
            return tok

    def warm(self) -> tuple[float, float, dict]:
        """预热 TCP+TLS 并返回 (t_send, t_recv, headers)。"""
        t_send = time.time()
        resp = self._http.get("/open-apis/auth/v3/tenant_access_token/internal")
        t_recv = time.time()
        return t_send, t_recv, dict(resp.headers)

    def call(
        self,
        method: str,
        path: str,
        *,
        body=None,
        params=None,
        refresh: bool = True,
    ) -> tuple[dict, dict]:
        from feishu_client import FeishuError

        tok = self._get_token()
        headers = {
            "Authorization": f"Bearer {tok}",
            "Content-Type": "application/json; charset=utf-8",
        }
        resp = self._http.request(method, path, json=body, params=params, headers=headers)
        resp_headers = dict(resp.headers)
        try:
            payload = resp.json()
        except Exception as exc:  # noqa: BLE001
            raise FeishuError(
                resp.status_code,
                f"响应非 JSON: {resp.text[:160]}",
                path=path,
            ) from exc
        code = payload.get("code", 0)
        if code == 0:
            return payload.get("data", payload), resp_headers
        if refresh and code in _EXPIRED_TOKEN_CODES:
            tok = self._get_token(force=True)
            headers["Authorization"] = f"Bearer {tok}"
            resp = self._http.request(method, path, json=body, params=params, headers=headers)
            resp_headers = dict(resp.headers)
            payload = resp.json()
            code = payload.get("code", 0)
            if code == 0:
                return payload.get("data", payload), resp_headers
        raise FeishuError(code, payload.get("msg", "接口错误"), path=path, payload=payload)


def _header_server_ts(headers: dict) -> float | None:
    date_hdr = headers.get("date") or headers.get("Date")
    if not date_hdr:
        return None
    try:
        return email.utils.parsedate_to_datetime(date_hdr).timestamp()
    except Exception:  # noqa: BLE001
        return None


def _calibrate_clock(fast_cal: _FastUserCal) -> tuple[str, float]:
    """预热连接、拿到主日历 ID，并通过 HTTP Date 区间交集校准 local_time - server_time。"""
    t_send0 = time.time()
    data, hdr0 = fast_cal.call("GET", "/open-apis/calendar/v4/calendars/primary")
    t_recv0 = time.time()
    cal_id = data["calendar_id"]
    s0 = _header_server_ts(hdr0)
    if s0 is None:
        return cal_id, 0.0
    lo = t_send0 - (s0 + 1.0)
    hi = t_recv0 - float(s0)
    fallback_offset = (t_send0 + t_recv0) / 2.0 - (s0 + 0.5)
    for _ in range(45):
        time.sleep(0.025)
        try:
            t_send, t_recv, hdr = fast_cal.warm()
        except Exception:  # noqa: BLE001
            continue
        s1 = _header_server_ts(hdr)
        if s1 is None:
            continue
        lo = max(lo, t_send - (s1 + 1.0))
        hi = min(hi, t_recv - float(s1))
        if s1 > s0 and (hi - lo) <= 0.08 and lo < hi:
            return cal_id, (lo + hi) / 2.0
    if lo < hi:
        return cal_id, (lo + hi) / 2.0
    return cal_id, fallback_offset


def _proactive_user_token(fs) -> str | None:
    """开抢前检查授权剩余有效期，不足 10 分钟主动刷新。"""
    cached = fs._read_user_cache() or {}
    if cached.get("refresh_token") and cached.get("expire_at"):
        if float(cached["expire_at"]) - time.time() < 600:
            tok = fs.user_token(force=True)
            if tok:
                return tok
    return fs.user_token()


# 复盘 12-20 (+4.75s) & 12-21 (+5.20s) 两次实战：飞书 08:00 实际在 +4.3s~+5.5s 开闸；
# 前段稀疏防 [190004] 限流，中段 4.3~6.2s 密铺预建，并与 MomobitCli (3.8/5.2/6.8s) 精准交错
_RACE_EARLY_OFFSETS = (0.020, 0.800, 2.000, 3.300, 4.300, 4.850, 5.450, 6.200)
_RACE_JIT_OFFSETS = (7.5, 9.0, 11.5, 15.0, 20.0, 28.0, 38.0)


def _race_wave_name(w: int) -> str:
    return chr(ord("A") + w) if w < 26 else f"W{w + 1}"


def race_book(
    text: str,
    *,
    fire_at: float | None = None,
    dry_run_cleanup: bool = False,
    notify: bool = True,
) -> str:
    """并行齐射抢房：预热直连 + 校准飞书时钟 + 预建日程，准点同时抢，抢到任一间立即释放其余。"""
    from feishu_client import FeishuClient

    when = parse_when(text)
    rooms = _rooms_in_text_order(text, find_rooms(text))
    if not when:
        cands = "、".join(room_label(r) for r in rooms[:6]) or "11 楼那几间"
        return f"时间没听出来，{cands} 我可以并行去抢，告诉我哪天几点。"
    if not rooms:
        return "没听清是哪几间会议室。"
    start, end = when
    if start < datetime.now() - timedelta(minutes=5):
        return f"{_fmt_when(start, end)} 已经过去了，换一个将来的时间吧。"

    fs = FeishuClient.from_env()
    try:
        tok = _proactive_user_token(fs)
    except Exception:  # noqa: BLE001
        tok = None
    if not tok:
        return (
            "⚠ 我这份没拿到你本人的授权，这么订会把会议记在 MomoBit 名下，我就不订了。\n\n"
            + auth_help()
        )

    title = _clean_title(_strip_fillers(text))
    for r in rooms:
        name = r.get("name") or ""
        if name:
            title = title.replace(name, " ")
    title = _strip_fillers(title)
    if len(title) < 2:
        title = "会议室预订"

    n = len(rooms)
    shared_token: dict = {"token": tok}
    token_lock = threading.Lock()
    clients: list[_FastUserCal] = [_FastUserCal(fs, shared_token, token_lock)]
    created_eids: set[str] = set()
    eids_lock = threading.Lock()
    cal_id = ""
    offset_sec = 0.0
    scheduled_snipe = False
    early_offsets: tuple[float, ...] = (0.0,)
    jit_offsets: tuple[float, ...] = ()
    wave_offsets: tuple[float, ...] = (0.0,)
    early_count = 1
    num_waves = 1
    slots: list[tuple[int, int]] = []
    winner: dict | None = None
    winner_lock = threading.Lock()
    won_event = threading.Event()
    extra_accepts: list[dict] = []
    slot_reports: dict[tuple[int, int], dict] = {}
    released_ok = 0
    released_fail = 0
    event_body = {
        "summary": title,
        "description": "",
        "start_time": {"timestamp": str(int(start.timestamp())), "timezone": TZ},
        "end_time": {"timestamp": str(int(end.timestamp())), "timezone": TZ},
    }

    def _create_event(cli: _FastUserCal) -> tuple[str, str]:
        ev, _ = cli.call(
            "POST",
            f"/open-apis/calendar/v4/calendars/{_q(cal_id)}/events",
            body=event_body,
            params={"user_id_type": "open_id"},
        )
        e = ev["event"]
        eid, link = e["event_id"], e.get("app_link", "")
        with eids_lock:
            created_eids.add(eid)
        return eid, link

    def _delete_event(cli: _FastUserCal, eid: str) -> bool:
        for attempt in range(3):
            try:
                cli.call(
                    "DELETE",
                    f"/open-apis/calendar/v4/calendars/{_q(cal_id)}/events/{eid}",
                )
                return True
            except Exception:  # noqa: BLE001
                if attempt == 0:
                    time.sleep(0.25)
                elif attempt == 1:
                    time.sleep(0.6)
        return False

    def _sleep_until_local(target_local: float) -> None:
        remain = target_local - time.time()
        if 0 < remain <= 120:
            target_mono = time.perf_counter() + remain
            if remain > 0.12:
                won_event.wait(timeout=remain - 0.12)
            while not won_event.is_set() and time.perf_counter() < target_mono:
                time.sleep(0.002)

    try:
        # 1) 校准飞书时钟 + 拿主日历
        cal_id, offset_sec = _calibrate_clock(clients[0])
        scheduled_snipe = bool(fire_at and (float(fire_at) + offset_sec - time.time()) > -2.0)
        early_offsets = _RACE_EARLY_OFFSETS if scheduled_snipe else (0.0,)
        jit_offsets = _RACE_JIT_OFFSETS if scheduled_snipe else ()
        wave_offsets = early_offsets + jit_offsets
        early_count = len(early_offsets)
        num_waves = len(wave_offsets)
        slots = [(w, r_idx) for w in range(num_waves) for r_idx in range(n)]
        early_slots = [(w, r_idx) for w in range(early_count) for r_idx in range(n)]
        early_total = len(early_slots)
        while len(clients) < early_total:
            clients.append(_FastUserCal(fs, shared_token, token_lock))

        # 并行预热早期波次的 TLS 连接（JIT 波次未赢才临时建连接）
        if early_total > 1:
            with ThreadPoolExecutor(max_workers=min(8, early_total - 1)) as ex:
                futs = [ex.submit(clients[i].warm) for i in range(1, early_total)]
                for f in futs:
                    try:
                        f.result()
                    except Exception:  # noqa: BLE001
                        pass

        # 2) 分批并行预建早期波次的空日程骨架（每批最多 8 个，间隔 0.35s 防突发限流）
        pre_events: dict[tuple[int, int], tuple[str, str]] = {}
        pre_errors: dict[tuple[int, int], str] = {}
        batch_size = 8
        for b_start in range(0, early_total, batch_size):
            if b_start > 0:
                time.sleep(0.35)
            batch = early_slots[b_start : b_start + batch_size]
            with ThreadPoolExecutor(max_workers=min(batch_size, len(batch))) as ex:
                fut_map = {
                    ex.submit(_create_event, clients[w * n + r_idx]): (w, r_idx)
                    for w, r_idx in batch
                }
                for f in as_completed(fut_map):
                    key = fut_map[f]
                    try:
                        pre_events[key] = f.result()
                    except Exception as exc:  # noqa: BLE001
                        pre_errors[key] = f"{type(exc).__name__} {str(exc)[:80]}"

        if not pre_events:
            errs = "；".join(
                f"{_race_wave_name(w)}-{room_label(rooms[i])}={msg}"
                for (w, i), msg in pre_errors.items()
            )
            return f"❌ 📅 {_fmt_when(start, end)} 预建并发日程失败：{errs}"

        rsvp_delays = (0.15, 0.20, 0.25, 0.35, 0.50, 0.70, 1.00)
        wave_barriers: dict[int, threading.Barrier] = {}
        for w in range(early_count):
            cnt = sum(1 for r_idx in range(n) if (w, r_idx) in pre_events)
            if cnt > 0:
                wave_barriers[w] = threading.Barrier(cnt)
        for w in range(early_count, num_waves):
            wave_barriers[w] = threading.Barrier(n)

        def _poll_and_claim(
            cli: _FastUserCal,
            room: dict,
            eid: str,
            link: str,
            wave_tag: str,
            t_fire_mono: float,
            rep: dict,
        ) -> str:
            status = "needs_action"
            label = room_label(room)
            for p_delay in rsvp_delays:
                if won_event.is_set():
                    status = "aborted_won"
                    break
                time.sleep(p_delay)
                if won_event.is_set():
                    status = "aborted_won"
                    break
                try:
                    d, _ = cli.call(
                        "GET",
                        f"/open-apis/calendar/v4/calendars/{_q(cal_id)}/events/{eid}/attendees",
                        params={"user_id_type": "open_id", "page_size": 20},
                    )
                except Exception:  # noqa: BLE001
                    continue
                items = d.get("items") or []
                res_item = next((x for x in items if x.get("type") == "resource"), None)
                if res_item:
                    status = res_item.get("rsvp_status") or "unknown"
                    label = res_item.get("display_name") or label
                    if status != "needs_action":
                        break
            if status == "accept":
                rep["rsvp_ms"] = (time.perf_counter() - t_fire_mono) * 1000.0
                with winner_lock:
                    nonlocal winner
                    if winner is None:
                        winner = {
                            "event_id": eid,
                            "link": link,
                            "label": label,
                            "room": room,
                            "fire_delta_ms": rep["fire_delta_ms"],
                            "attach_ms": rep["attach_ms"],
                            "rsvp_ms": rep["rsvp_ms"],
                            "wave": wave_tag,
                        }
                        won_event.set()
                        rep["won"] = True
                    else:
                        extra_accepts.append({"event_id": eid, "label": f"{wave_tag}:{label}"})
                        rep["extra_accept"] = True
            return status

        def _worker(w: int, idx: int) -> None:
            room = rooms[idx]
            is_jit = w >= early_count
            wave_name = _race_wave_name(w)
            rep: dict = {
                "wave": wave_name,
                "offset_s": wave_offsets[w],
                "room": room_label(room),
                "status": "unknown",
                "fire_delta_ms": None,
                "attach_ms": None,
                "rsvp_ms": None,
                "won": False,
                "extra_accept": False,
                "error": "",
            }
            local_cli: _FastUserCal | None = None
            try:
                if is_jit:
                    if scheduled_snipe and fire_at:
                        _sleep_until_local(float(fire_at) + wave_offsets[w] - 1.50 + offset_sec)
                    if won_event.is_set():
                        rep["status"] = "skipped_won"
                        slot_reports[(w, idx)] = rep
                        return
                    local_cli = _FastUserCal(fs, shared_token, token_lock)
                    cli = local_cli
                    try:
                        eid, link = _create_event(cli)
                    except Exception as exc:  # noqa: BLE001
                        rep["status"] = "jit_error"
                        rep["error"] = f"{type(exc).__name__} {str(exc)[:60]}"
                        slot_reports[(w, idx)] = rep
                        return
                else:
                    cli = clients[w * n + idx]
                    eid, link = pre_events[(w, idx)]

                if scheduled_snipe and fire_at:
                    _sleep_until_local(float(fire_at) + wave_offsets[w] + offset_sec)

                if won_event.is_set():
                    rep["status"] = "skipped_won"
                    slot_reports[(w, idx)] = rep
                    return

                bar = wave_barriers.get(w)
                if bar is not None:
                    try:
                        bar.wait(timeout=1.5 if is_jit else 3.0)
                    except threading.BrokenBarrierError:
                        pass

                if won_event.is_set():
                    rep["status"] = "skipped_won"
                    slot_reports[(w, idx)] = rep
                    return

                t_fire_local = time.time()
                t_fire_mono = time.perf_counter()
                if fire_at is not None:
                    target = float(fire_at) + wave_offsets[w]
                    rep["fire_delta_ms"] = (t_fire_local - offset_sec - target) * 1000.0
                try:
                    cli.call(
                        "POST",
                        f"/open-apis/calendar/v4/calendars/{_q(cal_id)}/events/{eid}/attendees",
                        body={"attendees": [{"type": "resource", "room_id": room["id"]}]},
                        params={"user_id_type": "open_id"},
                    )
                    rep["attach_ms"] = (time.perf_counter() - t_fire_mono) * 1000.0
                    status = _poll_and_claim(cli, room, eid, link, wave_name, t_fire_mono, rep)
                except Exception as exc:  # noqa: BLE001
                    msg = str(exc)
                    rep["error"] = f"{type(exc).__name__} {msg[:80]}"
                    status = "error"
                    if "NO_USER_TOKEN" in msg:
                        rep["status"] = status
                        slot_reports[(w, idx)] = rep
                        return
                rep["status"] = status

                # 非定时（即刻 /订）单波被 decline/error 时快速补打 1 次
                if not scheduled_snipe and status in ("decline", "error") and not won_event.is_set():
                    time.sleep(0.30)
                    if not won_event.is_set():
                        _delete_event(cli, eid)
                        with eids_lock:
                            created_eids.discard(eid)
                        try:
                            eid, link = _create_event(cli)
                        except Exception as exc:  # noqa: BLE001
                            rep["error"] = f"retry建日程失败: {type(exc).__name__} {str(exc)[:60]}"
                        else:
                            rep["wave"] = f"{wave_name}→R"
                            t_fire_mono = time.perf_counter()
                            try:
                                cli.call(
                                    "POST",
                                    f"/open-apis/calendar/v4/calendars/{_q(cal_id)}/events/{eid}/attendees",
                                    body={"attendees": [{"type": "resource", "room_id": room["id"]}]},
                                    params={"user_id_type": "open_id"},
                                )
                                rep["attach_ms"] = (time.perf_counter() - t_fire_mono) * 1000.0
                                rep["status"] = _poll_and_claim(
                                    cli, room, eid, link, "R", t_fire_mono, rep
                                )
                                rep["error"] = ""
                            except Exception as exc:  # noqa: BLE001
                                rep["error"] = f"retry: {type(exc).__name__} {str(exc)[:70]}"
                                rep["status"] = "error"

                slot_reports[(w, idx)] = rep
            finally:
                if local_cli is not None:
                    local_cli.close()

        for (w, i), msg in pre_errors.items():
            slot_reports[(w, i)] = {
                "wave": _race_wave_name(w),
                "offset_s": wave_offsets[w],
                "room": room_label(rooms[i]),
                "status": "pre_error",
                "error": msg,
                "won": False,
                "extra_accept": False,
            }

        run_slots = list(pre_events.keys()) + [
            (w, i) for w in range(early_count, num_waves) for i in range(n)
        ]
        threads = [
            threading.Thread(target=_worker, args=(w, i), name=f"race-w{w}-{i}", daemon=True)
            for (w, i) in run_slots
        ]
        for th in threads:
            th.start()
        for th in threads:
            th.join()
    finally:
        # 4) 无论胜负，立刻并行释放其余并发日程（dry_run_cleanup=True 时连赢家也一并删掉）
        if cal_id:
            with eids_lock:
                if dry_run_cleanup or winner is None:
                    to_delete = list(created_eids)
                else:
                    to_delete = [eid for eid in created_eids if eid != winner["event_id"]]
            if to_delete:
                with ThreadPoolExecutor(max_workers=min(6, len(to_delete))) as ex:
                    futs = [
                        ex.submit(_delete_event, clients[k % len(clients)], eid)
                        for k, eid in enumerate(to_delete)
                    ]
                    for f in futs:
                        if f.result():
                            released_ok += 1
                        else:
                            released_fail += 1
        for cli in clients:
            cli.close()

    head = f"📅 {_fmt_when(start, end)}"
    mode_tag = "交错饱和并发" if scheduled_snipe else "并行并发"
    clock_info = f"时钟校准 local-server={offset_sec:+.2f}s"
    detail_lines = []
    skipped_cnt = 0
    for w, i in slots:
        rep = slot_reports.get((w, i), {})
        st = rep.get("status", "?")
        if st == "skipped_won":
            skipped_cnt += 1
            continue
        tag = "🏆" if rep.get("won") else ("♻️额外抢到已释放" if rep.get("extra_accept") else "·")
        wv = rep.get("wave", _race_wave_name(w))
        off_tag = f"@{wave_offsets[w]:+.3f}s" if scheduled_snipe else ""
        parts = [f"{tag} [{wv}{off_tag}] {rep.get('room', room_label(rooms[i]))}: {st}"]
        if rep.get("fire_delta_ms") is not None:
            parts.append(f"偏={rep['fire_delta_ms']:+.0f}ms")
        if rep.get("attach_ms") is not None:
            parts.append(f"att={rep['attach_ms']:.0f}ms")
        if rep.get("rsvp_ms") is not None:
            parts.append(f"rsvp={rep['rsvp_ms']:.0f}ms")
        if rep.get("error"):
            parts.append(rep["error"])
        detail_lines.append("  " + " | ".join(parts))
    if skipped_cnt:
        detail_lines.append(f"  （已跳过 {skipped_cnt} 个未发射后续槽位）")

    release_line = f"已立即释放其余 {released_ok} 个并发日程/会议室"
    if released_fail:
        release_line += f"（⚠️ 释放失败 {released_fail} 个，请检查日历）"
    if extra_accepts:
        names = "、".join(x["label"] for x in extra_accepts)
        release_line += f"（同时接受的 {names} 也已释放）"

    if not winner:
        return (
            f"❌ {head} {mode_tag}抢房（{n} 间）一间都没抢到（{clock_info}）。\n"
            + release_line
            + "\n"
            + "\n".join(detail_lines)
        )

    if not dry_run_cleanup:
        rec = {
            "event_id": winner["event_id"],
            "link": winner["link"],
            "summary": title,
            "room": winner["label"],
            "start": start.strftime("%Y-%m-%d %H:%M"),
            "end": end.strftime("%H:%M"),
            "created": datetime.now().isoformat(timespec="seconds"),
        }
        _remember(rec)

    timing = f"波次={winner['wave']}, attach={winner['attach_ms']:.0f}ms, rsvp={winner['rsvp_ms']:.0f}ms"
    if winner.get("fire_delta_ms") is not None:
        timing = f"发枪偏差={winner['fire_delta_ms']:+.0f}ms, " + timing
    if dry_run_cleanup:
        return (
            f"🧪 {head} {mode_tag}抢房实测成功（已全量清理，无残留）：{winner['label']}\n"
            f"{clock_info}｜{timing}\n"
            f"清理统计：共删除 {released_ok} 个测试日程（失败 {released_fail} 个）\n"
            + "\n".join(detail_lines)
        )
    reply = (
        f"✅ {head} {mode_tag}抢到：{winner['label']}\n"
        f"{clock_info}｜{timing}\n"
        + (f"打开：{winner['link']}\n" if winner["link"] else "")
        + release_line
        + "\n"
        + "\n".join(detail_lines)
        + "\n这个会记在你飞书日历里（组织者是你本人），要取消或改时间说一声。"
    )
    if notify:
        _notify_owner(reply)
    return reply


def handle_text(text: str, *, fire_at: float | None = None, notify: bool = True) -> str:
    """把一句中文变成动作，返回要回复给主人的话。"""
    if re.search(r"取消|退订|不订了", text):
        m = re.search(r"(\d{1,2})", text)
        return cancel(int(m.group(1))) if m else cancel(1)
    if _race_requested(text) and find_rooms(text):
        return race_book(text, fire_at=fire_at, notify=notify)
    if (_multi_requested(text) or _only_one(text)) and find_rooms(text):
        return book_many(text, notify=notify)
    when = parse_when(text)
    rooms = find_rooms(text)
    blocked_asked = [
        r for r in load_rooms() if _blocked(r) and r.get("name") and r["name"] in text
    ]
    named_allowed = [r for r in rooms if r.get("name") and r["name"] in text]
    if blocked_asked and not named_allowed:
        others = "、".join(
            room_label(r)
            for r in load_rooms()
            if not _blocked(r) and (r.get("floor") or "").upper() in set(FALLBACK_FLOORS)
        )
        return (f"{blocked_asked[0]['name']} 你之前说过不订它，我跳过了。\n"
                f"11 楼还能订：{others or '（清单为空，稍后再试）'}")
    if not rooms:
        if blocked_asked:
            others = "、".join(
                room_label(r)
                for r in load_rooms()
                if not _blocked(r) and (r.get("floor") or "").upper() in set(FALLBACK_FLOORS)
            )
            return (f"{blocked_asked[0]['name']} 你之前说过不订它，我跳过了。\n"
                    f"11 楼还能订：{others or '（清单为空，稍后再试）'}")
        return ("没听清是哪间会议室。可以直接说「A11 听雨轩」，或者告诉我楼层/人数，"
                "比如「A11 八个人的会议室」。")
    if not when:
        cands = "、".join(room_label(r) for r in rooms[:5])
        return f"时间没听出来。{cands} 我都能订，告诉我哪天几点，比如「周日 15:00」。"
    start, end = when
    if start < datetime.now() - timedelta(minutes=5):
        return f"{_fmt_when(start, end)} 已经过去了，换一个将来的时间吧。"
    if not horizon_ok(start):
        opens = booking_opens_at(start)
        return (f"{_fmt_when(start, end)} 那个点现在还订不了——11 楼的会议室最多提前 "
                f"{BOOK_HORIZON_DAYS} 天，{opens.strftime('%Y-%m-%d %H:%M:%S')} 才开放。"
                f"\n要我到时候自动去订吗？说一句「定时 {opens.strftime('%Y%m%d')} "
                f"{opens.strftime('%H%M%S')} 订 {text}」就行。")
    title = _clean_title(text)
    cands = list(rooms[:4]) + _fallback_rooms(rooms)[:4]
    # 订会议室必须用**你本人**的身份：没有授权就明说，绝不静默记到 MomoBit 名下
    if not user_mode():
        return ("⚠ 我这份没拿到你本人的授权，这么订会把会议记在 MomoBit 名下，我就不订了。\n\n"
                + auth_help())
    tried, last = [], None
    for r in cands:
        try:
            res = book(r, start, end, title=title)
        except Exception as exc:  # noqa: BLE001
            msg = str(exc)
            if "NO_USER_TOKEN" in msg or "没有拿到你本人的授权" in msg:
                return ("⚠ 你的授权刚好过期了（或者刷新失败），这次没订——不然会议会挂在我名下。\n"
                        "发一句「/授权」重新点一下就好。")
            return f"❌ 订的时候出错了：{type(exc).__name__} {msg[:120]}"
        tried.append(room_label(r))
        if res["ok"]:
            extra = ""
            if len(tried) > 1:
                extra = f"\n（前面 {'、'.join(tried[:-1])} 这个时段被占了）"
            reply = (f"✅ 订好了：{res['label']}\n"
                     f"时间：{_fmt_when(start, end)}"
                     + f"{extra}\n打开：{res['link']}\n"
                     "这条会议记在你的飞书日历里（组织者是你本人，你能直接改时间、拉人）\n"
                     "要改时间或取消，说一声。")
            if notify:
                _notify_owner(reply)
            return reply
        last = res
    hint = ""
    # 平台侧的硬规则：会议室最远只放到「会前第 3 天」，超了就整层都 decline，
    # 这不是房间被占，得把它跟真正的「被占了」区分开，不然会误以为要换房间。
    ahead = (start.date() - datetime.now(TZINFO).date()).days
    if ahead > PLATFORM_HORIZON_DAYS:
        opens_day = start.date() - timedelta(days=PLATFORM_HORIZON_DAYS)
        hint = (f"\n（这多半不是被占了：会议室最远只放到会前 {PLATFORM_HORIZON_DAYS} 天，"
                f"也就是 {opens_day.strftime('%Y-%m-%d')} 早上 {OPEN_HOUR} 点之后才订得上。"
                f"要我到时候自动去订就说「定时 {opens_day.strftime('%Y%m%d')} "
                f"{OPEN_HOUR:02d}0000 订 {text}」）")
    return (f"❌ {'、'.join(tried)} 这个时段都订不上（状态 {last['status'] if last else '?'}），"
            f"换个时间或换一间？{hint}")


# --------------------------------------------------------------- CLI
def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 1
    cmd = argv[1]
    if cmd == "rooms":
        kw = " ".join(argv[2:])
        hits = find_rooms(kw) or load_rooms()[:15]
        print(f"{len(hits)} 间：")
        for r in hits[:20]:
            print(" ", room_label(r), "|", "/".join(r["devices"][:3]))
        return 0
    if cmd == "book":
        print(handle_text(" ".join(argv[2:])))
        return 0
    if cmd == "race":
        args = argv[2:]
        delay_sec: float | None = None
        cleanup = False
        parts: list[str] = []
        i = 0
        while i < len(args):
            if args[i] == "--in" and i + 1 < len(args):
                delay_sec = float(args[i + 1])
                i += 2
            elif args[i] == "--cleanup":
                cleanup = True
                i += 1
            else:
                parts.append(args[i])
                i += 1
        fire_at: float | None = None
        if delay_sec is not None:
            from feishu_client import FeishuClient

            fs = FeishuClient.from_env()
            shared = {"token": fs.user_token()}
            cli = _FastUserCal(fs, shared, threading.Lock())
            try:
                _, off = _calibrate_clock(cli)
            finally:
                cli.close()
            fire_at = (time.time() - off) + delay_sec
            print(f"[race] scheduled in {delay_sec:.1f}s (server_ts={fire_at:.3f}, offset={off:+.2f}s, cleanup={cleanup})")
        print(race_book(" ".join(parts), fire_at=fire_at, dry_run_cleanup=cleanup))
        return 0
    if cmd == "list":
        print(listing())
        return 0
    if cmd == "cancel":
        print(cancel(argv[2] if len(argv) > 2 else 1))
        return 0
    print(__doc__)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
