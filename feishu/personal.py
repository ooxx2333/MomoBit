"""以「我本人」的身份读飞书：日历、群聊、消息搜索、邮件、云文档。

所有调用都走 user_access_token（feishu_client._call_user），拿不到的才退回机器人身份。
这样查到的就是洪俊男本人能看到的范围，而不是机器人被拉进哪个群才能看到的那点。
"""

from __future__ import annotations

import datetime as dt
import json
import re
from typing import Any

from feishu_client import FeishuClient, FeishuError

TZ = dt.timezone(dt.timedelta(hours=8))
_WEEK = "一二三四五六日"


def _cli() -> FeishuClient:
    return FeishuClient.from_env()


def _user_ok(cli: FeishuClient) -> bool:
    return bool(cli.user_token())


# ------------------------------------------------------------------ 日历
def agenda(days: int = 1, *, cli: FeishuClient | None = None) -> list[dict]:
    """未来 N 天的日程（我本人日历）。返回 [{start, end, title, location, room, event_id}]。"""
    cli = cli or _cli()
    now = dt.datetime.now(TZ)
    start = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    end = start + max(1, days) * 86400
    cal = cli._call_user("GET", "/open-apis/calendar/v4/calendars/primary").get("calendar_id")
    import urllib.parse as _up

    path = f"/open-apis/calendar/v4/calendars/{_up.quote(cal, safe='')}/events"
    r = cli._call_user("GET", path, params={"start_time": str(start), "end_time": str(end), "page_size": 100})
    out = []
    for e in r.get("items") or []:
        if (e.get("status") or "") == "cancelled":
            continue
        st = _ts_of(e.get("start_time"))
        en = _ts_of(e.get("end_time"))
        if not st:
            continue
        loc = (e.get("location") or {}).get("name") or ""
        out.append(
            {
                "start": st,
                "end": en,
                "title": e.get("summary") or "(无主题)",
                "location": loc,
                "event_id": e.get("event_id"),
            }
        )
    out.sort(key=lambda x: x["start"])
    return out


def _ts_of(t: dict | None) -> dt.datetime | None:
    if not t:
        return None
    ts = t.get("timestamp") or t.get("datetime") or t.get("date")
    if not ts:
        return None
    s = str(ts)
    try:
        if s.isdigit():
            return dt.datetime.fromtimestamp(int(s), TZ)
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(TZ)
    except (ValueError, OSError):
        return None


def agenda_text(days: int = 1) -> str:
    try:
        items = agenda(days)
    except FeishuError as e:
        return f"❌ 查日程失败：{e}"
    if not items:
        return f"📅 未来 {days} 天你没有日程。"
    lines = [f"📅 未来 {days} 天共 {len(items)} 个日程："]
    for it in items[:20]:
        t = it["start"]
        wd = _WEEK[t.weekday()]
        line = f"· {t:%m-%d}（周{wd}）{t:%H:%M}"
        if it["end"]:
            line += f"–{it['end']:%H:%M}"
        line += f" {it['title']}"
        if it["location"]:
            line += f" @{it['location']}"
        lines.append(line)
    return "\n".join(lines)


# ------------------------------------------------------------------ 群 / 会话
def chats(limit: int = 100, *, cli: FeishuClient | None = None) -> list[dict]:
    """我加入的群和单聊（user 身份）。"""
    cli = cli or _cli()
    out: list[dict] = []
    token = None
    while len(out) < limit:
        params: dict[str, Any] = {"page_size": min(100, limit - len(out))}
        if token:
            params["page_token"] = token
        r = cli._call_user("GET", "/open-apis/im/v1/chats", params=params)
        for c in r.get("items") or []:
            out.append({"chat_id": c.get("chat_id"), "name": c.get("name") or "(未命名)", "mode": c.get("chat_mode")})
        if not r.get("has_more"):
            break
        token = r.get("page_token")
    return out


def resolve_chat(name: str, *, cli: FeishuClient | None = None) -> list[dict]:
    """按名字模糊找人/群，返回候选（最多 5 个）。"""
    name = (name or "").strip()
    if not name:
        return []
    try:
        all_chats = chats(cli=cli)
    except FeishuError:
        return []
    exact = [c for c in all_chats if c["name"] == name]
    if exact:
        return exact
    return [c for c in all_chats if name in c["name"]][:5]


