"""把 DSH 会话记录（zstd 压缩的 jsonl）整理成按日期的对话日志。

会话文件：`%USERPROFILE%\\.dsh\\sessions\\<workspace>\\session-*\\session.v4.jsonl.zstd`
输出：    `feishu-bot\\logs\\会话日志.md`（按日期分节，一天一节，追加式）

用法：
    python session_log.py --rebuild            # 全量重建
    python session_log.py --today              # 只补今天
    python session_log.py --date 2026-11-04    # 看某天
    python session_log.py --search 错分         # 搜关键词
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import zipfile
from pathlib import Path

from compression import zstd  # Python 3.14 自带

HERE = Path(__file__).resolve().parent
LOG_FILE = HERE / "logs" / "会话日志.md"
SESSIONS_ROOT = Path(os.environ.get("USERPROFILE", "")) / ".dsh" / "sessions"
WORKSPACE_DIR = "--C-Users-01993245-Desktop-LOG--"
TZ = dt.timezone(dt.timedelta(hours=8))

# 我们自己注入的前缀，写日志时要剥掉
PROMPT_MARKERS = ("主人这次说：", "主人附言：")
PREAMBLE_HINTS = ("【主人的长期设定", "（闲聊", "（干活", "主人发来一张图片")

# 这些是 Harness 自己塞进会话的运行时上下文，不是人说的话，写日志要跳过
NOISE_MARKERS = (
    "Time sampled while preparing",
    "If the user names a skill",
    "Current DeepSeek Harness Web GUI URL",
    "The approval policy changed",
    "Current runtime context",
    "Elapsed since the preceding",
    "Browser time zone for this request",
    "system-reminder",
    "available-skills",
    "Approval policy:",
    "Operations that require approval",
    "Current DSH file policy",
    "Approval prompts are disabled",
)

# 落盘前必须打码的东西
SECRET_PATTERNS = (
    (re.compile(r"(app[_ ]?secret[：:=\s]+)\S+", re.I), r"\1[已隐藏]"),
    (re.compile(r"(app[_ ]?id[：:=\s]+)\S+", re.I), r"\1[已隐藏]"),
    (re.compile(r"sk-[A-Za-z0-9_\-]{10,}"), "[已隐藏]"),
    (re.compile(r"(token=)[A-Za-z0-9_\-]+"), r"\1[已隐藏]"),
    (re.compile(r"\bt-[A-Za-z0-9]{16,}"), "[已隐藏]"),
    (re.compile(r"\b[0-9a-f]{32}\b"), "[已隐藏]"),
)


def sanitize(text: str) -> str:
    for pattern, repl in SECRET_PATTERNS:
        text = pattern.sub(repl, text)
    return text


def is_noise(text: str) -> bool:
    return any(marker in text for marker in NOISE_MARKERS)


def _extract_user_text(raw: str) -> str:
    """从我们拼的提示词里还原出主人真正说的那句。"""
    text = raw.strip()
    for marker in PROMPT_MARKERS:
        if marker in text:
            return text.split(marker, 1)[1].strip()
    if "主人没有附言" in text or "主人发来一张图片" in text:
        return "［发了一张图片］" + text.split("\n", 1)[0][-60:]
    blocks = [b.strip() for b in text.split("\n\n") if b.strip()]
    if blocks and all(b.startswith(PREAMBLE_HINTS) or "长期设定" in b for b in blocks[:-1]):
        return blocks[-1]
    return blocks[-1] if blocks else text


def _assistant_text(msg: dict) -> str:
    parts = []
    for block in msg.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text" and block.get("text"):
            parts.append(block["text"].strip())
    return "\n".join(parts).strip()


def read_session_bytes(raw: bytes, fallback_id: str = "") -> dict | None:
    """解析一个 session.v4.jsonl.zstd 的字节流（文件或 zip 里的条目都能用）。"""
    try:
        text = zstd.decompress(raw).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001
        return None
    sid, created, turns = fallback_id, 0, []
    momo_flag = False
    guest_flag = False
    for line in text.splitlines():
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        etype = ev.get("type")
        if etype == "session":
            sid = ev.get("id", sid)
            created = int(ev.get("createdAt") or 0)
        elif etype == "user/message":
            data = ev.get("data") or {}
            blocks = [
                b.get("text", "")
                for b in (data.get("content") or [])
                if isinstance(b, dict) and b.get("type") == "text"
            ]
            raw_user = "\n".join(blocks)
            # 「是不是 MomoBit 的会话」要看原始提示词（含人设），不能看剥掉前缀后的文本
            if "MomoBit" in raw_user or "主人这次说" in raw_user or "【主人的长期设定" in raw_user:
                momo_flag = True
            # 同事/访客的陪聊不进主人的日志（隐私隔离：共享状态，不共享内容）
            if "[GUEST-CHAT]" in raw_user:
                guest_flag = True
            text_user = _extract_user_text(raw_user)
            if text_user and not is_noise(text_user):
                turns.append({"time": int(ev.get("time") or 0), "user": sanitize(text_user), "assistant": ""})
        elif etype == "assistant/message":
            reply = _assistant_text((ev.get("data") or {}).get("message") or {})
            if reply and turns:
                turns[-1]["assistant"] = sanitize(reply)
    if not turns:
        return None
    return {
        "id": sid,
        "created": created,
        "turns": turns,
        "momo": momo_flag and not guest_flag,
        "guest": guest_flag,
    }


def read_session(session_dir: Path) -> dict | None:
    f = session_dir / "session.v4.jsonl.zstd"
    if not f.is_file():
        return None
    return read_session_bytes(f.read_bytes(), session_dir.name)


def read_archives() -> list[dict]:
    """归档 zip 里的会话也要能进日志（删除前打过包）。"""
    out: list[dict] = []
    archive_dir = HERE / "logs" / "archive"
    if not archive_dir.is_dir():
        return out
    for zp in sorted(archive_dir.glob("sessions-*.zip")):
        try:
            zf = zipfile.ZipFile(zp)
        except Exception:  # noqa: BLE001
            continue
        with zf:
            for name in zf.namelist():
                if not name.endswith("session.v4.jsonl.zstd"):
                    continue
                try:
                    data = read_session_bytes(zf.read(name), Path(name).parent.name)
                except Exception:  # noqa: BLE001
                    continue
                if data:
                    out.append(data)
    return out


def is_momo_session(turns: list[dict]) -> bool:
    """是不是 MomoBit（飞书桥接）的会话，而不是 DSH 里干开发的会话。

    同事/访客的陪聊会话带 [GUEST-CHAT] 标记，算「不是」——不进主人的日志。
    """
    guest = False
    momo = False
    for turn in turns:
        text = turn.get("user", "")
        if "[GUEST-CHAT]" in text:
            guest = True
        if "MomoBit" in text or "主人这次说" in text or "【主人的长期设定" in text:
            momo = True
    return momo and not guest


def collect(momo_only: bool = True, since: float | None = None) -> dict[str, list[dict]]:
    """返回 {日期: [会话, ...]}（东八区日期）。默认只收 MomoBit 的飞书对话。

    since：只要这个时间戳之后的会话（补写最近几天时用，避免每次全量解压）。
    """
    root = SESSIONS_ROOT / WORKSPACE_DIR
    by_date: dict[str, list[dict]] = {}
    seen: set[str] = set()

    def add(data: dict | None, fallback_ts: float = 0.0) -> None:
        if not data:
            return
        sid = data.get("id") or f"anon-{len(seen)}"
        if sid in seen:
            return
        seen.add(sid)
        ts = data["created"] / 1000 if data["created"] else fallback_ts
        if since and ts and ts < since:
            return
        day = dt.datetime.fromtimestamp(ts, TZ).strftime("%Y-%m-%d") if ts else "未知日期"
        if momo_only and not data.get("momo"):
            return
        by_date.setdefault(day, []).append(data)

    if root.is_dir():
        for d in sorted(root.glob("session-*")):
            if since and d.stat().st_mtime < since:
                continue
            add(read_session(d), d.stat().st_mtime)
    if since is None:  # 归档只在全量重建时读，补写最近几天用不到
        for data in read_archives():
            add(data)

    for day in by_date:
        by_date[day].sort(key=lambda s: s["created"])
    return by_date
    for day in by_date:
        by_date[day].sort(key=lambda s: s["created"])
    return by_date


def _hhmm(ms: int) -> str:
    if not ms:
        return "--:--"
    return dt.datetime.fromtimestamp(ms / 1000, TZ).strftime("%H:%M")


STOPWORDS = {
    "这个", "那个", "什么", "怎么", "可以", "帮我", "一下", "还是", "就是", "现在", "然后",
    "我们", "你们", "他们", "自己", "不是", "没有", "已经", "因为", "所以", "但是", "如果",
    "这样", "那样", "知道", "觉得", "应该", "需要", "想要", "看看", "你好", "一个", "图片",
    "回复", "工作", "问题", "东西", "时间", "今天", "明天", "现在", "继续", "文档", "文字",
}
CJK_RUN = re.compile(r"[\u4e00-\u9fff]{2,8}")


def extract_keywords(sessions: list[dict], limit: int = 8) -> list[str]:
    """抽当天的高频词：按标点切出来的整词优先，长句才切 4 字窗口，避免「几个文/区有几」这种碎片。"""
    counter: dict[str, int] = {}
    for s in sessions:
        for turn in s["turns"]:
            for run in CJK_RUN.findall(turn["user"]):
                if 2 <= len(run) <= 6:
                    words = [run]
                elif len(run) <= 12:
                    words = [run[i : i + 4] for i in range(0, len(run) - 3)]
                else:
                    words = []  # 长句切出来全是碎片，直接不要
                for word in words:
                    if word in STOPWORDS or len(word) < 2:
                        continue
                    counter[word] = counter.get(word, 0) + 1
    ranked = sorted(counter.items(), key=lambda kv: (-kv[1], -len(kv[0])))
    picked: list[str] = []
    for word, count in ranked:
        if count < 3:  # 只留反复出现的词，避免一次性碎片
            continue
        if any(word in p or p in word for p in picked):
            continue
        picked.append(word)
        if len(picked) >= limit:
            break
    return picked


def render_day(day: str, sessions: list[dict]) -> str:
    lines = [f"## {day}", ""]
    keywords = extract_keywords(sessions)
    if keywords:
        lines.append(f"**关键词**：{'、'.join(keywords)}")
        lines.append("")
    for s in sessions:
        turns = s["turns"]
        if not turns:
            continue
        start = _hhmm(turns[0]["time"])
        end = _hhmm(turns[-1]["time"])
        span = start if start == end else f"{start}–{end}"
        lines.append(f"### {span} · `{s['id'][-8:]}` · {len(turns)} 轮")
        lines.append("")
        for turn in turns:
            user = " ".join(turn["user"].split())
            lines.append(f"**{_hhmm(turn['time'])} 主人**：{user[:3000]}")
            if turn["assistant"]:
                reply = " ".join(turn["assistant"].split())
                lines.append(f"**MomoBit**：{reply[:6000]}")
            lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def build_document(by_date: dict[str, list[dict]], *, header: bool = True) -> str:
    parts = []
    if header:
        parts.append(
            "# MomoBit 会话日志\n\n"
            "> 只记飞书里和 MomoBit 的对话，按日期分节，永久保留。\n"
            "> 查某天：`/记录 2026-11-04`　搜关键词：`/查记录 错分`\n"
        )
    for day in sorted(by_date):
        section = render_day(day, by_date[day]) if by_date[day] else ""
        if section.strip() and len(section.strip().splitlines()) > 2:
            parts.append(section)
    return "\n".join(parts)


def rebuild(momo_only: bool = True) -> Path:
    doc = build_document(collect(momo_only))
    LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    LOG_FILE.write_text(doc, encoding="utf-8")
    return LOG_FILE


def upsert_day(day: str, momo_only: bool = True) -> bool:
    """把某一天那一节写进文档（有就整节替换，没有就按日期插入）。返回是否真的有内容。"""
    since = (
        dt.datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=TZ).timestamp()
        if re.match(r"^\d{4}-\d{2}-\d{2}$", day)
        else None
    )
    # 只解析「这一天及之后」的会话，补写时不用全量解压
    by_date = collect(momo_only, since=(since - 86400 if since else None))
    sessions = by_date.get(day, [])
    existing = LOG_FILE.read_text(encoding="utf-8") if LOG_FILE.is_file() else build_document({})
    pattern = re.compile(rf"^## {re.escape(day)}\n.*?(?=^## |\Z)", re.M | re.S)
    if not sessions:
        if pattern.search(existing):  # 这天已经没内容了就把旧节删掉
            existing = pattern.sub("", existing, count=1)
            LOG_FILE.write_text(existing.rstrip() + "\n", encoding="utf-8")
        return False
    section = render_day(day, sessions)
    if pattern.search(existing):
        # 用函数替换，避免正文里的 \ 被当成转义（bad escape \j）
        existing = pattern.sub(lambda _m: section, existing, count=1)
    else:
        # 按日期顺序插入
        existing = existing.rstrip() + "\n\n" + section
        lines = existing.splitlines()
        head = [l for l in lines if l.startswith("# MomoBit")]
        body = [l for l in lines if not l.startswith("# MomoBit")]
        existing = "\n".join(head + [""] + body).strip() + "\n"
    LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    LOG_FILE.write_text(existing, encoding="utf-8")
    return True


def append_today(momo_only: bool = True) -> Path:
    upsert_day(dt.datetime.now(TZ).strftime("%Y-%m-%d"), momo_only)
    return LOG_FILE


def catchup(days: int = 3, momo_only: bool = True) -> list[str]:
    """补写最近几天（关机错过的 0 点）。返回实际写入的日期。"""
    written: list[str] = []
    now = dt.datetime.now(TZ)
    for i in range(days):
        day = (now - dt.timedelta(days=i)).strftime("%Y-%m-%d")
        if upsert_day(day, momo_only):
            written.append(day)
    return written


def show_day(day: str, momo_only: bool = True) -> str:
    by_date = collect(momo_only)
    sessions = by_date.get(day)
    if not sessions:
        return f"{day} 没有记录。"
    return render_day(day, sessions)


def days_with_content(momo_only: bool = True) -> list[str]:
    return sorted(collect(momo_only))


def search(keyword: str, limit: int = 20, momo_only: bool = True) -> str:
    hits: list[str] = []
    for day, sessions in sorted(collect(momo_only).items(), reverse=True):
        for s in sessions:
            for turn in s["turns"]:
                blob = turn["user"] + "\n" + turn["assistant"]
                if keyword in blob:
                    hits.append(
                        f"{day} {_hhmm(turn['time'])} 主人：{' '.join(turn['user'].split())[:160]}"
                    )
                    if len(hits) >= limit:
                        return f"「{keyword}」找到（最多 {limit} 条，最新在前）：\n" + "\n".join(hits)
    if not hits:
        return f"「{keyword}」没找到。"
    return f"「{keyword}」找到 {len(hits)} 条：\n" + "\n".join(hits)


def context_for(prompt: str, limit: int = 3) -> str:
    """私聊里提到某事时，从日志里捞相关片段塞进提示词（只在本机检索，不加钱）。"""
    candidates: set[str] = set()
    for run in CJK_RUN.findall(prompt):
        for size in (4, 3, 2):
            for i in range(0, max(0, len(run) - size + 1)):
                word = run[i : i + size]
                if len(word) == size and word not in STOPWORDS:
                    candidates.add(word)
    if not candidates:
        return ""
    # 长词优先匹配，命中后跳过它的子串，避免同一句话反复命中
    ordered = sorted(candidates, key=len, reverse=True)
    chunks: list[str] = []
    used: list[str] = []
    for word in ordered:
        if any(word in u for u in used):
            continue
        for day, sessions in sorted(collect().items(), reverse=True):
            hit = False
            for s in sessions:
                for turn in s["turns"]:
                    blob = turn["user"] + " " + turn["assistant"]
                    if word in blob:
                        chunks.append(
                            f"{day}：{' '.join(turn['user'].split())[:120]}\n"
                            f"  → {' '.join(turn['assistant'].split())[:200]}"
                        )
                        used.append(word)
                        hit = True
                        break
                if hit:
                    break
            if hit:
                break
        if len(chunks) >= limit:
            break
    if not chunks:
        return ""
    return "【历史日志里相关的记录（供参考，不要照搬）】\n" + "\n".join(f"- {c}" for c in chunks)


def main(argv: list[str]) -> int:
    if sys.platform == "win32":
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass
    ap = argparse.ArgumentParser(description="MomoBit 会话日志")
    ap.add_argument("--rebuild", action="store_true", help="全量重建日志文档")
    ap.add_argument("--today", action="store_true", help="只更新今天这一节")
    ap.add_argument("--catchup", type=int, nargs="?", const=3, help="补写最近 N 天（默认 3）")
    ap.add_argument("--date", help="看某天，如 2026-11-04")
    ap.add_argument("--search", help="按关键词搜索")
    ap.add_argument("--all", action="store_true", help="包含非 MomoBit 的会话（默认只收 MomoBit）")
    args = ap.parse_args(argv)
    momo_only = not args.all

    if args.rebuild:
        p = rebuild(momo_only)
        print(f"已重建：{p}（{p.stat().st_size} bytes）")
    elif args.catchup:
        written = catchup(args.catchup, momo_only)
        print(f"补写完成：{written or '（没有新内容）'}")
    elif args.today:
        p = append_today(momo_only)
        print(f"已更新今天：{p}")
    elif args.date:
        print(show_day(args.date, momo_only))
    elif args.search:
        print(search(args.search, momo_only=momo_only))
    else:
        print("有记录的日期：", "、".join(days_with_content(momo_only)) or "（无）")
        ap.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
