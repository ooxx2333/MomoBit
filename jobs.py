"""一次性定时任务：到点执行一段话，结果发回给主人。

目前主要用来「定时订会议室」——比如
    /定时 今晚23:00 周日 15:00 A11 任意一个会议室
到点由桥接线程执行（`meeting.handle_text`），成功或失败都发一条飞书消息给主人。

存 `.cache/jobs.json`：
    [{"id": "...", "fire_at": ts, "text": "周日 15:00 A11", "chat": "ou_...",
      "kind": "meeting", "done": false, "ok": null, "result": "", "created": ts}]

电脑休眠 / 刚唤醒网络还没就绪时，任务是"过一会儿再试"（`defer`），
不是"算失败"——失败的定时任务以前会直接丢掉，那最难查。
    重试标记：`retry_at`（下次最早尝试时间）、`attempts`（已试次数）、`last_error`。
"""

from __future__ import annotations

import json
import threading
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = HERE / ".cache" / "jobs.json"
KEEP_DONE_DAYS = 7
MAX_JOBS = 50
_LOCK = threading.Lock()


def load() -> list[dict]:
    try:
        with CACHE.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, list):
            return [j for j in data if isinstance(j, dict)]
    except (OSError, json.JSONDecodeError):
        pass
    return []


def save(items: list[dict]) -> None:
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    cutoff = time.time() - KEEP_DONE_DAYS * 86400
    kept = [j for j in items if not j.get("done") or float(j.get("fire_at") or 0) >= cutoff]
    kept.sort(key=lambda j: float(j.get("fire_at") or 0))
    if len(kept) > MAX_JOBS:
        kept = kept[-MAX_JOBS:]
    tmp = CACHE.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(kept, fh, ensure_ascii=False, indent=1)
    tmp.replace(CACHE)


def add(fire_at: float, text: str, chat: str, kind: str = "meeting") -> dict:
    job = {
        "id": uuid.uuid4().hex[:8],
        "fire_at": float(fire_at),
        "text": text,
        "chat": chat,
        "kind": kind,
        "done": False,
        "ok": None,
        "result": "",
        "created": time.time(),
    }
    with _LOCK:
        items = load()
        items.append(job)
        save(items)
    return job


def due(now: float | None = None, *, lead_meeting: float = 0.0) -> list[dict]:
    """到点该跑的任务。带 retry_at 且还没到重试时间的先跳过（等下一轮）。

    lead_meeting > 0 时，会议室任务会提前这么久唤醒以做时钟校准/预热/预建日程。
    """
    now = time.time() if now is None else now
    out = []
    for job in load():
        if job.get("done"):
            continue
        retry_at = float(job.get("retry_at") or 0)
        if retry_at:
            if retry_at > now:
                continue
        else:
            fire_at = float(job.get("fire_at") or 0)
            lead = max(0.0, float(lead_meeting)) if job.get("kind") == "meeting" else 0.0
            if fire_at - lead > now:
                continue
        out.append(job)
    return out


def defer(job_id: str, seconds: float, reason: str = "") -> None:
    """这次没跑成（多半是网络/DNS 还没回来），过一会儿再试，别把任务标成完成丢掉。"""
    with _LOCK:
        items = load()
        for job in items:
            if job.get("id") == job_id:
                job["attempts"] = int(job.get("attempts") or 0) + 1
                job["retry_at"] = time.time() + max(1.0, float(seconds))
                job["last_error"] = (reason or "")[:400]
                break
        save(items)


def mark(job_id: str, ok: bool, result: str) -> None:
    with _LOCK:
        items = load()
        for job in items:
            if job.get("id") == job_id:
                job["done"] = True
                job["ok"] = bool(ok)
                job["result"] = (result or "")[:2000]
                job["finished"] = time.time()
                break
        save(items)


def pending() -> list[dict]:
    return sorted(
        [j for j in load() if not j.get("done")],
        key=lambda j: float(j.get("fire_at") or 0),
    )


def cancel(index: int) -> dict | None:
    """按 1 起的序号取消一个待执行任务。"""
    with _LOCK:
        items = load()
        waiting = [j for j in items if not j.get("done")]
        waiting.sort(key=lambda j: float(j.get("fire_at") or 0))
        if index < 1 or index > len(waiting):
            return None
        target = waiting[index - 1]
        for job in items:
            if job.get("id") == target["id"]:
                job["done"] = True
                job["ok"] = False
                job["result"] = "已取消"
                break
        save(items)
        return target


def fmt(job: dict) -> str:
    """`11-26 23:00 · 周日 15:00 A11` 这样的紧凑显示。"""
    when = time.strftime("%m-%d %H:%M", time.localtime(float(job.get("fire_at") or 0)))
    line = f"{when} · {job.get('text', '')}"
    tries = int(job.get("attempts") or 0)
    if tries and not job.get("done"):
        line += f"（已试 {tries} 次，等网络重试）"
    return line