# ------------------------------------------------------------------ 消息
def history(chat_id: str, limit: int = 20, *, cli: FeishuClient | None = None) -> list[dict]:
    """读某个会话最近的消息（以我身份）。"""
    cli = cli or _cli()
    r = cli._call_user(
        "GET",
        "/open-apis/im/v1/messages",
        params={
            "container_id_type": "chat",
            "container_id": chat_id,
            "sort_type": "ByCreateTimeDesc",
            "page_size": max(1, min(50, limit)),
        },
    )
    out = []
    for it in r.get("items") or []:
        out.append(
            {
                "time": _msg_time(it.get("create_time")),
                "sender": (it.get("sender") or {}).get("id") or "",
                "type": it.get("msg_type"),
                "text": message_text(it),
            }
        )
    out.reverse()
    return out


def message_text(item: dict) -> str:
    """把 body.content 里的 JSON 抠成人话。"""
    body = item.get("body") or {}
    raw = body.get("content") or ""
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return raw
    t = item.get("msg_type")
    if t == "text":
        return data.get("text", "")
    if t in ("post", "interactive"):
        return _flatten_post(data)
    if t == "image":
        return "[图片]"
    if t == "file":
        return f"[文件] {data.get('file_name', '')}"
    if t == "audio":
        return "[语音]"
    if t == "media":
        return "[视频]"
    if t == "sticker":
        return "[表情]"
    if t == "merge_forward":
        return "[合并转发的聊天记录]"
    if t == "system":
        tpl = data.get("template") or ""
        if "added" in tpl and "administrators" in tpl:
            return "[系统] 群管理员调整"
        if "recall" in tpl:
            return "[系统] 撤回了一条消息"
        return "[系统消息] " + re.sub(r"\{[^}]*\}", "", tpl).strip()[:80]
    return str(data)[:200]


def _flatten_post(data: dict) -> str:
    parts: list[str] = []
    content = data.get("content") or []
    for line in content:
        for seg in line or []:
            if seg.get("tag") in ("text", "a"):
                parts.append(seg.get("text") or "")
            elif seg.get("tag") == "at":
                parts.append("@" + (seg.get("user_name") or ""))
    return "".join(parts) or "[富文本]"


def _msg_time(ms: str | int | None) -> dt.datetime | None:
    try:
        return dt.datetime.fromtimestamp(int(ms) / 1000, TZ)
    except (TypeError, ValueError, OSError):
        return None


def search_messages(query: str, limit: int = 10, *, cli: FeishuClient | None = None) -> list[dict]:
    """全量搜索我能看到的飞书消息。返回 [{message_id, chat_id, time, text}]。"""
    cli = cli or _cli()
    r = cli._call_user("POST", "/open-apis/search/v2/message", body={"query": query, "page_size": max(1, min(50, limit))})
    ids = r.get("items") or []
    out: list[dict] = []
    for mid in ids[:limit]:
        try:
            one = cli._call_user("GET", f"/open-apis/im/v1/messages/{mid}")
            items = one.get("items") or []
            if not items:
                continue
            it = items[0]
            out.append(
                {
                    "message_id": mid,
                    "chat_id": it.get("chat_id"),
                    "time": _msg_time(it.get("create_time")),
                    "text": message_text(it),
                }
            )
        except FeishuError:
            out.append({"message_id": mid, "chat_id": None, "time": None, "text": "(这条读不到正文)"})
    return out


def search_text(query: str, limit: int = 10) -> str:
    try:
        hits = search_messages(query, limit)
    except FeishuError as e:
        return f"❌ 搜消息失败：{e}"
    if not hits:
        return f"🔍 没搜到「{query}」相关的消息。"
    lines = [f"🔍 「{query}」搜到 {len(hits)} 条："]
    for h in hits:
        when = f"{h['time']:%m-%d %H:%M}" if h["time"] else ""
        txt = (h["text"] or "").replace("\n", " ")[:60]
        lines.append(f"· {when} {txt}")
    return "\n".join(lines)


def user_ready(*, cli: FeishuClient | None = None) -> bool:
    """「以我身份」是否可用。"""
    cli = cli or _cli()
    try:
        return bool(cli.user_token())
    except FeishuError:
        return False


