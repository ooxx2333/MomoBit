"""每个飞书聊天对应的 DSH 会话，避免每条消息都新开一个未分组会话。

策略（按主人选择）：
* 同一个飞书聊天（私聊 / 每个群）共用一个 DSH 会话
* **空闲 2 小时**后自动重开
* 会话**太长**（轮次或累计输入 token 超阈值）也自动重开，控制成本
"""

from __future__ import annotations

import json
import time
from pathlib import Path

SESSIONS_FILE = Path(__file__).resolve().parent / ".cache" / "sessions.json"


class SessionStore:
    def __init__(
        self,
        path: Path = SESSIONS_FILE,
        *,
        idle_sec: int = 7200,
        max_turns: int = 20,
        max_input_tokens: int = 80_000,
    ):
        self.path = path
        self.idle_sec = idle_sec
        self.max_turns = max_turns
        self.max_input_tokens = max_input_tokens
        self.data: dict[str, dict] = {}
        self._load()

    def _load(self) -> None:
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            self.data = {}

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self.data, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            pass

    def reusable(self, chat_id: str) -> dict | None:
        """能复用就返回记录，否则返回 None（意味着这次要新开会话）。"""
        entry = self.data.get(chat_id)
        if not entry or not entry.get("session_id"):
            return None
        if time.time() - float(entry.get("last_ts", 0)) > self.idle_sec:
            return None
        if int(entry.get("turns", 0)) >= self.max_turns:
            return None
        if int(entry.get("input_tokens", 0)) >= self.max_input_tokens:
            return None
        return entry

    def record(self, chat_id: str, session_id: str, *, input_tokens: int = 0, new: bool = False) -> None:
        entry = self.data.get(chat_id) or {}
        if new or entry.get("session_id") != session_id:
            entry = {"session_id": session_id, "turns": 0, "input_tokens": 0, "created": time.time()}
        entry["last_ts"] = time.time()
        entry["turns"] = int(entry.get("turns", 0)) + 1
        entry["input_tokens"] = int(entry.get("input_tokens", 0)) + max(0, input_tokens)
        self.data[chat_id] = entry
        self._save()

    def drop(self, chat_id: str) -> None:
        if chat_id in self.data:
            self.data.pop(chat_id, None)
            self._save()
