"""用本机 lark-cli（绑到 MomoBit 应用 + 我本人身份）做读写。

lark-cli 已经用 MomoBit 的 App ID 建了 profile（`lark-cli profile list` 里的 momobit），
所以这里的调用等价于「MomoBit 以洪俊男的身份」在飞书上干活。
全部走子进程 + --json，避免 PowerShell 引号地狱。
"""

from __future__ import annotations

import html
import json
import re
import shutil
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
_WIN_DEFAULT = Path.home() / "AppData" / "Roaming" / "npm" / "lark-cli.cmd"


def _cli_path() -> str:
    p = shutil.which("lark-cli")
    if p:
        return p
    return str(_WIN_DEFAULT)


def available() -> bool:
    return Path(_cli_path()).exists()


def run(args: list[str], timeout: int = 180) -> dict:
    """跑一条 lark-cli 命令，返回解析后的 JSON（失败也返回 dict）。"""
    cmd = [_cli_path()] + [str(a) for a in args]
    try:
        p = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=str(HERE),
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": {"message": f"lark-cli 超时（{timeout}s）"}}
    except OSError as exc:
        return {"ok": False, "error": {"message": f"调不起 lark-cli：{exc}"}}
    out = (p.stdout or "") + "\n" + (p.stderr or "")
    start, end = out.find("{"), out.rfind("}")
    if start < 0 or end <= start:
        return {"ok": False, "error": {"message": (out or "").strip()[:300] or "没有输出"}}
    try:
        return json.loads(out[start : end + 1])
    except ValueError:
        return {"ok": False, "error": {"message": (out or "").strip()[:300]}}


def err_text(r: dict) -> str:
    e = r.get("error") or {}
    msg = e.get("message") or e.get("subtype") or "未知错误"
    hint = e.get("hint")
    return f"{msg}" + (f"\n提示：{hint}" if hint else "")


def identity_text() -> str:
    """lark-cli 当前绑的是哪个应用、哪个身份。"""
    if not available():
        return "这台机器上没装 lark-cli。"
    r = run(["auth", "status"], timeout=60)
    ident = r.get("identities") or {}
    bot = (ident.get("bot") or {}).get("status")
    user = ident.get("user") or {}
    app = r.get("appId") or "?"
    who = user.get("userName") or "（未登录）"
    uid = user.get("openId") or ""
    tok = user.get("tokenStatus") or "missing"
    return (
        f"应用：{app}\n机器人身份：{bot}\n"
        f"我的身份：{who} {uid}（token {tok}）"
    )


# ------------------------------------------------------------------ 文档
_TAG_BLOCK = re.compile(r"(?i)</?(?:h[1-6]|p|div|ul|ol|table|tr|callout|quote|pre|code|title)\b[^>]*>")


def _doc_text(content: str) -> str:
    """把飞书文档的类 HTML 内容转成能读的纯文本。"""
    s = content or ""
    s = re.sub(r"(?is)<title>(.*?)</title>", r"\1\n\n", s)
    s = re.sub(r"(?i)<h([1-6])[^>]*>", lambda m: "\n" + "#" * int(m.group(1)) + " ", s)
    s = re.sub(r"(?i)</h[1-6]>", "\n", s)
    s = re.sub(r"(?i)<li[^>]*>", "\n· ", s)
    s = re.sub(r"(?i)<checkbox[^>]*>", "[ ] ", s)
    s = re.sub(r'(?i)<cite[^>]*user-name="([^"]*)"[^>]*>.*?</cite>', r"@\1", s)
    s = re.sub(r"(?i)<cite[^>]*>(.*?)</cite>", r"@\1", s)
    s = re.sub(r"(?i)<time[^>]*>.*?</time>", "", s)
    s = _TAG_BLOCK.sub("\n", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    s = re.sub(r"[ \t\u00a0]+", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def doc_search(query: str, limit: int = 8) -> str:
    r = run(["docs", "+search", "--query", query, "--page-size", str(max(1, min(20, limit))), "--json"])
    if not r.get("ok"):
        return f"❌ 搜文档失败：{err_text(r)}"
    res = ((r.get("data") or {}).get("results") or [])[:limit]
    if not res:
        return f"🔍 没搜到和「{query}」相关的文档。"
    lines = [f"📄 「{query}」搜到 {len(res)} 个文档："]
    for i, it in enumerate(res, 1):
        meta = it.get("result_meta") or {}
        title = re.sub(r"<[^>]+>", "", it.get("title_highlighted") or "") or "(无标题)"
        owner = meta.get("owner_name") or ""
        upd = (meta.get("update_time_iso") or "")[:10]
        lines.append(f"{i}. {title}（{owner} 改于 {upd}）")
        lines.append(f"   {meta.get('url') or meta.get('token') or ''}")
    lines.append("\n要看哪篇，把链接发我，或说「/文档 2」")
    _remember(res)
    return "\n".join(lines)


_LAST_DOCS: list[dict] = []


def _remember(res: list[dict]) -> None:
    global _LAST_DOCS
    _LAST_DOCS = [
        {
            "title": re.sub(r"<[^>]+>", "", it.get("title_highlighted") or ""),
            "url": (it.get("result_meta") or {}).get("url") or "",
            "token": (it.get("result_meta") or {}).get("token") or "",
        }
        for it in res
    ]


def last_doc(index: int) -> dict | None:
    if 1 <= index <= len(_LAST_DOCS):
        return _LAST_DOCS[index - 1]
    return None


def doc_fetch(target: str, *, limit: int = 3000) -> str:
    """读一篇文档（target 可以是链接、token、或上一次搜索结果的序号）。"""
    t = (target or "").strip()
    if t.isdigit():
        hit = last_doc(int(t))
        if not hit:
            return f"上次搜索结果里没有第 {t} 个，先发 /找文档 关键词"
        t = hit.get("url") or hit.get("token") or t
    r = run(["docs", "+fetch", "--doc", t, "--json"])
    if not r.get("ok"):
        return f"❌ 读文档失败：{err_text(r)}"
    doc = (r.get("data") or {}).get("document") or {}
    body = _doc_text(doc.get("content") or doc.get("plain_text") or "")
    title = doc.get("title") or ""
    head = f"📄 {title}\n\n" if title else "📄 文档内容：\n\n"
    if len(body) > limit:
        body = body[:limit] + "\n…（后面还有，太长就不全贴了）"
    return head + (body or "(这篇是空的)") + (f"\n\n🔗 {t}" if t.startswith("http") else "")