def can_send_as_user(*, cli: FeishuClient | None = None) -> bool:
    """这份 token 里有没有「以我身份发消息」的权限。"""
    cli = cli or _cli()
    try:
        tok = cli.user_token()
        if not tok:
            return False
        scope = (cli._read_user_cache() or {}).get("scope") or ""
    except FeishuError:
        return False
    return "im:message.send_as_user" in scope


def send_as_user(open_id: str, text: str, *, cli: FeishuClient | None = None) -> dict:
    """以我本人的身份给某个人发一条文本（对方看到的是「洪俊男」发的）。"""
    cli = cli or _cli()
    body = {
        "receive_id": open_id,
        "msg_type": "text",
        "content": json.dumps({"text": text}, ensure_ascii=False),
    }
    return cli._call_user(
        "POST", "/open-apis/im/v1/messages", params={"receive_id_type": "open_id"}, body=body
    )


def chats_text(limit: int = 40) -> str:
    try:
        cs = chats(limit)
    except FeishuError as e:
        return f"❌ 拉群列表失败：{e}"
    groups = [c for c in cs if c["mode"] == "group"]
    p2p = [c for c in cs if c["mode"] != "group"]
    lines = [f"👥 我加入了 {len(groups)} 个群（另外 {len(p2p)} 个单聊）："]
    for c in groups[:limit]:
        lines.append(f"· {c['name']}")
    if len(groups) > limit:
        lines.append(f"…还有 {len(groups) - limit} 个")
    return "\n".join(lines)


def _sender_name(open_id: str) -> str:
    if not open_id:
        return ""
    try:
        import roster as _roster

        return _roster.name_of(open_id) or open_id
    except Exception:  # noqa: BLE001
        return open_id


def chat_history_text(name: str, limit: int = 10) -> str:
    """按群名/人名看最近 N 条消息（以我身份）。"""
    cands = resolve_chat(name)
    if not cands:
        return f"❌ 没找到名字里有「{name}」的群或人。发 /群列表 看看我都在哪些群里。"
    if len(cands) > 1:
        return "🤔 有多个匹配，说准一点：\n" + "\n".join(f"· {c['name']}" for c in cands[:5])
    chat = cands[0]
    try:
        msgs = history(chat["chat_id"], limit)
    except FeishuError as e:
        return f"❌ 读「{chat['name']}」的消息失败：{e}"
    if not msgs:
        return f"「{chat['name']}」里最近没有我能读到的消息。"
    lines = [f"💬 {chat['name']}（最近 {len(msgs)} 条）："]
    for m in msgs:
        when = f"{m['time']:%m-%d %H:%M}" if m["time"] else ""
        who = _sender_name(m["sender"]) if chat["mode"] != "group" else ""
        tag = f"{who}：" if who else ""
        txt = re.sub(r"\s+", " ", m["text"] or "")[:100]
        lines.append(f"· [{when}] {tag}{txt}")
    return "\n".join(lines)


# ------------------------------------------------------------------ 邮件
MAIL_FOLDERS = {    "收件箱": "INBOX",
    "inbox": "INBOX",
    "已发送": "SENT",
    "sent": "SENT",
    "草稿": "DRAFT",
    "draft": "DRAFT",
    "垃圾邮件": "SPAM",
    "spam": "SPAM",
    "回收站": "TRASH",
    "trash": "TRASH",
}


def _b64d(s: str | None) -> str:
    """飞书邮件的 body_* 是 URL-safe base64，且常常不带 padding。"""
    import base64

    s = (s or "").strip()
    if not s:
        return ""
    s += "=" * (-len(s) % 4)
    for fn in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            return fn(s).decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            continue
    return ""


