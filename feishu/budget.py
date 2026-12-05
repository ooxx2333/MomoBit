"""按天的预算台账（月度预算 / 天数 = 日预算）。

设计取舍：
* 这里只能拿到 **token 用量**（`dsh headless --json` 的 `status/step_end.usage`），
  而账单是钱，所以用「元 / 百万 token」这个可配汇率折算；汇率见 .env 的 `COST_PER_M_TOKENS`。
* 台账按 **Asia/Shanghai 自然日** 归零，文件 `.cache/budget.json`，一天一条。
* 花到 80% 进降级档（切 eco patch，降低 reasoning effort），到 100% 直接拒绝新任务。
"""

from __future__ import annotations

import datetime as dt
import json
from pathlib import Path

TZ = dt.timezone(dt.timedelta(hours=8))  # Asia/Shanghai，避免依赖 tzdata
BUDGET_FILE = Path(__file__).resolve().parent / ".cache" / "budget.json"


def today() -> str:
    return dt.datetime.now(TZ).strftime("%Y-%m-%d")


class Budget:
    def __init__(
        self,
        *,
        monthly_cny: float = 80.0,
        days: int = 30,
        cost_per_m_tokens: float = 2.0,
        degrade_at: float = 0.8,
        path: Path = BUDGET_FILE,
    ):
        self.monthly_cny = monthly_cny
        self.days = max(1, days)
        self.rate = cost_per_m_tokens
        self.degrade_at = degrade_at
        self.path = path
        self.data: dict[str, dict] = {}
        self._load()

    # ---------------------------------------------------------------- 存储
    def _load(self) -> None:
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            self.data = {}

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            # 只留最近 60 天，避免文件无限增长
            keep = sorted(self.data)[-60:]
            self.data = {k: self.data[k] for k in keep}
            self.path.write_text(json.dumps(self.data, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            pass

    # ---------------------------------------------------------------- 计算
    @property
    def daily_cny(self) -> float:
        return round(self.monthly_cny / self.days, 4)

    @property
    def daily_tokens(self) -> int:
        """日预算折算成 token（按混合汇率）。"""
        if self.rate <= 0:
            return 0
        return int(self.daily_cny / self.rate * 1_000_000)

    def _today_entry(self) -> dict:
        day = today()
        entry = self.data.setdefault(
            day, {"in_tokens": 0, "out_tokens": 0, "tasks": 0, "cny": 0.0}
        )
        return entry

    def spent_today(self) -> float:
        entry = self._today_entry()
        return float(entry.get("cny", 0.0))

    def tokens_today(self) -> int:
        entry = self._today_entry()
        return int(entry.get("in_tokens", 0)) + int(entry.get("out_tokens", 0))

    def remaining(self) -> float:
        return round(self.daily_cny - self.spent_today(), 4)

    def ratio(self) -> float:
        if self.daily_cny <= 0:
            return 1.0
        return min(1.0, self.spent_today() / self.daily_cny)

    def level(self) -> str:
        """normal / eco / blocked。"""
        r = self.ratio()
        if r >= 1.0:
            return "blocked"
        if r >= self.degrade_at:
            return "eco"
        return "normal"

    # ---------------------------------------------------------------- 记账
    def record(self, *, in_tokens: int, out_tokens: int) -> float:
        """记一次任务，返回本次折算的花费（元）。"""
        entry = self._today_entry()
        entry["in_tokens"] = int(entry.get("in_tokens", 0)) + max(0, in_tokens)
        entry["out_tokens"] = int(entry.get("out_tokens", 0)) + max(0, out_tokens)
        entry["tasks"] = int(entry.get("tasks", 0)) + 1
        cost = (max(0, in_tokens) + max(0, out_tokens)) / 1_000_000 * self.rate
        entry["cny"] = round(float(entry.get("cny", 0.0)) + cost, 6)
        self._save()
        return cost

    def summary(self) -> str:
        entry = self._today_entry()
        return (
            f"今日预算 {self.daily_cny:.2f} 元（月 {self.monthly_cny:.0f} 元 ÷ {self.days} 天）\n"
            f"已用 {self.spent_today():.2f} 元 / {self.tokens_today():,} tokens"
            f"（{entry.get('tasks', 0)} 个任务，{self.ratio() * 100:.0f}%）\n"
            f"剩余 {self.remaining():.2f} 元 · 状态：{self.level()}"
        )
