"""跨会话的「设定」记忆（只记偏好，不记话题）。

跟 `.cache/history.json` 的区别：

* `history.json` = **短期话题**，只留最近 2 轮、1 小时内有效，用来理解「他/这个/继续」
* `memory.md`    = **长期设定**，比如「叫我 master」「回答别用列表」「群里只 @ 我才说话」，
  永久有效（直到删掉），每次拼提示词都会带上

只捕获"偏好型"句子，避免把聊天话题也写进来。
"""

from __future__ import annotations

import re
from pathlib import Path

MEMORY_FILE = Path(__file__).resolve().parent / ".cache" / "memory.md"
MAX_ITEMS = 40

# 出现这些词，大概率是在交代设定而不是聊某个话题
CAPTURE_HINTS = (
    "以后", "记住", "记得", "别叫", "叫我", "叫我做", "改叫", "不要叫",
    "我喜欢", "我不喜欢", "我讨厌", "我习惯", "每次", "默认", "以后都",
    "别用", "不要用", "用中文", "说人话", "简短", "别卖萌", "叫我",
)
# 这些是闲聊/提问，不该变成设定
SKIP_HINTS = ("？", "?", "吗", "呢", "怎么", "为什么", "是不是")


def should_capture(text: str) -> bool:
    t = text.strip()
    if len(t) < 3 or len(t) > 120:
        return False
    if not any(h in t for h in CAPTURE_HINTS):
        return False
    if any(s in t for s in SKIP_HINTS):
        return False
    return True


class Memory:
    def __init__(self, path: Path = MEMORY_FILE):
        self.path = path
        self.items: list[str] = []
        self._load()

    def _load(self) -> None:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except OSError:
            self.items = []
            return
        self.items = [
            line[2:].strip()
            for line in raw.splitlines()
            if line.startswith("- ") and line[2:].strip()
        ][-MAX_ITEMS:]

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            body = "# MomoBit 的长期设定（只记偏好，不记话题）\n\n" + "\n".join(
                f"- {item}" for item in self.items
            ) + "\n"
            self.path.write_text(body, encoding="utf-8")
        except OSError:
            pass

    def add(self, text: str) -> bool:
        item = " ".join(text.split()).strip(" 。.!！?？")
        if not item or len(item) > 120:
            return False
        if item in self.items:
            return False
        self.items.append(item)
        del self.items[:-MAX_ITEMS]
        self._save()
        return True

    def clear(self) -> None:
        self.items = []
        self._save()

    def render(self, limit: int = 20) -> str:
        if not self.items:
            return ""
        return "\n".join(f"- {item}" for item in self.items[-limit:])