def _html_text(s: str) -> str:
    """HTML 转纯文本：留换行，去标签，解实体。"""
    import html as _html

    s = re.sub(r"(?is)<(script|style).*?</\1>", " ", s or "")
    s = re.sub(r"(?i)<br\s*/?>", "\n", s)
    s = re.sub(r"(?i)</(p|div|tr|li|h[1-6])>", "\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = _html.unescape(s)
    s = re.sub(r"[ \t\u00a0]+", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def mail_list(folder: str = "INBOX", limit: int = 8, *, cli: FeishuClient | None = None) -> list[dict]:
    """收件箱（或指定文件夹）最近 N 封。返回 [{id, subject, time, preview, attach}]。"""
    cli = cli or _cli()
    if not _user_ok(cli):
        raise FeishuError("还没有「以我身份」的授权，先发 /授权")
    fid = MAIL_FOLDERS.get((folder or "INBOX").strip(), folder or "INBOX")
    r = cli._call_user(
        "GET",
        "/open-apis/mail/v1/user_mailboxes/me/messages",
        params={"folder_id": fid, "page_size": max(1, min(50, limit))},
    )
    ids = [x for x in (r.get("items") or []) if isinstance(x, str)][:limit]
    out: list[dict] = []
    for mid in ids:
        try:
            msg = (cli._call_user("GET", f"/open-apis/mail/v1/user_mailboxes/me/messages/{mid}").get("message") or {})
        except FeishuError:
            continue
        body = _b64d(msg.get("body_plain_text")) or _html_text(_b64d(msg.get("body_html")))
        body = re.sub(r"\n{3,}", "\n\n", body).strip()
        out.append(
            {
                "id": mid,
                "subject": (msg.get("subject") or "(无主题)").strip(),
                "time": _msg_time(msg.get("internal_date")),
                "preview": re.sub(r"\s+", " ", body)[:80],
                "attach": [a.get("filename") for a in (msg.get("attachments") or []) if a.get("filename")],
                "folder": msg.get("folder_id"),
            }
        )
    return out


def mail_read(message_id: str, *, limit: int = 1200, cli: FeishuClient | None = None) -> dict:
    """读一封邮件的正文（纯文本）。"""
    cli = cli or _cli()
    msg = cli._call_user("GET", f"/open-apis/mail/v1/user_mailboxes/me/messages/{message_id}").get("message") or {}
    body = _b64d(msg.get("body_plain_text")) or _html_text(_b64d(msg.get("body_html")))
    body = re.sub(r"[ \t\u00a0]+", " ", body).strip()
    return {
        "subject": (msg.get("subject") or "(无主题)").strip(),
        "time": _msg_time(msg.get("internal_date")),
        "text": body[:limit] + ("…" if len(body) > limit else ""),
        "attach": [a.get("filename") for a in (msg.get("attachments") or []) if a.get("filename")],
        "message_id": message_id,
    }


def mail_text(folder: str = "INBOX", limit: int = 8) -> str:
    try:
        mails = mail_list(folder, limit)
    except FeishuError as e:
        return f"❌ 读邮件失败：{e}"
    if not mails:
        return "📭 收件箱是空的。"
    lines = [f"📬 最近 {len(mails)} 封邮件："]
    for i, m in enumerate(mails, 1):
        when = f"{m['time']:%m-%d %H:%M}" if m["time"] else ""
        lines.append(f"{i}. [{when}] {m['subject']}")
        if m["preview"]:
            lines.append(f"   {m['preview'][:60]}")
        if m["attach"]:
            lines.append(f"   📎 {len(m['attach'])} 个附件")
    lines.append("\n要读哪封回我「读邮件 2」")
    return "\n".join(lines)


def mail_detail_text(index_or_id: str) -> str:
    """按序号（1 起，需先 mail_list）或 message_id 读正文。"""
    try:
        if str(index_or_id).isdigit():
            mails = mail_list("INBOX", max(1, int(index_or_id)))
            idx = int(index_or_id)
            if idx < 1 or idx > len(mails):
                return f"❌ 收件箱只有 {len(mails)} 封，没有第 {idx} 封。"
            message_id = mails[idx - 1]["id"]
        else:
            message_id = index_or_id
        m = mail_read(message_id)
    except FeishuError as e:
        return f"❌ 读邮件失败：{e}"
    when = f"{m['time']:%Y-%m-%d %H:%M}" if m["time"] else ""
    out = [f"📧 {m['subject']}", when]
    if m["attach"]:
        out.append("📎 " + "、".join(str(x) for x in m["attach"]))
    out.append("")
    out.append(m["text"] or "(正文为空)")
    return "\n".join(out)


# ------------------------------------------------------------------ 云文档
def doc_token_of(url: str) -> tuple[str, str] | None:
    """从飞书文档/wiki 链接里抠 (类型, token)。"""
    m = re.search(r"/(docx|docs|wiki|sheets|base)/([A-Za-z0-9]{10,})", url or "")
    if not m:
        return None
    return m.group(1), m.group(2)
